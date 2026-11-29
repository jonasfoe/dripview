import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import esbuild from "esbuild";
import { DuckDBInstance } from "@duckdb/node-api";

const require = createRequire(import.meta.url);
const workDir = mkdtempSync(join(tmpdir(), "dripview-smoke-"));
const bundledProviderPath = join(process.cwd(), "dist", ".smoke-provider.cjs");
const bundledTypesPath = join(process.cwd(), "dist", ".smoke-types.cjs");
const bundledRegistryPath = join(process.cwd(), "dist", ".smoke-registry.cjs");

async function loadTestExports() {
  await Promise.all([
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "duckdbProvider.ts")],
      bundle: true,
      outfile: bundledProviderPath,
      platform: "node",
      format: "cjs",
      target: "node20",
      external: ["@duckdb/node-bindings"],
    }),
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "shared", "types.ts")],
      bundle: true,
      outfile: bundledTypesPath,
      platform: "node",
      format: "cjs",
      target: "node20",
    }),
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "sessionRegistry.ts")],
      bundle: true,
      outfile: bundledRegistryPath,
      platform: "node",
      format: "cjs",
      target: "node20",
    }),
  ]);
  return {
    ...require(bundledProviderPath),
    ...require(bundledTypesPath),
    ...require(bundledRegistryPath),
  };
}

async function main() {
  const {
    DuckDBProvider,
    isSqliteFile,
    isUncPath,
    readXlsxSheetNames,
    buildSqliteImmutableUri,
    quoteTableRef,
    MAX_GRID_CELL_CHARS,
    resolveSchemaTargetMode,
    truncatePageRows,
    SessionRegistry,
    uriSessionKey,
  } = await loadTestExports();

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
      const firstCol = table.columns[0].name;
      const quotedCol = `"${firstCol.replace(/"/g, '""')}"`;
      const escapedSample = join(process.cwd(), "test", "sample.parquet").replace(/'/g, "''");
      const commentSql =
        `-- Note: test comment + file_row_number + EXCLUDE\n` +
        `SELECT file_row_number AS _row, ${quotedCol}, * EXCLUDE (${quotedCol}, file_row_number)\n` +
        `FROM read_parquet('${escapedSample}', file_row_number = true)\n` +
        `WHERE file_row_number IN (0, 2);`;
      const sqlRes = await provider.runQuery(commentSql);
      assert.equal(sqlRes.rows.length, 2, "Parquet file_row_number IN (0, 2) should return 2 rows");
      assert.equal(sqlRes.columns[0].name, "_row");
      assert.equal(sqlRes.columns[1].name, firstCol);
      provider.dispose();
      console.log(`PASS parquet (${table.rowCount} rows + file_row_number SQL)`);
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

    // 3b. Gzipped CSV, gzipped TSV (+ QUALIFY), gzipped JSONL, and NDJSON
    {
      const csvGzPath = join(workDir, "sample.csv.gz");
      writeFileSync(
        csvGzPath,
        gzipSync(Buffer.from("id,name,score\n1,alice,99.5\n2,bob,87.0\n", "utf8"))
      );
      const csvGzProvider = new DuckDBProvider(csvGzPath);
      await csvGzProvider.connect();
      const csvGzSchema = await csvGzProvider.getSchema();
      assert.equal(csvGzSchema.tables.find((t) => t.name === "data")?.rowCount, 2);
      const csvGzData = await csvGzProvider.getTableData("data", 0);
      assert.equal(csvGzData.rows[1][1], "bob");
      csvGzProvider.dispose();
      console.log("PASS csv.gz (2 rows)");

      const tsvGzPath = join(workDir, "sample.tsv.gz");
      writeFileSync(
        tsvGzPath,
        gzipSync(Buffer.from("id\tcity\n10\tberlin\n20\tparis\n", "utf8"))
      );
      const tsvGzProvider = new DuckDBProvider(tsvGzPath);
      await tsvGzProvider.connect();
      const tsvGzSchema = await tsvGzProvider.getSchema();
      assert.equal(tsvGzSchema.tables.find((t) => t.name === "data")?.rowCount, 2);
      const escapedTsvGz = tsvGzPath.replace(/'/g, "''");
      const qualifyGz = await tsvGzProvider.runQuery(
        `SELECT row_number() OVER () - 1 AS _row, "city", * EXCLUDE ("city") FROM read_csv_auto('${escapedTsvGz}', delim = '\\t') QUALIFY _row IN (0);`
      );
      assert.equal(qualifyGz.rows.length, 1);
      assert.equal(qualifyGz.rows[0][1], "berlin");
      tsvGzProvider.dispose();
      console.log("PASS tsv.gz (2 rows + QUALIFY SQL)");

      const jsonlGzPath = join(workDir, "sample.jsonl.gz");
      writeFileSync(
        jsonlGzPath,
        gzipSync(
          Buffer.from(
            '{"id":1,"city":"berlin"}\n{"id":2,"city":"paris"}\n',
            "utf8"
          )
        )
      );
      const jsonlGzProvider = new DuckDBProvider(jsonlGzPath);
      await jsonlGzProvider.connect();
      const jsonlGzSchema = await jsonlGzProvider.getSchema();
      assert.equal(jsonlGzSchema.tables.find((t) => t.name === "data")?.rowCount, 2);
      const jsonlGzData = await jsonlGzProvider.getTableData("data", 0);
      assert.equal(jsonlGzData.rows[0][1], "berlin");
      jsonlGzProvider.dispose();
      console.log("PASS jsonl.gz (2 rows)");

      const ndjsonPath = join(workDir, "sample.ndjson");
      writeFileSync(
        ndjsonPath,
        '{"id":1,"tag":"alpha"}\n{"id":2,"tag":"beta"}\n',
        "utf8"
      );
      const ndjsonProvider = new DuckDBProvider(ndjsonPath);
      await ndjsonProvider.connect();
      const ndjsonData = await ndjsonProvider.getTableData("data", 0);
      assert.equal(ndjsonData.rows[1][1], "beta");
      ndjsonProvider.dispose();
      console.log("PASS ndjson (2 rows)");
    }

    // 4. Multi-table DuckDB file (READ_ONLY mode)
    {
      const dbPath = join(workDir, "sample.duckdb");
      const inst = await DuckDBInstance.create(dbPath);
      const conn = await inst.connect();
      await conn.run("CREATE TABLE users (id INTEGER, name VARCHAR); INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');");
      await conn.run("CREATE TABLE items (sku VARCHAR, qty INTEGER); INSERT INTO items VALUES ('A-1', 10);");
      await conn.run("CREATE TABLE variant_items (id INTEGER, payload VARIANT); INSERT INTO variant_items VALUES (1, 'hello'::VARIANT), (2, 42::VARIANT), (3, {'city':'Berlin'}::VARIANT);");
      await conn.run("CREATE SCHEMA analytics; CREATE TABLE analytics.events (id INTEGER, label VARCHAR); INSERT INTO analytics.events VALUES (1, 'click'), (2, 'view');");
      conn.disconnectSync();
      inst.closeSync();

      const provider = new DuckDBProvider(dbPath);
      await provider.connect();
      const schema = await provider.getSchema();
      assert.deepEqual(
        schema.tables.map((t) => t.name),
        ["items", "users", "variant_items", "analytics.events"]
      );
      const analyticsEntry = schema.tables.find((t) => t.name === "analytics.events");
      assert.equal(analyticsEntry?.schema, "analytics");
      assert.equal(analyticsEntry?.tableName, "events");
      assert.equal(analyticsEntry?.rowCount, 2);
      assert.equal(quoteTableRef("analytics.events", schema.tables), '"analytics"."events"');
      assert.equal(quoteTableRef("users", schema.tables), '"users"');
      const analyticsData = await provider.getTableData("analytics.events", 0);
      assert.equal(analyticsData.totalRows, 2);
      assert.equal(analyticsData.rows[1][1], "view");
      const variantRes = await provider.getTableData("variant_items", 0);
      assert.equal(variantRes.totalRows, 3);
      assert.equal(variantRes.rows.length, 3);
      const usersRes = await provider.getTableData("users", 0);
      assert.equal(usersRes.totalRows, 2);
      const qualifyRes = await provider.runQuery(
        `SELECT row_number() OVER () - 1 AS _row, "name", * EXCLUDE ("name") FROM "users" QUALIFY _row IN (0, 1);`
      );
      assert.equal(qualifyRes.rows.length, 2, "QUALIFY _row IN (0, 1) should return 2 rows");
      assert.equal(qualifyRes.columns[0].name, "_row");
      assert.equal(qualifyRes.columns[1].name, "name");

      // BigInt-safe JSON & Blob rendering for nested Struct/List/Map/Interval/Variant
      const nestedRes = await provider.runQuery(`
        SELECT
          {a: 1::BIGINT, b: [10::BIGINT, 20::BIGINT], c: {nested: 9007199254740993::BIGINT}} AS s,
          [1::BIGINT, 2::BIGINT] AS l,
          MAP {1::BIGINT: 'one', 2::BIGINT: 'two'} AS m,
          '\\xDE\\xAD\\xBE\\xEF'::BLOB AS b,
          INTERVAL 3 DAYS AS iv,
          {city: 'Berlin', n: 42::BIGINT}::VARIANT AS v
      `);
      const nestedRow = nestedRes.rows[0];
      assert.ok(nestedRow.every((cell) => cell !== "[object Object]"));
      assert.deepEqual(JSON.parse(nestedRow[0]), {
        a: 1,
        b: [10, 20],
        c: { nested: "9007199254740993" },
      });
      assert.deepEqual(JSON.parse(nestedRow[1]), [1, 2]);
      assert.deepEqual(JSON.parse(nestedRow[2]), [
        { key: 1, value: "one" },
        { key: 2, value: "two" },
      ]);
      assert.equal(nestedRow[3], "\\xdeadbeef");
      assert.equal(JSON.parse(nestedRow[4]).days, 3);
      assert.deepEqual(JSON.parse(nestedRow[5]), { city: "Berlin", n: 42 });

      // Streaming safety row cap + immediate follow-up query (ensures streaming result is closed)
      const cappedRes = await provider.runQuery(
        "SELECT i FROM range(500) t(i)",
        150
      );
      assert.equal(cappedRes.rows.length, 150);
      assert.equal(cappedRes.totalRows, 150);
      assert.equal(cappedRes.truncated, true);
      const followUpRes = await provider.runQuery(
        "SELECT i FROM range(10) t(i)",
        150
      );
      assert.equal(followUpRes.rows.length, 10);
      assert.equal(followUpRes.totalRows, 10);
      assert.equal(followUpRes.truncated, false);

      provider.dispose();
      console.log("PASS duckdb (multi-schema + QUALIFY SQL + BigInt JSON + streaming cap)");

      // Verify magic-byte `.db` sniffer distinguishes DuckDB `.db` vs SQLite `.db`
      const duckdbCopy = join(workDir, "duck.db");
      copyFileSync(dbPath, duckdbCopy);
      assert.equal(isSqliteFile(duckdbCopy), false, "DuckDB .db must not sniff as SQLite");

      const fakeSqlite = join(workDir, "fake.db");
      writeFileSync(fakeSqlite, Buffer.from("SQLite format 3\0extra_bytes"));
      assert.equal(isSqliteFile(fakeSqlite), true, "SQLite magic .db should sniff as SQLite");
      assert.equal(isSqliteFile(join(workDir, "any.sqlite")), true);
      assert.equal(isSqliteFile(join(workDir, "any.sqlite3")), true);
      console.log("PASS sqlite magic-byte sniffing (.db vs .sqlite)");

      // Verify idle-close releases file-backed handle after inactivity and reconnects transparently
      const idleProvider = new DuckDBProvider(dbPath);
      await idleProvider.connect();
      assert.equal(idleProvider.isConnectionOpen(), true);
      await new Promise((resolve) => setTimeout(resolve, 1250));
      assert.equal(idleProvider.isConnectionOpen(), false, "file-backed DB should idle-close");
      const reconnectedRes = await idleProvider.getTableData("users", 0);
      assert.equal(reconnectedRes.totalRows, 2);
      assert.equal(idleProvider.isConnectionOpen(), true);
      idleProvider.dispose();
      console.log("PASS duckdb idle-close + transparent reconnect");
    }

    // 4b. SQLite database via DuckDB `sqlite` extension (if available/cached locally)
    {
      const chinookSqlite = join(process.cwd(), "..", "testdata", "chinook", "chinook.sqlite");
      const sqliteProvider = new DuckDBProvider(chinookSqlite);
      try {
        await sqliteProvider.connect();
        const schema = await sqliteProvider.getSchema();
        const cust = schema.tables.find((t) => t.name === "Customer");
        assert.ok(cust && cust.rowCount === 59, "Chinook Customer table should have 59 rows");
        const rows = await sqliteProvider.getTableData("Customer", 0);
        assert.ok(rows.rows.length > 0);
        console.log(`PASS sqlite (${schema.tables.length} Chinook tables)`);
      } catch (err) {
        console.warn("SKIP sqlite live query (sqlite extension unavailable offline):", err instanceof Error ? err.message : String(err));
      } finally {
        sqliteProvider.dispose();
      }
    }

    // 4c. SQLite immutable URI builder + Multi-sheet XLSX lazy loading & Invoice mixed-type fallback
    {
      assert.equal(
        isUncPath("\\\\wsl.localhost\\Ubuntu\\home\\chinook.sqlite"),
        true
      );
      assert.equal(
        isUncPath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\db.sqlite"),
        true
      );
      assert.equal(isUncPath("\\\\?\\C:\\data\\chinook.sqlite"), false);
      assert.equal(isUncPath("C:\\data\\chinook.sqlite"), false);
      assert.equal(isUncPath("/home/jonas/chinook.sqlite"), false);
      assert.equal(
        buildSqliteImmutableUri("/home/user/a#b?1%.sqlite"),
        "file:/home/user/a%23b%3F1%25.sqlite?mode=ro&immutable=1"
      );
      assert.equal(
        buildSqliteImmutableUri("\\\\wsl.localhost\\Ubuntu\\home\\chinook.sqlite"),
        "file:////wsl.localhost/Ubuntu/home/chinook.sqlite?mode=ro&immutable=1"
      );
      assert.equal(
        buildSqliteImmutableUri("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\db.sqlite"),
        "file:////wsl.localhost/Ubuntu/db.sqlite?mode=ro&immutable=1"
      );
      assert.equal(
        buildSqliteImmutableUri("C:\\data\\db.sqlite"),
        "file:C:/data/db.sqlite?mode=ro&immutable=1"
      );
      console.log("PASS sqlite immutable URI formatting (POSIX, drive, UNC)");

      const chinookXlsx = join(process.cwd(), "..", "testdata", "chinook", "chinook.xlsx");
      const sheets = readXlsxSheetNames(chinookXlsx);
      assert.ok(sheets.includes("Artist") && sheets.includes("Customer") && sheets.length === 11);
      console.log(`PASS xlsx sheet discovery (${sheets.length} sheets)`);

      const xlsxProvider = new DuckDBProvider(chinookXlsx);
      try {
        await xlsxProvider.connect();
        const schema = await xlsxProvider.getSchema();
        assert.equal(schema.tables.length, 11);
        assert.ok(
          schema.tables.every((t) => t.rowCount === -1 && t.columns.length === 0),
          "XLSX getSchema() should stay lazy before any sheet is opened"
        );
        const invoiceData = await xlsxProvider.getTableData("Invoice", 0);
        assert.ok(invoiceData.totalRows === 412 && invoiceData.rows.length > 0);
        const refreshedSchema = await xlsxProvider.getSchema();
        const invEntry = refreshedSchema.tables.find((t) => t.name === "Invoice");
        assert.ok(invEntry && invEntry.rowCount === 412 && invEntry.columns.length > 0);
        console.log(`PASS xlsx lazy sheet + Invoice parse (${invoiceData.totalRows} rows)`);
      } catch (err) {
        console.warn("SKIP xlsx live query (excel extension unavailable offline):", err instanceof Error ? err.message : String(err));
      } finally {
        xlsxProvider.dispose();
      }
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

    // 6. Cell truncation & SessionRegistry tab reuse
    {
      const longStr = "x".repeat(MAX_GRID_CELL_CHARS + 50);
      const input = [["short", longStr]];
      const { rows, truncatedCells } = truncatePageRows(input);
      assert.equal(rows[0][0], "short");
      assert.equal(rows[0][1].length, MAX_GRID_CELL_CHARS + 1);
      assert.ok(rows[0][1].endsWith("…"));
      assert.deepEqual(truncatedCells, [[0, 1]]);
      assert.equal(input[0][1], longStr, "truncatePageRows must not mutate input");
      console.log("PASS cell truncation (truncatePageRows)");

      const registry = new SessionRegistry();
      const uri1 = {
        scheme: "file",
        fsPath: "/tmp/example.parquet",
        toString: () => "file:///tmp/example.parquet",
      };
      const uriDotDot = {
        scheme: "file",
        fsPath: "/tmp/../tmp/example.parquet",
        toString: () => "file:///tmp/../tmp/example.parquet",
      };
      const ceEntry = {
        panel: { visible: false, reveal() {} },
        session: { async applyTarget() {} },
      };
      const panelEntry = {
        panel: { visible: true, reveal() {} },
        session: { async applyTarget() {} },
      };
      registry.register(uri1, ceEntry);
      assert.equal(registry.get(uriDotDot), ceEntry);
      registry.register(uri1, panelEntry);
      assert.equal(registry.get(uri1), panelEntry, "visible panel should be preferred");
      assert.equal(registry.getActive(), panelEntry, "visible panel returned when none marked active");
      const activeEntry = {
        panel: { visible: true, active: true, reveal() {} },
        session: { async applyTarget() {} },
      };
      const uri2 = {
        scheme: "file",
        fsPath: "/tmp/other.parquet",
        toString: () => "file:///tmp/other.parquet",
      };
      registry.register(uri2, activeEntry);
      assert.equal(registry.getActive(), activeEntry, "active panel should be preferred over merely visible");
      registry.unregister(uri2, activeEntry);
      assert.equal(registry.size(), 2);
      registry.unregister(uri1, panelEntry);
      assert.equal(registry.get(uri1), ceEntry);
      assert.equal(registry.size(), 1);
      registry.unregister(uri1, ceEntry);
      assert.equal(registry.get(uri1), undefined);
      assert.equal(registry.size(), 0);
      assert.equal(
        uriSessionKey(
          { scheme: "file", fsPath: "C:\\Data\\Foo.Parquet", toString: () => "" },
          "win32"
        ),
        uriSessionKey(
          { scheme: "file", fsPath: "c:\\data\\foo.parquet", toString: () => "" },
          "win32"
        )
      );
      console.log("PASS session registry (Custom Editor tab reuse + key normalization)");

      // resolveSchemaTargetMode
      assert.deepEqual(
        resolveSchemaTargetMode({ kind: "schema", table: "Employee" }),
        { native: true, highlightColumn: undefined }
      );
      assert.deepEqual(
        resolveSchemaTargetMode({
          kind: "schema",
          table: "Employee",
          column: "Email",
          sql: 'SELECT "Email", * EXCLUDE ("Email")\nFROM "Employee"\nLIMIT 100;',
        }),
        { native: true, highlightColumn: "Email" }
      );
      assert.deepEqual(
        resolveSchemaTargetMode(
          {
            kind: "schema",
            table: "Users",
            column: "id",
            sql: 'SELECT "id", "name", * EXCLUDE ("id", "name")\nFROM "Users"\nLIMIT 100;',
          },
          [
            { name: "id", type: "INTEGER" },
            { name: "name", type: "VARCHAR" },
          ]
        ),
        { native: true, highlightColumn: undefined }
      );
      assert.deepEqual(
        resolveSchemaTargetMode({
          kind: "schema",
          table: "Employee",
          sql: '-- Database: /tmp/chinook.duckdb\nSELECT *\nFROM "Employee"\nLIMIT 100;',
        }),
        { native: true, highlightColumn: undefined }
      );
      assert.deepEqual(
        resolveSchemaTargetMode(
          {
            kind: "schema",
            table: "Orders",
            column: "a",
            sql: 'SELECT "a", "b", * EXCLUDE ("a", "b")\nFROM "Orders"\nLIMIT 100;',
          },
          [
            { name: "a", type: "INT" },
            { name: "b", type: "INT" },
            { name: "c", type: "INT" },
            { name: "d", type: "INT" },
            { name: "e", type: "INT" },
          ]
        ),
        { native: false }
      );
      assert.deepEqual(
        resolveSchemaTargetMode({
          kind: "value",
          table: "Track",
          column: "Composer",
          sql: 'SELECT * FROM "Track" LIMIT 100;',
        }),
        { native: false }
      );
      console.log("PASS resolveSchemaTargetMode (native vs partial-schema vs value)");

      // Multi-database & file attach + idle-close replay
      const primaryDb = join(workDir, "primary.duckdb");
      const secondaryDb = join(workDir, "two.duckdb");
      const extraCsv = join(workDir, "extra.csv");
      writeFileSync(extraCsv, "id,tag\n1,vip\n", "utf8");

      for (const [dbFile, setupSql] of [
        [primaryDb, "CREATE TABLE t1 (id INTEGER); INSERT INTO t1 VALUES (1);"],
        [secondaryDb, "CREATE TABLE t2 (id INTEGER, name VARCHAR); INSERT INTO t2 VALUES (1, 'alice'); CREATE SCHEMA s2; CREATE TABLE s2.t3 (x INTEGER); INSERT INTO s2.t3 VALUES (99);"],
      ]) {
        const inst = await DuckDBInstance.create(dbFile);
        const conn = await inst.connect();
        await conn.run(setupSql);
        conn.disconnectSync();
        inst.closeSync();
      }

      const attachProvider = new DuckDBProvider(primaryDb);
      await attachProvider.connect();
      await attachProvider.attachDatabase(secondaryDb, "two");
      await attachProvider.attachFile(extraCsv, "extra");

      const attachedSchema = await attachProvider.getSchema();
      assert.ok(attachedSchema.tables.some((t) => t.name === "t1"));
      assert.ok(attachedSchema.tables.some((t) => t.name === "two.t2" && t.catalog === "two"));
      const s2t3 = attachedSchema.tables.find((t) => t.name === "two.s2.t3");
      assert.ok(s2t3 && s2t3.catalog === "two" && s2t3.schema === "s2" && s2t3.tableName === "t3");
      const extraEntry = attachedSchema.tables.find((t) => t.name === "extra");
      assert.ok(extraEntry && extraEntry.catalog === "temp");
      assert.equal(quoteTableRef("two.s2.t3", attachedSchema.tables), '"two"."s2"."t3"');
      assert.equal(quoteTableRef("extra", attachedSchema.tables), '"temp"."main"."extra"');

      const s2Res = await attachProvider.getTableData("two.s2.t3", 0);
      assert.equal(s2Res.rows[0][0], 99);

      const joinRes = await attachProvider.runQuery(
        'SELECT t1.id, two.t2.name, extra.tag FROM t1 JOIN two.t2 ON t1.id = two.t2.id JOIN temp.main.extra ON t1.id = extra.id'
      );
      assert.deepEqual(joinRes.rows, [[1, "alice", "vip"]]);

      // Wait for idle-close and confirm attachments replay transparently
      await new Promise((resolve) => setTimeout(resolve, 1250));
      assert.equal(attachProvider.isConnectionOpen(), false);
      const afterReplay = await attachProvider.getTableData("two.s2.t3", 0);
      assert.equal(afterReplay.rows[0][0], 99);
      const afterJoin = await attachProvider.runQuery(
        'SELECT extra.tag FROM temp.main.extra'
      );
      assert.deepEqual(afterJoin.rows, [["vip"]]);
      attachProvider.dispose();
      console.log("PASS multi-database & file attach + idle-close replay");
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(bundledProviderPath, { force: true });
    rmSync(bundledTypesPath, { force: true });
    rmSync(bundledRegistryPath, { force: true });
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
