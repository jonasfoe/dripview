import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import esbuild from "esbuild";
import { REPO_ROOT } from "./harness.mjs";

const require = createRequire(import.meta.url);

async function loadModules() {
  const result = await esbuild.build({
    stdin: {
      contents: `
        export * from "./src/remoteDatasetUri";
        export { createDuckDBSourceAdapter, RemoteUrlAdapter } from "./src/duckdbAdapters";
        export { DuckDBProvider } from "./src/duckdbProvider";
      `,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode", "@duckdb/node-bindings"],
  });
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", result.outputFiles[0].text);
  fn((id) => (id === "vscode" ? {} : require(id)), mod, mod.exports);
  return mod.exports;
}

describe("remoteDatasetUri parsing and browser URL resolution", () => {
  it("detects and normalizes hf://, s3://, gs://, https://, and md: URIs", async () => {
    const mod = await loadModules();
    assert.equal(mod.isRemoteDatasetUri("hf://datasets/org/repo/data.parquet"), true);
    assert.equal(mod.isRemoteDatasetUri("s3://my-bucket/path/a.parquet"), true);
    assert.equal(mod.isRemoteDatasetUri("gs://my-bucket/a.parquet"), true);
    assert.equal(mod.isRemoteDatasetUri("https://example.com/a.csv"), true);
    assert.equal(mod.isRemoteDatasetUri("md:sample_data"), true);
    assert.equal(mod.isRemoteDatasetUri("/tmp/local.parquet"), false);
    assert.equal(mod.isRemoteDatasetUri("dripdb://conn1/db"), false);

    // Rewrites Hugging Face web /blob/ URLs to /resolve/
    const hfBlob = mod.parseRemoteDatasetUri(
      '"https://huggingface.co/datasets/nyu-mll/glue/blob/main/sst2/validation-00000-of-00001.parquet"'
    );
    assert.equal(
      hfBlob.normalizedUri,
      "https://huggingface.co/datasets/nyu-mll/glue/resolve/main/sst2/validation-00000-of-00001.parquet"
    );
    assert.equal(hfBlob.fileName, "validation-00000-of-00001.parquet");
    assert.equal(hfBlob.isGlob, false);

    // hf:// resolves to HTTPS /resolve/ for browser DuckDB-Wasm
    const hf = mod.parseRemoteDatasetUri(
      "hf://datasets/nyu-mll/glue@main/sst2/validation-00000-of-00001.parquet"
    );
    assert.deepEqual(mod.resolveBrowserRemoteUrl(hf), {
      ok: true,
      url: "https://huggingface.co/datasets/nyu-mll/glue/resolve/main/sst2/validation-00000-of-00001.parquet",
      fileName: "validation-00000-of-00001.parquet",
    });

    // s3:// and gs:// map to virtual-hosted HTTPS endpoints
    const s3 = mod.parseRemoteDatasetUri("s3://demo-bucket/folder/data.parquet");
    assert.deepEqual(mod.resolveBrowserRemoteUrl(s3), {
      ok: true,
      url: "https://demo-bucket.s3.amazonaws.com/folder/data.parquet",
      fileName: "data.parquet",
    });
    const gs = mod.parseRemoteDatasetUri("gs://demo-bucket/data.csv");
    assert.deepEqual(mod.resolveBrowserRemoteUrl(gs), {
      ok: true,
      url: "https://storage.googleapis.com/demo-bucket/data.csv",
      fileName: "data.csv",
    });

    // MotherDuck and globs are Desktop-only
    const md = mod.parseRemoteDatasetUri("md:sample_data");
    assert.equal(md.isMotherDuck, true);
    assert.equal(md.motherDuckDatabase, "sample_data");
    assert.equal(md.displayLabel, "md:sample_data");
    assert.equal(mod.resolveBrowserRemoteUrl(md).ok, false);

    const glob = mod.parseRemoteDatasetUri("s3://demo-bucket/events/*.parquet");
    assert.equal(glob.isGlob, true);
    assert.equal(mod.resolveBrowserRemoteUrl(glob).ok, false);

    // Curated presets all parse cleanly
    assert.ok(mod.PUBLIC_REMOTE_DATASETS.length >= 4);
    for (const preset of mod.PUBLIC_REMOTE_DATASETS) {
      const parsed = mod.parseRemoteDatasetUri(preset.uri);
      assert.ok(parsed.displayLabel.length > 0);
      if (preset.browserCors) {
        assert.equal(mod.resolveBrowserRemoteUrl(parsed).ok, true);
      }
    }
  });

  it("routes remote URIs to RemoteUrlAdapter and supports local HTTP range requests when httpfs is available", async (t) => {
    const mod = await loadModules();
    const adapter = mod.createDuckDBSourceAdapter("https://example.com/test.parquet");
    assert.equal(adapter.kind, "remote-url");
    assert.equal(adapter.holdsFileLock(), false);
    assert.equal(adapter.isInMemoryDataSource, true);

    // Spin up a local Range-capable HTTP server serving sample.parquet and sample.csv
    const parquetBytes = readFileSync(join(REPO_ROOT, "test", "sample.parquet"));
    const csvBytes = readFileSync(join(REPO_ROOT, "test", "sample.csv"));
    const server = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Accept-Ranges", "bytes");
      const data = req.url?.endsWith(".csv") ? csvBytes : parquetBytes;
      const contentType = req.url?.endsWith(".csv")
        ? "text/csv"
        : "application/octet-stream";
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": data.byteLength,
        });
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (m) {
          const start = m[1] ? Number(m[1]) : 0;
          const end = m[2] ? Math.min(Number(m[2]), data.byteLength - 1) : data.byteLength - 1;
          res.writeHead(206, {
            "Content-Type": contentType,
            "Content-Range": `bytes ${start}-${end}/${data.byteLength}`,
            "Content-Length": end - start + 1,
          });
          res.end(data.subarray(start, end + 1));
          return;
        }
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": data.byteLength,
      });
      res.end(data);
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const provider = new mod.DuckDBProvider(`http://127.0.0.1:${port}/sample.parquet`);

    try {
      await provider.connect();
      const schema = await provider.getSchema({ lazyCounts: true });
      assert.equal(schema.tables.length, 1);
      assert.ok(schema.tables[0].rowCount > 0);
      assert.ok(schema.tables[0].columns.length > 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("httpfs")) {
        t.skip("DuckDB 'httpfs' extension is not cached offline in this environment");
      } else {
        throw err;
      }
    } finally {
      provider.dispose();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
