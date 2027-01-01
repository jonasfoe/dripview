import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, it } from "vitest";
import { gzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  REPO_ROOT,
  loadTestEnv,
  writeDimensionedXlsx,
  writeMinimalXlsx,
  writeStoredZip,
} from "./harness";

let env;

beforeAll(async () => {
  env = await loadTestEnv();
});

afterAll(() => {
  env?.dispose();
});

describe("DripView format engines and DuckDBProvider", () => {
  it("queries sample.parquet and runs file_row_number + EXCLUDE SQL", async () => {
    const { DuckDBProvider } = env.exports;
    const sampleParquet = join(REPO_ROOT, "test", "sample.parquet");
    const provider = new DuckDBProvider(sampleParquet);
    try {
      await provider.connect();
      const schema = await provider.getSchema();
      assert.ok(
        schema.tables.some((t) => t.name === "data"),
        "Parquet should expose 'data' view"
      );
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table.rowCount > 0, "Parquet rowCount should be > 0");
      const res = await provider.getTableData("data", 0);
      assert.ok(res.rows.length > 0, "Parquet getTableData should return rows");
      const firstCol = table.columns[0].name;
      const quotedCol = `"${firstCol.replace(/"/g, '""')}"`;
      const escapedSample = sampleParquet.replace(/'/g, "''");
      const commentSql =
        `-- Note: test comment + file_row_number + EXCLUDE\n` +
        `SELECT file_row_number AS _row, ${quotedCol}, * EXCLUDE (${quotedCol}, file_row_number)\n` +
        `FROM read_parquet('${escapedSample}', file_row_number = true)\n` +
        `WHERE file_row_number IN (0, 2);`;
      const sqlRes = await provider.runQuery(commentSql);
      assert.equal(sqlRes.rows.length, 2);
      assert.equal(sqlRes.columns[0].name, "_row");
      assert.equal(sqlRes.columns[1].name, firstCol);
    } finally {
      provider.dispose();
    }
  });

  it("queries sample.csv", async () => {
    const { DuckDBProvider } = env.exports;
    const provider = new DuckDBProvider(
      join(REPO_ROOT, "test", "sample.csv")
    );
    try {
      await provider.connect();
      const schema = await provider.getSchema();
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table && table.rowCount > 0);
      const res = await provider.getTableData("data", 0);
      assert.ok(res.rows.length > 0);
    } finally {
      provider.dispose();
    }
  });

  it("queries TSV, csv.gz, tsv.gz (+ QUALIFY), jsonl.gz, and ndjson", async () => {
    const { DuckDBProvider } = env.exports;

    const tsvPath = join(env.workDir, "sample.tsv");
    writeFileSync(
      tsvPath,
      "id\tname\tscore\n1\talice\t99.5\n2\tbob\t87.0\n",
      "utf8"
    );
    const tsvProvider = new DuckDBProvider(tsvPath);
    try {
      await tsvProvider.connect();
      const schema = await tsvProvider.getSchema();
      const table = schema.tables.find((t) => t.name === "data");
      assert.ok(table);
      assert.equal(table.rowCount, 2);
      assert.deepEqual(
        table.columns.map((c) => c.name),
        ["id", "name", "score"]
      );
      const res = await tsvProvider.getTableData("data", 0);
      assert.equal(res.rows[0][1], "alice");
    } finally {
      tsvProvider.dispose();
    }

    const csvGzPath = join(env.workDir, "sample.csv.gz");
    writeFileSync(
      csvGzPath,
      gzipSync(
        Buffer.from("id,name,score\n1,alice,99.5\n2,bob,87.0\n", "utf8")
      )
    );
    const csvGzProvider = new DuckDBProvider(csvGzPath);
    try {
      await csvGzProvider.connect();
      const csvGzSchema = await csvGzProvider.getSchema();
      assert.equal(csvGzSchema.tables.find((t) => t.name === "data")?.rowCount, 2);
      const csvGzData = await csvGzProvider.getTableData("data", 0);
      assert.equal(csvGzData.rows[1][1], "bob");
    } finally {
      csvGzProvider.dispose();
    }

    const tsvGzPath = join(env.workDir, "sample.tsv.gz");
    writeFileSync(
      tsvGzPath,
      gzipSync(Buffer.from("id\tcity\n10\tberlin\n20\tparis\n", "utf8"))
    );
    const tsvGzProvider = new DuckDBProvider(tsvGzPath);
    try {
      await tsvGzProvider.connect();
      const tsvGzSchema = await tsvGzProvider.getSchema();
      assert.equal(tsvGzSchema.tables.find((t) => t.name === "data")?.rowCount, 2);
      const escapedTsvGz = tsvGzPath.replace(/'/g, "''");
      const qualifyGz = await tsvGzProvider.runQuery(
        `SELECT row_number() OVER () - 1 AS _row, "city", * EXCLUDE ("city") FROM read_csv_auto('${escapedTsvGz}', delim = '\\t') QUALIFY _row IN (0);`
      );
      assert.equal(qualifyGz.rows.length, 1);
      assert.equal(qualifyGz.rows[0][1], "berlin");
    } finally {
      tsvGzProvider.dispose();
    }

    const jsonlGzPath = join(env.workDir, "sample.jsonl.gz");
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
    try {
      await jsonlGzProvider.connect();
      const jsonlGzSchema = await jsonlGzProvider.getSchema();
      assert.equal(
        jsonlGzSchema.tables.find((t) => t.name === "data")?.rowCount,
        2
      );
      const jsonlGzData = await jsonlGzProvider.getTableData("data", 0);
      assert.equal(jsonlGzData.rows[0][1], "berlin");
    } finally {
      jsonlGzProvider.dispose();
    }

    const ndjsonPath = join(env.workDir, "sample.ndjson");
    writeFileSync(
      ndjsonPath,
      '{"id":1,"tag":"alpha"}\n{"id":2,"tag":"beta"}\n',
      "utf8"
    );
    const ndjsonProvider = new DuckDBProvider(ndjsonPath);
    try {
      await ndjsonProvider.connect();
      const ndjsonData = await ndjsonProvider.getTableData("data", 0);
      assert.equal(ndjsonData.rows[1][1], "beta");
    } finally {
      ndjsonProvider.dispose();
    }
  });

  it("supports multi-schema DuckDB, BigInt/VARIANT/BLOB, streaming cap, .db sniffing, and idle-close reconnect", async () => {
    const { DuckDBProvider, isSqliteFile, quoteTableRef } = env.exports;
    const dbPath = join(env.workDir, "sample.duckdb");
    {
      const inst = await DuckDBInstance.create(dbPath);
      const conn = await inst.connect();
      await conn.run(
        "CREATE TABLE users (id INTEGER, name VARCHAR); INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');"
      );
      await conn.run(
        "CREATE TABLE items (sku VARCHAR, qty INTEGER); INSERT INTO items VALUES ('A-1', 10);"
      );
      await conn.run(
        "CREATE TABLE variant_items (id INTEGER, payload VARIANT); INSERT INTO variant_items VALUES (1, 'hello'::VARIANT), (2, 42::VARIANT), (3, {'city':'Berlin'}::VARIANT);"
      );
      await conn.run(
        "CREATE SCHEMA analytics; CREATE TABLE analytics.events (id INTEGER, label VARCHAR); INSERT INTO analytics.events VALUES (1, 'click'), (2, 'view');"
      );
      conn.disconnectSync();
      inst.closeSync();
    }

    const provider = new DuckDBProvider(dbPath);
    try {
      await provider.connect();
      const schema = await provider.getSchema();
      assert.deepEqual(
        schema.tables.map((t) => t.name),
        ["items", "users", "variant_items", "analytics.events"]
      );
      const analyticsEntry = schema.tables.find(
        (t) => t.name === "analytics.events"
      );
      assert.equal(analyticsEntry?.schema, "analytics");
      assert.equal(analyticsEntry?.tableName, "events");
      assert.equal(analyticsEntry?.rowCount, 2);
      assert.equal(
        quoteTableRef("analytics.events", schema.tables),
        '"analytics"."events"'
      );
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
        'SELECT row_number() OVER () - 1 AS _row, "name", * EXCLUDE ("name") FROM "users" QUALIFY _row IN (0, 1);'
      );
      assert.equal(qualifyRes.rows.length, 2);
      assert.equal(qualifyRes.columns[0].name, "_row");
      assert.equal(qualifyRes.columns[1].name, "name");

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
    } finally {
      provider.dispose();
    }

    const duckdbCopy = join(env.workDir, "duck.db");
    copyFileSync(dbPath, duckdbCopy);
    assert.equal(isSqliteFile(duckdbCopy), false);

    const idleProvider = new DuckDBProvider(dbPath);
    try {
      await idleProvider.connect();
      assert.equal(idleProvider.isConnectionOpen(), true);
      await new Promise((resolve) => setTimeout(resolve, 1250));
      assert.equal(idleProvider.isConnectionOpen(), false);
      const reconnectedRes = await idleProvider.getTableData("users", 0);
      assert.equal(reconnectedRes.totalRows, 2);
      assert.equal(idleProvider.isConnectionOpen(), true);
    } finally {
      idleProvider.dispose();
    }
  });

  it("queries generated SQLite database when sqlite extension is available", async (ctx) => {
    const { DuckDBProvider } = env.exports;
    const sampleSqlite = join(env.workDir, "sample.sqlite");
    const db = new DatabaseSync(sampleSqlite);
    try {
      db.exec(`
        CREATE TABLE Customer (
          CustomerId INTEGER PRIMARY KEY,
          FirstName TEXT NOT NULL,
          Country TEXT NOT NULL
        );
        CREATE TABLE Invoice (
          InvoiceId INTEGER PRIMARY KEY,
          CustomerId INTEGER NOT NULL,
          Total REAL NOT NULL
        );
        INSERT INTO Customer VALUES
          (1, 'Luis', 'Brazil'),
          (2, 'Leonie', 'Germany'),
          (3, 'Francois', 'Canada'),
          (36, 'Hannah', 'Germany'),
          (38, 'Niklas', 'Germany');
        INSERT INTO Invoice VALUES
          (29, 36, 1.98),
          (30, 36, 3.96),
          (31, 1, 5.94);
      `);
    } finally {
      db.close();
    }

    const sqliteProvider = new DuckDBProvider(sampleSqlite);
    try {
      await sqliteProvider.connect();
      const schema = await sqliteProvider.getSchema();
      const cust = schema.tables.find((tbl) => tbl.name === "Customer");
      assert.ok(cust && cust.rowCount === 5);
      const rows = await sqliteProvider.getTableData("Customer", 0);
      assert.equal(rows.rows.length, 5);
      const hannah = await sqliteProvider.runQuery(
        'SELECT "FirstName" FROM "Customer" WHERE "CustomerId" = 36'
      );
      assert.equal(hannah.rows[0][0], "Hannah");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Failed to load DuckDB 'sqlite' extension")) {
        ctx.skip(`sqlite extension unavailable offline: ${msg}`);
        return;
      }
      throw err;
    } finally {
      sqliteProvider.dispose();
    }
  });

  it("queries synthetic (with and without dimension tags) XLSX workbooks when excel extension is available", async (ctx) => {
    const { DuckDBProvider, readXlsxSheetNames } = env.exports;
    const synthXlsx = join(env.workDir, "synthetic.xlsx");
    writeMinimalXlsx(synthXlsx);

    const synthXlsxProvider = new DuckDBProvider(synthXlsx);
    try {
      await synthXlsxProvider.connect();
      const synthSchema = await synthXlsxProvider.getSchema();
      assert.deepEqual(
        synthSchema.tables.map((tbl) => tbl.name),
        ["Users", "Orders"]
      );
      const usersData = await synthXlsxProvider.getTableData("Users", 0);
      assert.equal(usersData.totalRows, 1);
      assert.equal(usersData.rows[0][1], "Alice");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Failed to load DuckDB 'excel' extension")) {
        ctx.skip(`excel extension unavailable offline: ${msg}`);
        return;
      }
      throw err;
    } finally {
      synthXlsxProvider.dispose();
    }

    const dimXlsx = join(env.workDir, "dimensioned.xlsx");
    writeDimensionedXlsx(dimXlsx);
    const sheets = readXlsxSheetNames(dimXlsx);
    assert.deepEqual(sheets, ["Artist", "Customer", "Invoice"]);

    const xlsxProvider = new DuckDBProvider(dimXlsx);
    try {
      await xlsxProvider.connect();
      const schema = await xlsxProvider.getSchema();
      assert.equal(schema.tables.length, 3);
      assert.ok(
        schema.tables.every(
          (tbl) =>
            tbl.rowCount > 0 &&
            tbl.rowCountEstimated === true &&
            tbl.columns.length > 0 &&
            tbl.columnsEstimated === true
        )
      );
      assert.equal(schema.tables.find((tbl) => tbl.name === "Artist")?.rowCount, 3);
      assert.equal(schema.tables.find((tbl) => tbl.name === "Customer")?.rowCount, 5);
      assert.equal(schema.tables.find((tbl) => tbl.name === "Invoice")?.rowCount, 4);

      const invoiceData = await xlsxProvider.getTableData("Invoice", 0);
      assert.ok(invoiceData.totalRows === 4 && invoiceData.rows.length === 4);

      const refreshedSchema = await xlsxProvider.getSchema();
      const invEntry = refreshedSchema.tables.find((tbl) => tbl.name === "Invoice");
      assert.ok(
        invEntry &&
          invEntry.rowCount === 4 &&
          !invEntry.rowCountEstimated &&
          !invEntry.columnsEstimated &&
          invEntry.columns.length === 3
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Failed to load DuckDB 'excel' extension")) {
        ctx.skip(`dimensioned excel extension unavailable offline: ${msg}`);
        return;
      }
      throw err;
    } finally {
      xlsxProvider.dispose();
    }

    const spaceXlsx = join(env.workDir, "trailing-space.xlsx");
    writeMinimalXlsx(spaceXlsx, {
      sheetNames: ["Users", "Patients table "],
    });
    const spaceProvider = new DuckDBProvider(spaceXlsx);
    try {
      await spaceProvider.connect();
      const spaceSchema = await spaceProvider.getSchema();
      assert.deepEqual(
        spaceSchema.tables.map((tbl) => tbl.name),
        ["Users", "Patients table "]
      );
      const patientsData = await spaceProvider.getTableData("Patients table ", 0);
      assert.equal(patientsData.totalRows, 1);
      assert.equal(patientsData.rows[0][0], 10);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Failed to load DuckDB 'excel' extension")) {
        ctx.skip(`trailing-space excel extension unavailable offline: ${msg}`);
        return;
      }
      throw err;
    } finally {
      spaceProvider.dispose();
    }
  });

  it("reads Arrow IPC files when nanoarrow extension is available", async (ctx) => {
    const { DuckDBProvider } = env.exports;
    const arrowPath = join(env.workDir, "sample.arrow");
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
      await conn.run(
        `COPY (SELECT 1 AS id, 'hello' AS msg UNION ALL SELECT 2, 'arrow') TO '${escaped}' (FORMAT ARROW)`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.skip(`nanoarrow unavailable offline: ${msg}`);
      return;
    } finally {
      conn.disconnectSync();
      inst.closeSync();
    }

    const provider = new DuckDBProvider(arrowPath);
    try {
      await provider.connect();
      const schema = await provider.getSchema();
      const table = schema.tables.find((tbl) => tbl.name === "data");
      assert.ok(table && table.rowCount === 2);
      const res = await provider.getTableData("data", 0);
      assert.equal(res.rows[1][1], "arrow");
    } finally {
      provider.dispose();
    }
  });

  it("supports multi-database and file attach with alias disambiguation and idle-close replay", async () => {
    const { DuckDBProvider, quoteTableRef } = env.exports;
    const primaryDb = join(env.workDir, "primary.duckdb");
    const secondaryDb = join(env.workDir, "two.duckdb");
    const extraCsv = join(env.workDir, "extra.csv");
    writeFileSync(extraCsv, "id,tag\n1,vip\n", "utf8");

    for (const [dbFile, setupSql] of [
      [primaryDb, "CREATE TABLE t1 (id INTEGER); INSERT INTO t1 VALUES (1);"],
      [
        secondaryDb,
        "CREATE TABLE t2 (id INTEGER, name VARCHAR); INSERT INTO t2 VALUES (1, 'alice'); CREATE SCHEMA s2; CREATE TABLE s2.t3 (x INTEGER); INSERT INTO s2.t3 VALUES (99);",
      ],
    ]) {
      const inst = await DuckDBInstance.create(dbFile);
      const conn = await inst.connect();
      await conn.run(setupSql);
      conn.disconnectSync();
      inst.closeSync();
    }

    const attachProvider = new DuckDBProvider(primaryDb);
    try {
      await attachProvider.connect();
      await attachProvider.attachDatabase(secondaryDb, "two");
      await attachProvider.attachFile(extraCsv, "extra");
      const collidingAlias = await attachProvider.attachDatabase(
        secondaryDb,
        "primary"
      );
      assert.equal(collidingAlias, "primary_2");

      const attachedSchema = await attachProvider.getSchema();
      assert.ok(attachedSchema.tables.some((t) => t.name === "t1"));
      assert.ok(
        attachedSchema.tables.some(
          (t) => t.name === "two.t2" && t.catalog === "two"
        )
      );
      const s2t3 = attachedSchema.tables.find((t) => t.name === "two.s2.t3");
      assert.ok(
        s2t3 &&
          s2t3.catalog === "two" &&
          s2t3.schema === "s2" &&
          s2t3.tableName === "t3"
      );
      const extraEntry = attachedSchema.tables.find((t) => t.name === "extra");
      assert.ok(extraEntry && extraEntry.catalog === "temp");
      assert.equal(
        quoteTableRef("two.s2.t3", attachedSchema.tables),
        '"two"."s2"."t3"'
      );
      assert.equal(
        quoteTableRef("extra", attachedSchema.tables),
        '"temp"."main"."extra"'
      );

      const s2Res = await attachProvider.getTableData("two.s2.t3", 0);
      assert.equal(s2Res.rows[0][0], 99);

      const joinRes = await attachProvider.runQuery(
        "SELECT t1.id, two.t2.name, extra.tag FROM t1 JOIN two.t2 ON t1.id = two.t2.id JOIN temp.main.extra ON t1.id = extra.id"
      );
      assert.deepEqual(joinRes.rows, [[1, "alice", "vip"]]);

      await new Promise((resolve) => setTimeout(resolve, 1250));
      assert.equal(attachProvider.isConnectionOpen(), false);
      const afterReplay = await attachProvider.getTableData("two.s2.t3", 0);
      assert.equal(afterReplay.rows[0][0], 99);
      const afterJoin = await attachProvider.runQuery(
        "SELECT extra.tag FROM temp.main.extra"
      );
      assert.deepEqual(afterJoin.rows, [["vip"]]);
    } finally {
      attachProvider.dispose();
    }
  });

  it("uses lazy schema estimates for multi-object DuckDB files and caches opened view counts", async () => {
    const { DuckDBProvider } = env.exports;
    const lazyDbPath = join(env.workDir, "lazy_schema.duckdb");
    {
      const inst = await DuckDBInstance.create(lazyDbPath);
      const conn = await inst.connect();
      await conn.run(
        "CREATE TABLE t_alpha AS SELECT i AS id FROM range(1, 151) t(i); CREATE TABLE t_beta (x INT); INSERT INTO t_beta VALUES (10), (20); CREATE VIEW v_gamma AS SELECT * FROM t_beta;"
      );
      conn.disconnectSync();
      inst.closeSync();
    }
    const lazyProvider = new DuckDBProvider(lazyDbPath);
    try {
      await lazyProvider.connect();
      const lazySchema = await lazyProvider.getSchema({ lazyCounts: true });
      const tAlpha = lazySchema.tables.find((t) => t.name === "t_alpha");
      const tBeta = lazySchema.tables.find((t) => t.name === "t_beta");
      const vGamma = lazySchema.tables.find((t) => t.name === "v_gamma");
      assert.equal(tAlpha?.rowCount, 150);
      assert.equal(tAlpha?.rowCountEstimated, true);
      assert.equal(tBeta?.rowCount, 2);
      assert.equal(vGamma?.rowCount, -1);

      const page0Small = await lazyProvider.getTableData(
        "t_beta",
        0,
        undefined,
        undefined,
        undefined,
        100
      );
      assert.equal(page0Small.hasMore, false);
      assert.equal(page0Small.totalRows, 2);
      assert.equal(page0Small.totalRowsEstimated, false);

      const viewPage0 = await lazyProvider.getTableData(
        "v_gamma",
        0,
        undefined,
        undefined,
        undefined,
        100
      );
      assert.equal(viewPage0.hasMore, false);
      assert.equal(viewPage0.totalRows, 2);
      const refreshedLazySchema = await lazyProvider.getSchema({
        lazyCounts: true,
      });
      assert.equal(
        refreshedLazySchema.tables.find((t) => t.name === "v_gamma")?.rowCount,
        2
      );
    } finally {
      lazyProvider.dispose();
    }
  });

  it("opens .mzpeak containers via zipfs with lazy multi-table views and cross-table joins", async (ctx) => {
    const { DuckDBProvider } = env.exports;
    const metaParquet = join(env.workDir, "mz-spectra-meta.parquet");
    const dataParquet = join(env.workDir, "mz-spectra-data.parquet");
    const mzpeakPath = join(env.workDir, "run.mzpeak");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS scan_id, 'Orbitrap Astral' AS instrument UNION ALL SELECT 2, 'timsTOF') TO '${metaParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 1 AS scan_id, 450.25 AS mz, 1200.0 AS intensity UNION ALL SELECT 2, 612.50, 3400.0) TO '${dataParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    writeStoredZip(mzpeakPath, [
      ["mzpeak_index.json", JSON.stringify({ format_version: "0.9", run: "run_01" })],
      ["spectra_metadata.parquet", readFileSync(metaParquet)],
      ["spectra_data.parquet", readFileSync(dataParquet)],
      ["__MACOSX/._spectra_data.parquet", "junk"],
    ]);

    const provider = new DuckDBProvider(mzpeakPath);
    try {
      try {
        await provider.connect();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Failed to load DuckDB 'zipfs' extension")) {
          ctx.skip(`zipfs extension unavailable offline: ${msg}`);
          return;
        }
        throw err;
      }

      const schema = await provider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        schema.tables.map((tbl) => tbl.name),
        ["spectra_data", "spectra_metadata", "mzpeak_index"]
      );
      const dataTable = schema.tables.find((tbl) => tbl.name === "spectra_data");
      const metaTable = schema.tables.find((tbl) => tbl.name === "spectra_metadata");
      const indexTable = schema.tables.find((tbl) => tbl.name === "mzpeak_index");
      assert.equal(dataTable?.rowCount, 2);
      assert.equal(Boolean(dataTable?.rowCountEstimated), false);
      assert.equal(metaTable?.rowCount, 2);
      assert.equal(Boolean(metaTable?.rowCountEstimated), false);
      assert.equal(indexTable?.rowCount, 1);
      assert.equal(Boolean(indexTable?.rowCountEstimated), false);
      assert.ok(metaTable && metaTable.columns.length === 2);

      const metaPage = await provider.getTableData("spectra_metadata", 0);
      assert.equal(metaPage.totalRows, 2);
      assert.deepEqual(metaPage.rows, [
        [1, "Orbitrap Astral"],
        [2, "timsTOF"],
      ]);

      const indexPage = await provider.getTableData("mzpeak_index", 0);
      assert.equal(indexPage.totalRows, 1);
      assert.deepEqual(indexPage.rows, [["0.9", "run_01"]]);

      const joined = await provider.runQuery(
        'SELECT m.scan_id, m.instrument, d.mz FROM "spectra_metadata" m JOIN "spectra_data" d USING (scan_id) ORDER BY m.scan_id'
      );
      assert.deepEqual(joined.rows, [
        [1, "Orbitrap Astral", 450.25],
        [2, "timsTOF", 612.5],
      ]);
    } finally {
      provider.dispose();
    }
  });

  it("opens .tacozip and opt-in .zip Parquet containers via zipfs", async (ctx) => {
    const { DuckDBProvider } = env.exports;
    const samplesParquet = join(env.workDir, "taco-samples.parquet");
    const zipItemsParquet = join(env.workDir, "zip-items.parquet");
    const tacoPath = join(env.workDir, "sentinel.tacozip");
    const zipPath = join(env.workDir, "bundle.zip");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS tile_id, 'Berlin' AS city UNION ALL SELECT 2, 'Munich') TO '${samplesParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 10 AS id, 'alpha' AS label) TO '${zipItemsParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    writeStoredZip(tacoPath, [
      ["COLLECTION.json", JSON.stringify({ id: "eo-berlin", version: "1.0" })],
      ["METADATA/samples.parquet", readFileSync(samplesParquet)],
    ]);
    writeStoredZip(zipPath, [
      ["nested/items.parquet", readFileSync(zipItemsParquet)],
      ["notes.csv", "id,note\n10,ok\n"],
    ]);

    const tacoProvider = new DuckDBProvider(tacoPath);
    try {
      try {
        await tacoProvider.connect();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Failed to load DuckDB 'zipfs' extension")) {
          ctx.skip(`zipfs extension unavailable offline: ${msg}`);
          return;
        }
        throw err;
      }

      const tacoSchema = await tacoProvider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        tacoSchema.tables.map((tbl) => tbl.name),
        ["METADATA/samples", "COLLECTION"]
      );
      const samplesTbl = tacoSchema.tables.find((tbl) => tbl.name === "METADATA/samples");
      assert.equal(samplesTbl?.rowCount, 2);
      assert.equal(Boolean(samplesTbl?.rowCountEstimated), false);
      const colTbl = tacoSchema.tables.find((tbl) => tbl.name === "COLLECTION");
      assert.equal(colTbl?.rowCount, 1);

      const tacoPage = await tacoProvider.getTableData("METADATA/samples", 0);
      assert.deepEqual(tacoPage.rows, [
        [1, "Berlin"],
        [2, "Munich"],
      ]);
    } finally {
      tacoProvider.dispose();
    }

    const zipProvider = new DuckDBProvider(zipPath);
    try {
      await zipProvider.connect();
      const zipSchema = await zipProvider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        zipSchema.tables.map((tbl) => tbl.name),
        ["nested/items", "notes"]
      );
      assert.equal(zipSchema.tables[0].rowCount, 1);
      const joined = await zipProvider.runQuery(
        'SELECT i.id, i.label, n.note FROM "nested/items" i JOIN "notes" n USING (id)'
      );
      assert.deepEqual(joined.rows, [[10, "alpha", "ok"]]);
    } finally {
      zipProvider.dispose();
    }
  });

  it("reads and attaches Vortex (.vortex) files when vortex extension is available", async (ctx) => {
    const { DuckDBProvider } = env.exports;
    const vortexPath = join(env.workDir, "sample.vortex");
    const hostDbPath = join(env.workDir, "vortex-host.duckdb");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        try {
          await conn.run("LOAD vortex");
        } catch {
          await conn.run("INSTALL vortex");
          await conn.run("LOAD vortex");
        }
        const escaped = vortexPath.replace(/'/g, "''");
        await conn.run(
          `COPY (
            SELECT 1 AS id, 'hello' AS msg, 3.14::DECIMAL(4,2) AS score, [1, 2] AS arr, {a: 10, b: 'x'} AS obj
            UNION ALL
            SELECT 2, 'vortex', NULL, [3], {a: 20, b: 'y'}
          ) TO '${escaped}' (FORMAT VORTEX)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.skip(`vortex extension unavailable offline: ${msg}`);
        return;
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const provider = new DuckDBProvider(vortexPath);
    try {
      await provider.connect();
      const schema = await provider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        schema.tables.map((tbl) => tbl.name),
        ["data"]
      );
      const dataTable = schema.tables[0];
      assert.equal(dataTable.rowCount, -1);
      assert.deepEqual(
        dataTable.columns.map((c) => c.name),
        ["id", "msg", "score", "arr", "obj"]
      );

      const page0 = await provider.getTableData("data", 0, "id", "DESC");
      assert.equal(page0.totalRows, 2);
      assert.equal(page0.totalRowsEstimated, false);
      assert.equal(page0.rows[0][0], 2);
      assert.equal(page0.rows[0][1], "vortex");
      assert.equal(page0.rows[0][2], null);
      assert.ok(page0.rows.every((row) => row.every((cell) => cell !== "[object Object]")));
      assert.deepEqual(JSON.parse(page0.rows[0][3]), [3]);
      assert.deepEqual(JSON.parse(page0.rows[0][4]), { a: 20, b: "y" });

      const cachedSchema = await provider.getSchema({ lazyCounts: true });
      assert.equal(cachedSchema.tables[0]?.rowCount, 2);
      assert.equal(Boolean(cachedSchema.tables[0]?.rowCountEstimated), false);

      const countRes = await provider.runQuery('SELECT COUNT(*)::BIGINT FROM "data"');
      assert.equal(countRes.rows[0][0], 2);
      const sumRes = await provider.runQuery('SUMMARIZE "data"');
      assert.equal(sumRes.rows.length, 5);
    } finally {
      provider.dispose();
    }

    {
      const inst = await DuckDBInstance.create(hostDbPath);
      const conn = await inst.connect();
      try {
        await conn.run(
          "CREATE TABLE labels (id INTEGER, tag VARCHAR); INSERT INTO labels VALUES (1, 'primary'), (2, 'secondary');"
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const attachProvider = new DuckDBProvider(hostDbPath);
    try {
      await attachProvider.connect();
      const alias = await attachProvider.attachFile(vortexPath, "events_vtx");
      assert.equal(alias, "events_vtx");

      const attachedSchema = await attachProvider.getSchema({ lazyCounts: true });
      const attachedEntry = attachedSchema.tables.find((tbl) => tbl.name === "events_vtx");
      assert.ok(attachedEntry && attachedEntry.catalog === "temp");

      const joined = await attachProvider.runQuery(
        'SELECT l.id, l.tag, v.msg FROM "labels" l JOIN "temp"."main"."events_vtx" v USING (id) ORDER BY l.id'
      );
      assert.deepEqual(joined.rows, [
        [1, "primary", "hello"],
        [2, "secondary", "vortex"],
      ]);

      await new Promise((resolve) => setTimeout(resolve, 1250));
      assert.equal(attachProvider.isConnectionOpen(), false);
      const replayed = await attachProvider.runQuery(
        'SELECT msg FROM "temp"."main"."events_vtx" WHERE id = 2'
      );
      assert.deepEqual(replayed.rows, [["vortex"]]);
    } finally {
      attachProvider.dispose();
    }
  });

  it("isolates concurrent shared-instance tabs and releases .duckdb locks on idle detach", async () => {
    const { DuckDBProvider, closeSharedDuckDBInstance } = env.exports;
    const csvA = join(env.workDir, "shared_a.csv");
    const csvB = join(env.workDir, "shared_b.csv");
    writeFileSync(csvA, "col_a\n10\n", "utf8");
    writeFileSync(csvB, "col_b,extra\n20,ok\n", "utf8");

    const dbA = join(env.workDir, "shared_lock_a.duckdb");
    const dbB = join(env.workDir, "shared_lock_b.duckdb");
    for (const [p, sql] of [
      [dbA, "CREATE TABLE items (v INT); INSERT INTO items VALUES (1);"],
      [dbB, "CREATE TABLE other (k VARCHAR); INSERT INTO other VALUES ('b');"],
    ]) {
      const inst = await DuckDBInstance.create(p);
      const conn = await inst.connect();
      try {
        await conn.run(sql);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const pCsvA = new DuckDBProvider(csvA);
    const pCsvB = new DuckDBProvider(csvB);
    const pDbA = new DuckDBProvider(dbA);
    const pDbB = new DuckDBProvider(dbB);
    try {
      await Promise.all([pCsvA.connect(), pCsvB.connect(), pDbA.connect(), pDbB.connect()]);

      const [sCsvA, sCsvB, sDbA, sDbB] = await Promise.all([
        pCsvA.getSchema({ lazyCounts: true }),
        pCsvB.getSchema({ lazyCounts: true }),
        pDbA.getSchema({ lazyCounts: true }),
        pDbB.getSchema({ lazyCounts: true }),
      ]);
      assert.deepEqual(
        sCsvA.tables.find((t) => t.name === "data")?.columns.map((c) => c.name),
        ["col_a"]
      );
      assert.deepEqual(
        sCsvB.tables.find((t) => t.name === "data")?.columns.map((c) => c.name),
        ["col_b", "extra"]
      );
      assert.deepEqual(sDbA.tables.map((t) => t.name), ["items"]);
      assert.deepEqual(sDbB.tables.map((t) => t.name), ["other"]);

      // Keep pDbB busy briefly while pDbA idle-detaches, then verify external RW write on dbA succeeds
      await new Promise((resolve) => setTimeout(resolve, 650));
      const keepAlive = await pDbB.getTableData("other", 0);
      assert.deepEqual(keepAlive.rows, [["b"]]);
      await new Promise((resolve) => setTimeout(resolve, 650));
      assert.equal(pDbA.isConnectionOpen(), false);
      assert.equal(pDbB.isConnectionOpen(), true);

      const rw = await DuckDBInstance.create(dbA);
      const rwc = await rw.connect();
      try {
        await rwc.run("INSERT INTO items VALUES (2)");
      } finally {
        rwc.disconnectSync();
        rw.closeSync();
      }

      const reloaded = await pDbA.getTableData("items", 0);
      assert.equal(reloaded.totalRows, 2);

      // Interrupt an in-flight query via dispose() and verify OS lock is released cleanly after drain
      const slowQuery = pDbA
        .runQuery("SELECT COUNT(*) FROM range(50000000) a, range(10) b", 10)
        .catch((err) => err);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pDbA.dispose();
      assert.equal(pDbA.isConnectionOpen(), false);
      await slowQuery;
      await new Promise((resolve) => setTimeout(resolve, 100));

      const rwAfterDispose = await DuckDBInstance.create(dbA);
      const rwcAfterDispose = await rwAfterDispose.connect();
      try {
        await rwcAfterDispose.run("INSERT INTO items VALUES (3)");
      } finally {
        rwcAfterDispose.disconnectSync();
        rwAfterDispose.closeSync();
      }
    } finally {
      pCsvA.dispose();
      pCsvB.dispose();
      pDbA.dispose();
      pDbB.dispose();
      await new Promise((resolve) => setTimeout(resolve, 50));
      closeSharedDuckDBInstance();
    }
  });

  it("handles CSV inf/infinity DATE inference and out-of-range DATE/TIMESTAMP values without throwing", async () => {
    const { DuckDBProvider } = env.exports;
    const csvPath = join(env.workDir, "inf_column.csv");
    writeFileSync(
      csvPath,
      "id,score,ratio\n1,0.5,inf\n2,0.2,\n3,0.1,-inf\n4,0.9,infinity\n",
      "utf8"
    );

    const provider = new DuckDBProvider(csvPath);
    try {
      await provider.connect();
      const page = await provider.getTableData("data", 0);
      assert.deepEqual(
        page.rows.map((row) => row[2]),
        ["infinity", null, "-infinity", "infinity"]
      );

      const res = await provider.runQuery(`
        SELECT
          DATE '2026-01-15' AS d_norm,
          DATE 'infinity' AS d_pos_inf,
          DATE '-infinity' AS d_neg_inf,
          DATE '300000-01-01' AS d_far,
          TIMESTAMP '2026-01-15 12:34:56.789' AS ts_norm,
          TIMESTAMP 'infinity' AS ts_pos_inf,
          TIMESTAMP '-infinity' AS ts_neg_inf,
          TIMESTAMP '290000-01-01 00:00:00' AS ts_far,
          TIMESTAMPTZ 'infinity' AS tstz_inf,
          [DATE 'infinity', DATE '2026-01-15'] AS list_inf,
          {d: DATE '-infinity', ts: TIMESTAMP 'infinity'} AS struct_inf
      `);
      assert.equal(res.rows.length, 1);
      const row = res.rows[0];
      assert.equal(row[0], "2026-01-15T00:00:00.000Z");
      assert.equal(row[1], "infinity");
      assert.equal(row[2], "-infinity");
      assert.equal(row[3], "300000-01-01");
      assert.equal(row[4], "2026-01-15T12:34:56.789Z");
      assert.equal(row[5], "infinity");
      assert.equal(row[6], "-infinity");
      assert.equal(row[7], "290000-01-01 00:00:00");
      assert.equal(row[8], "infinity");
      assert.equal(row[9], '["infinity","2026-01-15T00:00:00.000Z"]');
      assert.equal(row[10], '{"d":"-infinity","ts":"infinity"}');
    } finally {
      provider.dispose();
    }
  });

  it("opens Hive-partitioned, sharded Parquet, and QPX/multi-file folders as datasets", async () => {
    const { DuckDBProvider } = env.exports;
    const baseDir = join(env.workDir, "folder-formats");

    // 1. Hive-partitioned Parquet
    const hiveDir = join(baseDir, "hive_sales");
    mkdirSync(join(hiveDir, "year=2024"), { recursive: true });
    mkdirSync(join(hiveDir, "year=2025"), { recursive: true });

    // 2. Sharded Parquet
    const shardDir = join(baseDir, "sharded_events");
    mkdirSync(shardDir, { recursive: true });

    // 3. QPX / multi-file folder
    const qpxDir = join(baseDir, "qpx_study");
    mkdirSync(qpxDir, { recursive: true });

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS order_id, 100.0 AS amount) TO '${join(hiveDir, "year=2024", "p1.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 2 AS order_id, 250.0 AS amount UNION ALL SELECT 3, 300.0) TO '${join(hiveDir, "year=2025", "p2.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );

        await conn.run(
          `COPY (SELECT 10 AS id, 'boot' AS ev) TO '${join(shardDir, "part-0000.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 11 AS id, 'ready' AS ev UNION ALL SELECT 12, 'done') TO '${join(shardDir, "part-0001.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );

        await conn.run(
          `COPY (SELECT 1 AS sample_id, 'PEPTIDE_A' AS seq UNION ALL SELECT 2, 'PEPTIDE_B') TO '${join(qpxDir, "PXD999.psm.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 1 AS sample_id, 42.5 AS intensity) TO '${join(qpxDir, "PXD999.feature.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }
    writeFileSync(
      join(qpxDir, "sdrf.csv"),
      "sample_id,tissue\n1,liver\n2,brain\n",
      "utf8"
    );
    writeFileSync(
      join(qpxDir, "datapackage.json"),
      JSON.stringify({ name: "pxd999" }),
      "utf8"
    );

    // Verify Hive-partitioned Parquet
    const hiveProvider = new DuckDBProvider(hiveDir);
    try {
      await hiveProvider.connect();
      const schema = await hiveProvider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        schema.tables.map((t) => t.name),
        ["data"]
      );
      assert.equal(schema.tables[0].rowCount, 3);
      assert.equal(Boolean(schema.tables[0].rowCountEstimated), false);
      assert.ok(schema.tables[0].columns.some((c) => c.name === "year"));

      const page = await hiveProvider.getTableData("data", 0, "order_id", "ASC");
      assert.equal(page.totalRows, 3);
      assert.equal(page.rows[0][0], 1);
      assert.equal(String(page.rows[0][2]), "2024");
      assert.equal(String(page.rows[2][2]), "2025");
    } finally {
      hiveProvider.dispose();
    }

    // Verify Sharded Parquet
    const shardProvider = new DuckDBProvider(shardDir);
    try {
      await shardProvider.connect();
      const schema = await shardProvider.getSchema({ lazyCounts: true });
      assert.equal(schema.tables.length, 1);
      assert.equal(schema.tables[0].name, "data");
      assert.equal(schema.tables[0].rowCount, 3);
      assert.equal(Boolean(schema.tables[0].rowCountEstimated), false);
      const page = await shardProvider.getTableData("data", 0, "id", "ASC");
      assert.deepEqual(
        page.rows.map((r) => r[0]),
        [10, 11, 12]
      );
    } finally {
      shardProvider.dispose();
    }

    // Verify QPX / multi-file folder + cross-table JOIN
    const qpxProvider = new DuckDBProvider(qpxDir);
    try {
      await qpxProvider.connect();
      const schema = await qpxProvider.getSchema({ lazyCounts: true });
      assert.deepEqual(
        schema.tables.map((t) => t.name),
        ["feature", "psm", "sdrf", "datapackage"]
      );
      assert.equal(schema.tables[0].rowCount, 1);
      assert.equal(Boolean(schema.tables[0].rowCountEstimated), false);
      assert.equal(schema.tables[1].rowCount, 2);
      assert.equal(Boolean(schema.tables[1].rowCountEstimated), false);
      assert.equal(schema.tables[2].rowCount, 2);
      assert.equal(schema.tables[3].rowCount, 1);

      const joined = await qpxProvider.runQuery(
        'SELECT p.seq, f.intensity, s.tissue FROM "psm" p JOIN "feature" f USING (sample_id) JOIN "sdrf" s USING (sample_id)'
      );
      assert.deepEqual(joined.rows, [["PEPTIDE_A", 42.5, "liver"]]);
    } finally {
      qpxProvider.dispose();
    }

    // Empty folder surfaces clear error
    const emptyDir = join(baseDir, "empty_folder");
    mkdirSync(emptyDir, { recursive: true });
    const emptyProvider = new DuckDBProvider(emptyDir);
    try {
      await assert.rejects(
        () => emptyProvider.connect(),
        /No supported dataset/
      );
    } finally {
      emptyProvider.dispose();
    }
  });

  it("opens .geoparquet and Parquet 2.11+ V2 spatial files and renders readable WKT", async () => {
    const { DuckDBProvider } = env.exports;
    const gpV1Path = join(env.workDir, "geo_v1.geoparquet");
    const gpV2Path = join(env.workDir, "geo_v2.parquet");
    const escV1 = gpV1Path.replace(/'/g, "''");
    const escV2 = gpV2Path.replace(/'/g, "''");

    const inst = await DuckDBInstance.create();
    const conn = await inst.connect();
    try {
      const geoSql = `
        SELECT
          1 AS id,
          'POINT (1 2)'::GEOMETRY AS geom_pt,
          'POINT Z (1 2 3)'::GEOMETRY AS geom_ptz,
          'POINT EMPTY'::GEOMETRY AS geom_empty,
          'LINESTRING (0 0, 1 1, 2 0)'::GEOMETRY AS geom_ls,
          'POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))'::GEOMETRY AS geom_poly,
          'MULTIPOINT ((0 0), (1 1))'::GEOMETRY AS geom_mp,
          'GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1))'::GEOMETRY AS geom_gc
        UNION ALL
        SELECT
          2 AS id,
          NULL::GEOMETRY,
          NULL::GEOMETRY,
          NULL::GEOMETRY,
          NULL::GEOMETRY,
          NULL::GEOMETRY,
          NULL::GEOMETRY,
          NULL::GEOMETRY
      `;
      await conn.run(
        `COPY (${geoSql}) TO '${escV1}' (FORMAT PARQUET, GEOPARQUET_VERSION 'V1')`
      );
      await conn.run(
        `COPY (${geoSql}) TO '${escV2}' (FORMAT PARQUET, GEOPARQUET_VERSION 'V2')`
      );
    } finally {
      conn.disconnectSync();
      inst.closeSync();
    }

    for (const filePath of [gpV1Path, gpV2Path]) {
      const provider = new DuckDBProvider(filePath);
      try {
        await provider.connect();
        const schema = await provider.getSchema({ lazyCounts: true });
        assert.equal(schema.tables.length, 1);
        assert.equal(schema.tables[0].rowCount, 2);
        assert.equal(Boolean(schema.tables[0].rowCountEstimated), false);

        const page = await provider.getTableData("data", 0, "id", "ASC");
        assert.equal(page.totalRows, 2);
        assert.equal(page.rows[0][1], "POINT (1 2)");
        assert.equal(page.rows[0][2], "POINT Z (1 2 3)");
        assert.equal(page.rows[0][3], "POINT EMPTY");
        assert.equal(page.rows[0][4], "LINESTRING (0 0, 1 1, 2 0)");
        assert.equal(
          page.rows[0][5],
          "POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))"
        );
        assert.equal(page.rows[0][6], "MULTIPOINT (0 0, 1 1)");
        assert.equal(
          page.rows[0][7],
          "GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1))"
        );
        assert.equal(page.rows[1][1], null);

        // Nested LIST<GEOMETRY> and STRUCT(g GEOMETRY)
        const nested = await provider.runQuery(
          "SELECT [geom_pt, geom_ls] AS g_list, { g: geom_pt, label: 'ok' } AS g_struct FROM data WHERE id = 1"
        );
        assert.ok(String(nested.rows[0][0]).includes("POINT (1 2)"));
        assert.ok(String(nested.rows[0][0]).includes("LINESTRING (0 0, 1 1, 2 0)"));
        assert.ok(String(nested.rows[0][1]).includes("POINT (1 2)"));

        // Filter on GEOMETRY using WKT string literal
        const filtered = await provider.getTableData(
          "data",
          0,
          "id",
          "ASC",
          undefined,
          100,
          undefined,
          [{ id: "f1", column: "geom_pt", op: "eq", value: "POINT (1 2)", columnType: "GEOMETRY" }]
        );
        assert.equal(filtered.rows.length, 1);
        assert.equal(filtered.rows[0][0], 1);
      } finally {
        provider.dispose();
      }
    }
  });

  it("captures binary PNG image cells from BLOB and Hugging Face STRUCT columns while preserving formatBlob text", async () => {
    const { DuckDBProvider } = env.exports;
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngHex = Buffer.from(pngB64, "base64").toString("hex");
    const duckHex = pngHex.replace(/(..)/g, "\\x$1");
    const parquetPath = join(env.workDir, "vision_images.parquet");

    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    await conn.run(
      `COPY (
         SELECT 1 AS id,
                '${duckHex}'::BLOB AS raw_img,
                {'bytes': '${duckHex}'::BLOB, 'path': 'sample.png'} AS hf_img,
                '\\xDE\\xAD\\xBE\\xEF'::BLOB AS other_blob
       ) TO '${parquetPath.replace(/\\/g, "/")}' (FORMAT PARQUET)`
    );
    conn.closeSync();
    inst.closeSync();

    const provider = new DuckDBProvider(parquetPath);
    try {
      await provider.connect();
      const page = await provider.getTableData("data", 0);
      // formatBlob text remains unchanged
      assert.ok(String(page.rows[0][1]).startsWith("\\x89504e47"));
      assert.equal(page.rows[0][3], "\\xdeadbeef");
      // Raw bytes captured separately
      assert.ok(page.cellImages, "expected cellImages map");
      assert.equal(page.cellImages.get("0:1")?.mime, "image/png");
      assert.equal(page.cellImages.get("0:1")?.width, 1);
      assert.equal(page.cellImages.get("0:2")?.sourceKind, "struct");
      assert.equal(page.cellImages.get("0:2")?.path, "sample.png");
      assert.equal(page.cellImages.get("0:3"), undefined);
    } finally {
      provider.dispose();
    }
  });
});
