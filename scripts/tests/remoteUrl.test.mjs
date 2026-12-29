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
        export * from "./src/scratchpadUri";
        export { createDuckDBSourceAdapter, RemoteUrlAdapter, ScratchpadAdapter } from "./src/duckdbAdapters";
        export { DuckDBProvider } from "./src/duckdbProvider";
        export { registerRawRemoteDatasetUri, resolveRawRemoteDatasetUri } from "./src/connectionResolver";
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
    assert.ok(mod.PUBLIC_REMOTE_DATASETS.length >= 6);
    const beans = mod.PUBLIC_REMOTE_DATASETS.find((p) => p.id === "hf-beans");
    const mnist = mod.PUBLIC_REMOTE_DATASETS.find((p) => p.id === "hf-mnist");
    assert.ok(beans?.browserCors, "hf-beans should be browserCors");
    assert.ok(mnist?.browserCors, "hf-mnist should be browserCors");
    const beansResolved = mod.resolveBrowserRemoteUrl(mod.parseRemoteDatasetUri(beans.uri));
    assert.equal(
      beansResolved.url,
      "https://huggingface.co/datasets/AI-Lab-Makerere/beans/resolve/main/data/test-00000-of-00001.parquet"
    );
    const mnistResolved = mod.resolveBrowserRemoteUrl(mod.parseRemoteDatasetUri(mnist.uri));
    assert.equal(
      mnistResolved.url,
      "https://huggingface.co/datasets/ylecun/mnist/resolve/main/mnist/test-00000-of-00001.parquet"
    );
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
      res.setHeader("Connection", "close");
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
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      await closed;
    }
  });

  it("supports ScratchpadAdapter sessions, DDL schema updates, and attaching local/remote sources", async () => {
    const mod = await loadModules();
    assert.equal(mod.isSchemaMutatingSql("CREATE TABLE t AS SELECT 1"), true);
    assert.equal(mod.isSchemaMutatingSql("  -- note\n/* block */ ATTACH 'x' AS y"), true);
    assert.equal(mod.isSchemaMutatingSql("DROP VIEW IF EXISTS v"), true);
    assert.equal(mod.isSchemaMutatingSql("SELECT * FROM t"), false);
    assert.equal(mod.formatScratchpadLabel("dripview-scratchpad://session/1"), "SQL Scratchpad");
    assert.equal(mod.formatScratchpadLabel("dripview-scratchpad://session/3"), "SQL Scratchpad 3");

    const uri = mod.createScratchpadUriString(1);
    const adapter = mod.createDuckDBSourceAdapter(uri);
    assert.equal(adapter.kind, "scratchpad");
    assert.equal(adapter.holdsFileLock(), false);
    assert.equal(adapter.isInMemoryDataSource, true);

    const provider = new mod.DuckDBProvider(uri);
    try {
      await provider.connect();
      const emptySchema = await provider.getSchema({ lazyCounts: true });
      assert.equal(emptySchema.tables.length, 0);

      await provider.runQuery("CREATE TABLE notes AS SELECT 1 AS id, 'hello' AS msg");
      const afterCreate = await provider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        afterCreate.tables.map((t) => t.name),
        ["notes"]
      );

      // Attaching a local file must preserve user-created scratchpad tables.
      const sampleCsv = join(REPO_ROOT, "test", "sample.csv");
      const alias = await provider.attachFile(sampleCsv, "sample");
      const afterAttach = await provider.getSchema({ lazyCounts: true });
      const names = afterAttach.tables.map((t) => t.name);
      assert.ok(names.includes("notes"), "notes table preserved after attach");
      assert.ok(names.includes(alias), `attached ${alias} visible in schema`);

      const joined = await provider.runQuery(
        `SELECT n.msg, COUNT(*)::BIGINT AS cnt FROM notes n CROSS JOIN "${alias}" GROUP BY n.msg`
      );
      assert.equal(joined.rows.length, 1);
      assert.equal(joined.rows[0][0], "hello");
      assert.ok(Number(joined.rows[0][1]) > 0);
      assert.equal(typeof provider.attachRemoteUrl, "function");
    } finally {
      provider.dispose();
    }
  });

  it("preserves raw percent-encoded presigned URLs, detaches only local DBs on idle, and serializes reconnect", async () => {
    const mod = await loadModules();
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const rawPresigned =
      "https://example.com/bucket/a%2Fb%2Bc.parquet?X-Amz-Signature=abc%2F123%2B456%3D%3D";
    const fakeUri = {
      toString(skipEncoding) {
        return skipEncoding
          ? "https://example.com/bucket/a/b+c.parquet?X-Amz-Signature=abc/123+456=="
          : "https://example.com/bucket/a%252Fb%252Bc.parquet?X-Amz-Signature=abc%252F123%252B456%253D%253D";
      },
    };
    mod.registerRawRemoteDatasetUri(fakeUri.toString(false), rawPresigned);
    assert.equal(mod.resolveRawRemoteDatasetUri(fakeUri), rawPresigned);

    // Scratchpad + attached local DB: idle detach must keep in-memory tables intact and re-attach DB on next query.
    const tmpDir = mkdtempSync(join(tmpdir(), "dripview-trackc-"));
    const dbPath = join(tmpDir, "side.duckdb");
    try {
      const creator = new mod.DuckDBProvider(mod.createScratchpadUriString(90));
      try {
        await creator.runQuery(`ATTACH '${dbPath.replace(/'/g, "''")}' AS side`);
        await creator.runQuery("CREATE TABLE side.items AS SELECT 7 AS id, 'ok' AS label");
        await creator.runQuery("DETACH side");
      } finally {
        creator.dispose();
      }

      const sp = new mod.DuckDBProvider(mod.createScratchpadUriString(91));
      try {
        await sp.runQuery("CREATE TABLE local_mem AS SELECT 42 AS answer");
        const dbAlias = await sp.attachDatabase(dbPath, "side");
        assert.equal(sp.hasAttachedAlias(dbAlias), true);

        // Wait past 1s IDLE_CLOSE_MS so idle handler detaches `side` without closing Scratchpad.
        await new Promise((resolve) => setTimeout(resolve, 1150));

        // In-memory table must still exist AND attached DB must auto-reattach seamlessly.
        const memRes = await sp.runQuery("SELECT answer FROM local_mem");
        assert.equal(Number(memRes.rows[0][0]), 42);
        const sideRes = await sp.runQuery(`SELECT label FROM "${dbAlias}".items`);
        assert.equal(sideRes.rows[0][0], "ok");

        // Serialized reconnect() must succeed and preserve attached alias.
        await Promise.all([sp.reconnect(), sp.reconnect()]);
        assert.equal(sp.hasAttachedAlias(dbAlias), true);
        const afterReconn = await sp.runQuery(`SELECT label FROM "${dbAlias}".items`);
        assert.equal(afterReconn.rows[0][0], "ok");
      } finally {
        sp.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
