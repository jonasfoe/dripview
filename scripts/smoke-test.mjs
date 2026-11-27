import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import esbuild from "esbuild";
import { DuckDBInstance } from "@duckdb/node-api";

const require = createRequire(import.meta.url);
const workDir = mkdtempSync(join(tmpdir(), "dripview-smoke-"));
const bundledProviderPath = join(process.cwd(), "dist", ".smoke-provider.cjs");

async function loadProviderClass() {
  await esbuild.build({
    entryPoints: [join(process.cwd(), "src", "duckdbProvider.ts")],
    bundle: true,
    outfile: bundledProviderPath,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["@duckdb/node-api"],
  });
  return require(bundledProviderPath).DuckDBProvider;
}

async function main() {
  const DuckDBProvider = await loadProviderClass();

  try {
    // 1. Sample Parquet
    {
      const provider = new DuckDBProvider(join(process.cwd(), "test", "sample.parquet"));
      await provider.connect();
      const schema = await provider.getSchema();
      assert.ok(schema.tables.some((t) => t.name === "data"), "Parquet should expose 'data' view");
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table.rowCount > 0, "Parquet rowCount should be > 0");
      const res = await provider.getTableData("data", 0);
      assert.ok(res.rows.length > 0, "Parquet getTableData should return rows");
      provider.dispose();
      console.log(`PASS parquet (${table.rowCount} rows)`);
    }

    // 2. Sample CSV
    {
      const provider = new DuckDBProvider(join(process.cwd(), "test", "sample.csv"));
      await provider.connect();
      const schema = await provider.getSchema();
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table && table.rowCount > 0, "CSV rowCount should be > 0");
      const res = await provider.getTableData("data", 0);
      assert.ok(res.rows.length > 0, "CSV getTableData should return rows");
      provider.dispose();
      console.log(`PASS csv (${table.rowCount} rows)`);
    }

    // 3. TSV (Issue #2)
    {
      const tsvPath = join(workDir, "sample.tsv");
      writeFileSync(tsvPath, "id\tname\tscore\n1\talice\t99.5\n2\tbob\t87.0\n", "utf8");
      const provider = new DuckDBProvider(tsvPath);
      await provider.connect();
      const schema = await provider.getSchema();
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table, "TSV should expose 'data' view");
      assert.equal(table.rowCount, 2, "TSV should have 2 rows");
      assert.deepEqual(
        table.columns.map((c) => c.name),
        ["id", "name", "score"]
      );
      const res = await provider.getTableData("data", 0);
      assert.equal(res.rows[0][1], "alice");
      provider.dispose();
      console.log("PASS tsv (2 rows)");
    }

    // 4. Multi-table DuckDB file (READ_ONLY mode)
    {
      const dbPath = join(workDir, "sample.duckdb");
      const inst = await DuckDBInstance.create(dbPath);
      const conn = await inst.connect();
      await conn.run("CREATE TABLE users (id INTEGER, name VARCHAR); INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');");
      await conn.run("CREATE TABLE items (sku VARCHAR, qty INTEGER); INSERT INTO items VALUES ('A-1', 10);");
      conn.disconnectSync();
      inst.closeSync();

      const provider = new DuckDBProvider(dbPath);
      await provider.connect();
      const schema = await provider.getSchema();
      assert.deepEqual(
        schema.tables.map((t) => t.name),
        ["items", "users"]
      );
      const usersRes = await provider.getTableData("users", 0);
      assert.equal(usersRes.totalRows, 2);
      provider.dispose();
      console.log("PASS duckdb (2 tables)");
    }

    // 5. Arrow IPC (.arrow via nanoarrow)
    {
      const arrowPath = join(workDir, "sample.arrow");
      let arrowCreated = false;
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        try {
          await conn.run("LOAD nanoarrow");
        } catch {
          await conn.run("INSTALL nanoarrow FROM community");
          await conn.run("LOAD nanoarrow");
        }
        const escaped = arrowPath.replace(/'/g, "''");
        await conn.run(`COPY (SELECT 1 AS id, 'hello' AS msg UNION ALL SELECT 2, 'arrow') TO '${escaped}' (FORMAT ARROW)`);
        arrowCreated = true;
      } catch (err) {
        console.warn("SKIP arrow creation (nanoarrow unavailable offline):", err instanceof Error ? err.message : String(err));
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }

      if (arrowCreated) {
        const provider = new DuckDBProvider(arrowPath);
        await provider.connect();
        const schema = await provider.getSchema();
        const table = schema.tables.find((t) => t.name === "data");
        assert.ok(table && table.rowCount === 2, "Arrow file should have 2 rows");
        const res = await provider.getTableData("data", 0);
        assert.equal(res.rows[1][1], "arrow");
        provider.dispose();
        console.log("PASS arrow (2 rows via nanoarrow)");
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(bundledProviderPath, { force: true });
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
