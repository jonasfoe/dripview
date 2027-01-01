import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { fileURLToPath } from "node:url";
import { computeColumnSparklinesInMemory } from "../../src/shared/sparklines";
import { computeColumnSummaryInMemory } from "../../src/shared/summary";
import {
  createMockContext,
  loadTestEnv,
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

describe("DripView pure unit tests", () => {
  it("truncates oversized grid cells without mutating input", () => {
    const { MAX_GRID_CELL_CHARS, truncatePageRows } = env.exports;
    const longStr = "x".repeat(MAX_GRID_CELL_CHARS + 50);
    const input = [["short", longStr]];
    const { rows, truncatedCells } = truncatePageRows(input);
    assert.equal(rows[0][0], "short");
    assert.equal(rows[0][1].length, MAX_GRID_CELL_CHARS + 1);
    assert.ok(rows[0][1].endsWith("…"));
    assert.deepEqual(truncatedCells, [[0, 1]]);
    assert.equal(input[0][1], longStr);
  });

  it("manages SessionRegistry tab reuse, key normalization, and Chat focus preservation", () => {
    const { SessionRegistry, uriSessionKey, ai } = env.exports;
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
    assert.equal(registry.get(uri1), panelEntry);
    assert.equal(registry.getActive(), panelEntry);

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
    assert.equal(registry.getActive(), activeEntry);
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

    const reg = new ai.SessionRegistry();
    const u1 = env.mockVscode.Uri.file("/tmp/focus-one.csv");
    const u2 = env.mockVscode.Uri.file("/tmp/focus-two.csv");
    const p1 = { visible: true, active: false, reveal() {} };
    const p2 = { visible: true, active: false, reveal() {} };
    const e1 = { panel: p1, session: { async applyTarget() {} } };
    const e2 = { panel: p2, session: { async applyTarget() {} } };
    reg.register(u1, e1);
    reg.register(u2, e2);
    reg.markFocused(e2);
    assert.equal(reg.getActive(), e2);
    p1.active = true;
    assert.equal(reg.getActive(), e1);
    p1.active = false;
    reg.markFocused(e1);
    p1.visible = false;
    p2.visible = false;
    assert.equal(reg.getActive(), e1);
  });

  it("resolves schema target mode (native vs partial-schema vs value)", () => {
    const { resolveSchemaTargetMode } = env.exports;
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
  });

  it("handles duckdbFormats (SQLite magic sniffing, UNC/URI formatting, stripDataExtension, allocateAlias)", () => {
    const {
      isSqliteFile,
      isUncPath,
      buildSqliteImmutableUri,
      stripDataExtension,
      allocateAlias,
      quoteTableRef,
    } = env.exports.formats;

    const fakeSqlite = join(env.workDir, "fake.db");
    writeFileSync(fakeSqlite, Buffer.from("SQLite format 3\0extra_bytes"));
    assert.equal(isSqliteFile(fakeSqlite), true);
    assert.equal(isSqliteFile(join(env.workDir, "any.sqlite")), true);
    assert.equal(isSqliteFile(join(env.workDir, "any.sqlite3")), true);
    assert.equal(isSqliteFile(join(env.workDir, "missing.db")), false);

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

    assert.equal(stripDataExtension("events.csv.gz"), "events");
    assert.equal(stripDataExtension("events.csv.zst"), "events");
    assert.equal(stripDataExtension("metrics.jsonl.gz"), "metrics");
    assert.equal(stripDataExtension("metrics.jsonl.zst"), "metrics");
    assert.equal(stripDataExtension("archive.parquet"), "archive");
    assert.equal(stripDataExtension("events.vortex"), "events");

    const {
      isMzPeakFile,
      isTacoZipFile,
      isZipContainerFile,
      isZipContainerMemberSupported,
      buildZipfsMemberUri,
      assignZipContainerTableNames,
      resolveArchiveMemberTable,
      SUPPORTED_DATA_EXTENSIONS,
      ATTACHABLE_DATA_EXTENSIONS,
    } = env.exports;
    assert.equal(isMzPeakFile("/data/sample.mzpeak"), true);
    assert.equal(isMzPeakFile("/data/sample.parquet"), false);
    assert.equal(isTacoZipFile("/data/sentinel.tacozip"), true);
    assert.equal(isTacoZipFile("/data/sample.zip"), false);
    assert.equal(isZipContainerFile("/data/sample.mzpeak"), true);
    assert.equal(isZipContainerFile("/data/sentinel.tacozip"), true);
    assert.equal(isZipContainerFile("/data/archive.zip"), true);
    assert.equal(isZipContainerFile("/data/sample.parquet"), false);
    assert.ok(SUPPORTED_DATA_EXTENSIONS.includes("tacozip"));
    assert.ok(SUPPORTED_DATA_EXTENSIONS.includes("zip"));
    assert.ok(ATTACHABLE_DATA_EXTENSIONS.includes("tacozip"));
    assert.ok(ATTACHABLE_DATA_EXTENSIONS.includes("zip"));
    assert.equal(isZipContainerMemberSupported("spectra_metadata.parquet"), true);
    assert.equal(isZipContainerMemberSupported("mzpeak_index.json"), true);
    assert.equal(isZipContainerMemberSupported("events.vortex"), false);
    assert.equal(isZipContainerMemberSupported("__MACOSX/._spectra.parquet"), false);
    assert.equal(isZipContainerMemberSupported("._hidden.parquet"), false);
    assert.equal(isZipContainerMemberSupported("README.md"), false);
    assert.equal(
      buildZipfsMemberUri("C:\\runs\\sample.mzpeak", "/spectra_data.parquet"),
      "zip://C:/runs/sample.mzpeak!/spectra_data.parquet"
    );
    assert.deepEqual(
      assignZipContainerTableNames([
        "mzpeak_index.json",
        "spectra_metadata.parquet",
        "spectra_data.parquet",
        "notes.csv",
      ]),
      [
        { memberPath: "spectra_data.parquet", tableName: "spectra_data" },
        { memberPath: "spectra_metadata.parquet", tableName: "spectra_metadata" },
        { memberPath: "notes.csv", tableName: "notes" },
        { memberPath: "mzpeak_index.json", tableName: "mzpeak_index" },
      ]
    );
    assert.deepEqual(
      assignZipContainerTableNames([
        "nested/table.parquet",
        "nested/table.csv",
      ]),
      [
        { memberPath: "nested/table.parquet", tableName: "nested/table.parquet" },
        { memberPath: "nested/table.csv", tableName: "nested/table.csv" },
      ]
    );
    assert.equal(
      resolveArchiveMemberTable("spectra_metadata.parquet", [
        "spectra_data",
        "spectra_metadata",
      ]),
      "spectra_metadata"
    );
    assert.equal(
      resolveArchiveMemberTable("nested\\table.parquet", [
        "nested/table.parquet",
        "nested/table.csv",
      ]),
      "nested/table.parquet"
    );

    const {
      SINGLE_FILE_FORMAT_SPECS,
      findSingleFileFormatSpec,
      createDuckDBSourceAdapter,
    } = env.exports;
    assert.ok(SINGLE_FILE_FORMAT_SPECS.length >= 5);
    assert.equal(findSingleFileFormatSpec("data.parquet")?.id, "parquet");
    assert.equal(
      findSingleFileFormatSpec("data.parquet")?.rowCountStrategy,
      "parquet-metadata"
    );
    assert.equal(
      findSingleFileFormatSpec("vec.arrow")?.requiredExtension,
      "nanoarrow"
    );
    assert.deepEqual(findSingleFileFormatSpec("events.vortex"), {
      id: "vortex",
      extensions: [".vortex"],
      readerFn: "read_vortex",
      requiredExtension: "vortex",
      rowCountStrategy: "exact",
      zipContainerSupported: false,
    });
    assert.equal(findSingleFileFormatSpec("events.csv.zst")?.id, "csv");
    assert.equal(findSingleFileFormatSpec("metrics.tsv.gz")?.id, "tsv");
    assert.equal(findSingleFileFormatSpec("logs.jsonl")?.id, "json");
    assert.ok(SUPPORTED_DATA_EXTENSIONS.includes("vortex"));
    assert.ok(ATTACHABLE_DATA_EXTENSIONS.includes("vortex"));

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const dataViewerEditor = pkg.contributes.customEditors.find(
      (e) => e.viewType === "dripview.dataViewer"
    );
    assert.ok(
      dataViewerEditor?.selector?.some((s) => s.filenamePattern === "*.vortex"),
      "package.json customEditors should register *.vortex"
    );
    assert.ok(
      pkg.contributes.menus["explorer/context"]?.[0]?.when?.includes(
        "resourceExtname == .vortex"
      ),
      "package.json explorer/context should include .vortex"
    );
    assert.ok(
      pkg.dataViewerDeepLink?.formats?.includes("vortex"),
      "package.json dataViewerDeepLink.formats should include vortex"
    );

    const singleAdapter = createDuckDBSourceAdapter("/tmp/demo.parquet");
    assert.equal(singleAdapter.kind, "single-file");
    assert.equal(singleAdapter.isInMemoryDataSource, true);
    assert.equal(singleAdapter.holdsFileLock(), false);

    const vortexAdapter = createDuckDBSourceAdapter("/tmp/events.vortex");
    assert.equal(vortexAdapter.kind, "single-file");
    assert.equal(vortexAdapter.isInMemoryDataSource, true);
    assert.equal(vortexAdapter.holdsFileLock(), false);

    const xlsxAdapter = createDuckDBSourceAdapter("/tmp/book.xlsx");
    assert.equal(xlsxAdapter.kind, "xlsx");
    assert.equal(xlsxAdapter.isInMemoryDataSource, true);
    assert.equal(xlsxAdapter.holdsFileLock(), false);

    const zipAdapter = createDuckDBSourceAdapter("/tmp/run.mzpeak");
    assert.equal(zipAdapter.kind, "zip-container");
    assert.equal(zipAdapter.isInMemoryDataSource, true);
    assert.equal(zipAdapter.holdsFileLock(), false);
    assert.equal(
      zipAdapter.resolveDeepLinkTable?.(
        { archivePath: ["spectra_metadata.parquet"] },
        ["spectra_data", "spectra_metadata"]
      ),
      "spectra_metadata"
    );

    const tacoAdapter = createDuckDBSourceAdapter("/tmp/eo.tacozip");
    assert.equal(tacoAdapter.kind, "zip-container");
    assert.equal(
      tacoAdapter.resolveDeepLinkTable?.(
        { archivePath: ["METADATA/samples.parquet"] },
        ["METADATA/samples", "COLLECTION"]
      ),
      "METADATA/samples"
    );

    const plainZipAdapter = createDuckDBSourceAdapter("/tmp/bundle.zip");
    assert.equal(plainZipAdapter.kind, "zip-container");

    const sqliteAdapter = createDuckDBSourceAdapter("/tmp/store.sqlite");
    assert.equal(sqliteAdapter.kind, "sqlite");
    assert.equal(sqliteAdapter.isInMemoryDataSource, false);
    assert.equal(sqliteAdapter.holdsFileLock(), true);

    const duckAdapter = createDuckDBSourceAdapter("/tmp/analytics.duckdb");
    assert.equal(duckAdapter.kind, "duckdb");
    assert.equal(duckAdapter.isInMemoryDataSource, false);
    assert.equal(duckAdapter.holdsFileLock(), true);

    const remoteAdapter = createDuckDBSourceAdapter("prod", env.mockParams);
    assert.equal(remoteAdapter.kind, "remote");
    assert.equal(remoteAdapter.isInMemoryDataSource, false);
    assert.equal(remoteAdapter.holdsFileLock(), false);

    assert.equal(
      allocateAlias("primary", {
        isDataFileMode: false,
        isSqliteMode: false,
        isRemote: false,
        filePath: "/tmp/primary.duckdb",
        existingDbs: ["primary"],
        attachedAliases: [],
      }),
      "primary_2"
    );
    assert.equal(
      allocateAlias("data", {
        isDataFileMode: true,
        isSqliteMode: false,
        isRemote: false,
        filePath: "/tmp/tracks.csv",
        existingDbs: [],
        attachedAliases: ["extra"],
      }),
      "data_2"
    );
    assert.equal(
      allocateAlias("my-weird name!", {
        isDataFileMode: false,
        isSqliteMode: false,
        isRemote: false,
        filePath: "/tmp/db.duckdb",
        existingDbs: ["my_weird_name", "my_weird_name_2"],
        attachedAliases: [],
      }),
      "my_weird_name_3"
    );
    assert.equal(
      quoteTableRef("analytics.events", [
        { name: "analytics.events", schema: "analytics", tableName: "events" },
      ]),
      '"analytics"."events"'
    );
  });

  it("discovers synthetic XLSX sheet names, <dimension>, and XML <row> counts", () => {
    const synthXlsx = join(env.workDir, "synthetic-unit.xlsx");
    writeMinimalXlsx(synthXlsx);
    assert.deepEqual(env.exports.readXlsxSheetNames(synthXlsx), [
      "Users",
      "Orders",
    ]);
    assert.deepEqual(env.exports.readXlsxSheetMetadata(synthXlsx), [
      {
        name: "Users",
        estimatedRows: 1,
        columns: [
          { name: "id", type: "DOUBLE" },
          { name: "name", type: "VARCHAR" },
        ],
      },
      {
        name: "Orders",
        estimatedRows: 1,
        columns: [{ name: "order_id", type: "DOUBLE" }],
      },
    ]);

    const dimXlsx = join(env.workDir, "synthetic-dim-unit.xlsx");
    writeMinimalXlsx(dimXlsx, { withDimensions: true });
    assert.deepEqual(env.exports.readXlsxSheetMetadata(dimXlsx), [
      {
        name: "Users",
        estimatedRows: 1,
        columns: [
          { name: "id", type: "DOUBLE" },
          { name: "name", type: "VARCHAR" },
        ],
      },
      {
        name: "Orders",
        estimatedRows: 1,
        columns: [{ name: "order_id", type: "DOUBLE" }],
      },
    ]);

    // Shared strings (rich text + entities + rPh), styles.xml built-in/custom date/time formats,
    // booleans, mixed widening to VARCHAR, all-empty defaulting to VARCHAR, and empty sheet.
    const richXlsx = join(env.workDir, "rich-inferred-unit.xlsx");
    writeStoredZip(richXlsx, [
      [
        "[Content_Types].xml",
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
      ],
      [
        "xl/workbook.xml",
        '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rich" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>',
      ],
      [
        "xl/_rels/workbook.xml.rels",
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
      ],
      [
        "xl/sharedStrings.xml",
        '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          "<si><t>amount</t></si>" +
          "<si><r><t>Title &amp; </t></r><r><t>Sub</t></r><rPh><t>IGNORED</t></rPh></si>" +
          "<si><t>active</t></si>" +
          "<si><t>created_on</t></si>" +
          "<si><t>updated_at</t></si>" +
          "<si><t>duration</t></si>" +
          "<si><t>mixed</t></si>" +
          "<si><t>blank_col</t></si>" +
          "<si><t>Hello</t></si>" +
          "<si><t>text</t></si>" +
          "</sst>",
      ],
      [
        "xl/styles.xml",
        '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          '<numFmts count="2">' +
          '<numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
          '<numFmt numFmtId="165" formatCode="[h]:mm:ss"/>' +
          "</numFmts>" +
          '<cellXfs count="4">' +
          '<xf numFmtId="0"/>' +
          '<xf numFmtId="14"/>' +
          '<xf numFmtId="164"/>' +
          '<xf numFmtId="165"/>' +
          "</cellXfs>" +
          "</styleSheet>",
      ],
      [
        "xl/worksheets/sheet1.xml",
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="1">' +
          '<c r="A1" t="s"><v>0</v></c>' +
          '<c r="B1" t="s"><v>1</v></c>' +
          '<c r="C1" t="s"><v>2</v></c>' +
          '<c r="D1" t="s"><v>3</v></c>' +
          '<c r="E1" t="s"><v>4</v></c>' +
          '<c r="F1" t="s"><v>5</v></c>' +
          '<c r="G1" t="s"><v>6</v></c>' +
          '<c r="H1" t="s"><v>7</v></c>' +
          "</row>" +
          '<row r="2">' +
          '<c r="A2" s="0"><v>42.5</v></c>' +
          '<c r="B2" t="s"><v>8</v></c>' +
          '<c r="C2" t="b"><v>1</v></c>' +
          '<c r="D2" s="1"><v>45000</v></c>' +
          '<c r="E2" s="2"><v>45000.5</v></c>' +
          '<c r="F2" s="3"><v>1.25</v></c>' +
          '<c r="G2"><v>123</v></c>' +
          '<c r="H2"/>' +
          "</row>" +
          '<row r="3">' +
          '<c r="D3" s="2"><v>45001.25</v></c>' +
          '<c r="G3" t="s"><v>9</v></c>' +
          "</row>" +
          "</sheetData></worksheet>",
      ],
      [
        "xl/worksheets/sheet2.xml",
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>',
      ],
    ]);
    assert.deepEqual(env.exports.readXlsxSheetMetadata(richXlsx), [
      {
        name: "Rich",
        estimatedRows: 2,
        columns: [
          { name: "amount", type: "DOUBLE" },
          { name: "Title & Sub", type: "VARCHAR" },
          { name: "active", type: "BOOLEAN" },
          { name: "created_on", type: "TIMESTAMP" },
          { name: "updated_at", type: "TIMESTAMP" },
          { name: "duration", type: "TIME" },
          { name: "mixed", type: "VARCHAR" },
          { name: "blank_col", type: "VARCHAR" },
        ],
      },
      {
        name: "Empty",
        estimatedRows: 0,
        columns: [],
      },
    ]);

    const xmlBuf = Buffer.from(
      '<worksheet><sheetData><row r="1"></row><row r="2"/><row r="3"></row></sheetData><rowBreaks count="1"/><rowItems/></worksheet>',
      "utf8"
    );
    assert.equal(env.exports.countXmlWorksheetRows(xmlBuf), 2);

    const spaceXlsx = join(env.workDir, "synthetic-space-unit.xlsx");
    writeMinimalXlsx(spaceXlsx, {
      sheetNames: [" Leading", "Patients table "],
    });
    assert.deepEqual(env.exports.readXlsxSheetNames(spaceXlsx), [
      " Leading",
      "Patients table ",
    ]);
  });

  it("validates read-only SQL in aiSqlGuard", () => {
    const { validateReadOnlySql } = env.exports.ai;
    for (const good of [
      "SELECT 1",
      "  -- header\nWITH cte AS (SELECT * FROM data) SELECT t.update FROM cte AS t;",
      "FROM data LIMIT 10",
      "SUMMARIZE data",
      "DESCRIBE data",
      "SHOW TABLES",
      "EXPLAIN SELECT * FROM data",
      "EXPLAIN (FORMAT JSON) SELECT 'DROP TABLE x' AS s, \"delete\" FROM data",
    ]) {
      assert.equal(
        validateReadOnlySql(good).ok,
        true,
        `Expected valid read-only SQL: ${good}`
      );
    }
    for (const bad of [
      "",
      "   -- comment only",
      "COPY (SELECT * FROM data) TO '/tmp/out.csv'",
      "ATTACH '/tmp/other.db' AS other",
      "DROP TABLE data",
      "DELETE FROM data",
      "INSERT INTO data VALUES (1)",
      "UPDATE data SET x = 1",
      "INSTALL httpfs",
      "LOAD sqlite",
      "SET memory_limit = '1GB'",
      "EXPLAIN ANALYZE DROP TABLE data",
      "SELECT 1; DROP TABLE data",
      "WITH d AS (DELETE FROM data RETURNING *) SELECT * FROM d",
      "SELECT * FROM postgres_query('pg_db', 'DELETE FROM users')",
      "SELECT * FROM mysql_query('mysql_db', 'DROP TABLE users')",
      "SELECT * FROM sqlite_query('sqlite_db', 'SELECT 1')",
      "SELECT * FROM duckdb_secrets()",
      "SELECT getenv('HOME')",
    ]) {
      assert.equal(
        validateReadOnlySql(bad).ok,
        false,
        `Expected rejected SQL: ${bad}`
      );
    }
  });

  it("coalesces and persists AI privacy notice acknowledgment", async () => {
    const { ensureAiNoticeAcknowledged, AI_PRIVACY_NOTICE_KEY } = env.exports.ai;
    const mockContext = createMockContext(env.mockVscode);

    env.mockState.noticeDecision = undefined;
    env.mockState.noticePromptCount = 0;
    assert.equal(await ensureAiNoticeAcknowledged(mockContext), false);
    assert.equal(mockContext.globalMap.get(AI_PRIVACY_NOTICE_KEY), undefined);
    assert.equal(env.mockState.noticePromptCount, 1);

    let releaseGate;
    env.mockState.noticeGate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    env.mockState.noticeDecision = "Continue";
    env.mockState.noticePromptCount = 0;
    const pFirst = ensureAiNoticeAcknowledged(mockContext);
    const pSecond = ensureAiNoticeAcknowledged(mockContext);
    releaseGate();
    env.mockState.noticeGate = null;
    assert.deepEqual(await Promise.all([pFirst, pSecond]), [true, true]);
    assert.equal(env.mockState.noticePromptCount, 1);
    assert.equal(mockContext.globalMap.get(AI_PRIVACY_NOTICE_KEY), true);
    assert.equal(await ensureAiNoticeAcknowledged(mockContext), true);
    assert.equal(env.mockState.noticePromptCount, 1);
  });

  it("handles shared SQL, sorting, TSV/selection stats, page size, chart numbers, and table diff", () => {
    const {
      normalizeSqlForCopy,
      isNumericColumnType,
      sortRowsByColumn,
      formatRangeAsTsv,
      computeSelectionStats,
      normalizePageSize,
      parseChartNumber,
      computeTableDiff,
    } = env.exports;

    assert.equal(normalizeSqlForCopy("  SELECT 1;; \n "), "SELECT 1");
    assert.equal(
      normalizeSqlForCopy("SELECT 1 -- comment\n;"),
      "SELECT 1 -- comment"
    );
    assert.equal(
      normalizeSqlForCopy("SELECT 1; -- trailing ; comment"),
      "SELECT 1 -- trailing ; comment"
    );
    assert.equal(normalizeSqlForCopy("   ;  "), "");
    assert.equal(normalizeSqlForCopy(";;"), "");
    assert.equal(normalizeSqlForCopy("-- only comment\n;"), "");

    assert.equal(isNumericColumnType("INTEGER"), true);
    assert.equal(isNumericColumnType("DECIMAL(10,2)"), true);
    assert.equal(isNumericColumnType("INTERVAL"), false);
    assert.equal(isNumericColumnType("POINT"), false);

    const numRows = [[10], [null], [2], [undefined], [-5]];
    assert.deepEqual(
      sortRowsByColumn(numRows, 0, "INTEGER", "ASC"),
      [[-5], [2], [10], [null], [undefined]]
    );
    assert.deepEqual(
      sortRowsByColumn(numRows, 0, "INTEGER", "DESC"),
      [[10], [2], [-5], [null], [undefined]]
    );
    const strRows = [["b"], [null], ["a"], ["c"]];
    assert.deepEqual(
      sortRowsByColumn(strRows, 0, "VARCHAR", "ASC"),
      [["a"], ["b"], ["c"], [null]]
    );
    assert.deepEqual(
      sortRowsByColumn(strRows, 0, "VARCHAR", "DESC"),
      [["c"], ["b"], ["a"], [null]]
    );
    const boolRows = [[true], [null], [false]];
    assert.deepEqual(
      sortRowsByColumn(boolRows, 0, "BOOLEAN", "ASC"),
      [[false], [true], [null]]
    );
    assert.deepEqual(
      sortRowsByColumn(boolRows, 0, "BOOLEAN", "DESC"),
      [[true], [false], [null]]
    );

    const cols = [
      { name: "id", type: "INTEGER" },
      { name: "note", type: "VARCHAR" },
      { name: "amt", type: "DOUBLE" },
    ];
    const sampleRows = [
      [1, "plain", 10.5],
      [2, 'has\ttab\nand\n"quote"', null],
      [3, null, 20],
    ];
    assert.equal(
      formatRangeAsTsv(sampleRows, cols, {
        minRow: 0,
        maxRow: 0,
        minCol: 1,
        maxCol: 1,
      }),
      "plain"
    );
    assert.equal(
      formatRangeAsTsv(sampleRows, cols, {
        minRow: 2,
        maxRow: 2,
        minCol: 1,
        maxCol: 1,
      }),
      ""
    );
    assert.equal(
      formatRangeAsTsv(sampleRows, cols, {
        minRow: 0,
        maxRow: 2,
        minCol: 0,
        maxCol: 2,
      }),
      '1\tplain\t10.5\n2\t"has\ttab\nand\n""quote"""\t\n3\t\t20'
    );
    assert.equal(
      formatRangeAsTsv(
        sampleRows,
        cols,
        { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 },
        { includeHeaders: true }
      ),
      'id\tnote\n1\tplain\n2\t"has\ttab\nand\n""quote"""'
    );

    const mixedStats = computeSelectionStats(sampleRows, cols, {
      minRow: 0,
      maxRow: 2,
      minCol: 0,
      maxCol: 2,
    });
    assert.equal(mixedStats.cellCount, 9);
    assert.equal(mixedStats.nonNullCount, 7);
    assert.equal(mixedStats.numericCount, 5);
    assert.equal(mixedStats.sum, 1 + 10.5 + 2 + 3 + 20);
    assert.equal(mixedStats.min, 1);
    assert.equal(mixedStats.max, 20);

    const textStats = computeSelectionStats(sampleRows, cols, {
      minRow: 0,
      maxRow: 2,
      minCol: 1,
      maxCol: 1,
    });
    assert.equal(textStats.cellCount, 3);
    assert.equal(textStats.nonNullCount, 2);
    assert.equal(textStats.numericCount, 0);

    assert.equal(normalizePageSize(undefined), 500);
    assert.equal(normalizePageSize(100), 100);
    assert.equal(normalizePageSize(500), 500);
    assert.equal(normalizePageSize(5000), 5000);
    assert.equal(normalizePageSize(5), 10);
    assert.equal(normalizePageSize(99999), 5000);

    assert.equal(parseChartNumber(null), null);
    assert.equal(parseChartNumber(undefined), null);
    assert.equal(parseChartNumber(""), null);
    assert.equal(parseChartNumber("   "), null);
    assert.equal(parseChartNumber("abc"), null);
    assert.equal(parseChartNumber(NaN), null);
    assert.equal(parseChartNumber(Infinity), null);
    assert.equal(parseChartNumber(0), 0);
    assert.equal(parseChartNumber("0"), 0);
    assert.equal(parseChartNumber("-12.5"), -12.5);
    assert.equal(parseChartNumber(42n), 42);

    const diffCols = [
      { name: "id", type: "INTEGER" },
      { name: "note", type: "VARCHAR" },
    ];
    const unitDiff = computeTableDiff(
      diffCols,
      [
        [1, null],
        [2, ""],
        [3, null],
        [4, "alpha"],
      ],
      diffCols,
      [
        [1, ""],
        [2, null],
        [3, null],
        [4, "NULL"],
        [5, "extra"],
      ]
    );
    assert.deepEqual(unitDiff.summary, {
      added: 1,
      removed: 0,
      changed: 3,
      unchanged: 1,
    });
    assert.deepEqual(unitDiff.rows[0].changedCells, [
      { col: 1, oldVal: null, newVal: "" },
    ]);
    assert.deepEqual(unitDiff.rows[1].changedCells, [
      { col: 1, oldVal: "", newVal: null },
    ]);
    assert.equal(unitDiff.rows[2].status, "unchanged");
    assert.deepEqual(unitDiff.rows[3].changedCells, [
      { col: 1, oldVal: "alpha", newVal: "NULL" },
    ]);
    assert.equal(unitDiff.rows[4].status, "added");
  });

  it("renders cell inspect HTML with JSON pretty-print and fieldPath/search highlights", () => {
    const { parseFieldPath, extractHighlightSearch, renderCellInspectHtml } =
      env.exports;

    assert.deepEqual(parseFieldPath(""), []);
    assert.deepEqual(parseFieldPath("city"), [{ kind: "key", name: "city" }]);
    assert.deepEqual(parseFieldPath("address.city"), [
      { kind: "key", name: "address" },
      { kind: "key", name: "city" },
    ]);
    assert.deepEqual(parseFieldPath("[]"), [{ kind: "array" }]);
    assert.deepEqual(parseFieldPath("[].name"), [
      { kind: "array" },
      { kind: "key", name: "name" },
    ]);
    assert.deepEqual(parseFieldPath("[][].city"), [
      { kind: "array" },
      { kind: "array" },
      { kind: "key", name: "city" },
    ]);
    assert.deepEqual(parseFieldPath("[].value.city"), [
      { kind: "array" },
      { kind: "key", name: "value" },
      { kind: "key", name: "city" },
    ]);
    assert.deepEqual(parseFieldPath("[weird].sub"), [
      { kind: "key", name: "[weird]" },
      { kind: "key", name: "sub" },
    ]);

    assert.deepEqual(
      extractHighlightSearch({
        query: { pattern: "Ber.*", isRegex: true, caseSensitive: true },
        searchTerm: "fallback",
        where: { column: "c", value: "w", matchCase: false },
      }),
      { pattern: "Ber.*", isRegex: true, caseSensitive: true }
    );
    assert.deepEqual(
      extractHighlightSearch({
        searchTerm: "Berlin",
        where: { column: "c", value: "w", matchCase: true },
      }),
      { pattern: "Berlin", isRegex: false, caseSensitive: false }
    );
    assert.deepEqual(
      extractHighlightSearch({
        where: { column: "c", value: "user_1000", matchCase: true },
      }),
      { pattern: "user_1000", isRegex: false, caseSensitive: true }
    );
    assert.equal(extractHighlightSearch({}), undefined);

    const stripTags = (html) =>
      html
        .replace(/<[^>]+>/g, "")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");

    const nestedPayload = {
      city: "Paris <not-target>",
      address: {
        city: "New Berlin & Co <script>",
        zip: "10115",
      },
      tags: ["alpha", "Berlin"],
    };
    const nestedRes = renderCellInspectHtml(JSON.stringify(nestedPayload), {
      fieldPath: "address.city",
      search: { pattern: "Berlin", isRegex: false, caseSensitive: true },
    });
    assert.equal(nestedRes.isJson, true);
    assert.equal(nestedRes.fieldMatchCount, 1);
    assert.equal(nestedRes.searchMatchCount, 1);
    assert.equal(
      stripTags(nestedRes.html),
      JSON.stringify(nestedPayload, null, 2)
    );
    assert.ok(nestedRes.html.includes('class="inspect-field-hit"'));
    assert.ok(
      nestedRes.html.includes(
        '<mark class="inspect-search-hit" data-primary-hit="true">Berlin</mark>'
      )
    );
    assert.equal(nestedRes.html.includes("<script>"), false);

    const mapPayload = [
      { key: 1, value: { city: "Munich" } },
      { key: 2, value: { city: "Berlin" } },
    ];
    const mapRes = renderCellInspectHtml(JSON.stringify(mapPayload), {
      fieldPath: "[].value.city",
      search: { pattern: "Berlin" },
    });
    assert.equal(mapRes.fieldMatchCount, 2);
    assert.equal(mapRes.searchMatchCount, 1);
    assert.ok(
      mapRes.html.includes(
        '<mark class="inspect-search-hit" data-primary-hit="true">Berlin</mark>'
      )
    );

    const invalidReRes = renderCellInspectHtml("foo [unclosed bar", {
      search: { pattern: "[unclosed", isRegex: true, caseSensitive: false },
    });
    assert.equal(invalidReRes.isJson, false);
    assert.equal(invalidReRes.searchMatchCount, 1);
    assert.ok(invalidReRes.html.includes("[unclosed</mark>"));
  });

  it("derives host result SQL in resultState and manages ViewSource in webview state", () => {
    const {
      deriveActiveResultSql,
      buildWrappedSortedSql,
      isWrappableSelectSql,
    } = env.exports.resultState;
    const {
      createInitialState,
      applyQueryResultToState,
      buildQueryFromClause,
      getColWidthKey,
      getChartDataKey,
      canExportSource,
      isTruncatedSource,
      getSortState,
    } = env.exports.webviewState;

    const sampleSchema = [
      {
        name: "analytics.events",
        schema: "analytics",
        tableName: "events",
        rowCount: 10,
        columns: [],
      },
    ];
    assert.deepEqual(
      deriveActiveResultSql(
        { kind: "table", table: "analytics.events" },
        sampleSchema,
        "duckdb"
      ),
      {
        activeSql: 'SELECT * FROM "analytics"."events"',
        exportSql: 'SELECT * FROM "analytics"."events"',
        canExport: true,
        canWrapSortInSql: false,
      }
    );
    assert.deepEqual(
      deriveActiveResultSql(
        {
          kind: "table",
          table: "analytics.events",
          sortColumn: "id",
          sortDir: "DESC",
        },
        sampleSchema,
        "duckdb"
      ),
      {
        activeSql: 'SELECT * FROM "analytics"."events"',
        exportSql: 'SELECT * FROM "analytics"."events" ORDER BY "id" DESC',
        canExport: true,
        canWrapSortInSql: false,
      }
    );
    assert.deepEqual(
      deriveActiveResultSql(
        {
          kind: "table",
          table: "analytics.events",
          sortColumn: "id",
          sortDir: "ASC",
        },
        sampleSchema,
        "native",
        "postgres"
      ),
      {
        activeSql: 'SELECT * FROM "analytics"."events"',
        exportSql: undefined,
        canExport: false,
        canWrapSortInSql: false,
      }
    );
    assert.deepEqual(
      deriveActiveResultSql(
        {
          kind: "table",
          table: "analytics.events",
          sortColumn: "id",
          sortDir: "ASC",
        },
        sampleSchema,
        "native",
        "mysql"
      ),
      {
        activeSql: "SELECT * FROM `analytics`.`events`",
        exportSql: undefined,
        canExport: false,
        canWrapSortInSql: false,
      }
    );

    const semiCommentSql = "SELECT a, b FROM t; -- trailing ; note";
    assert.equal(isWrappableSelectSql(semiCommentSql), true);
    assert.equal(isWrappableSelectSql("SUMMARIZE t"), false);
    assert.equal(isWrappableSelectSql("DESCRIBE t"), false);
    assert.equal(isWrappableSelectSql("EXPLAIN SELECT 1"), false);

    const unsortedQuery = deriveActiveResultSql(
      { kind: "query", baseSql: semiCommentSql },
      sampleSchema,
      "duckdb"
    );
    assert.equal(unsortedQuery.activeSql, semiCommentSql);
    assert.equal(unsortedQuery.exportSql, semiCommentSql);
    assert.equal(unsortedQuery.canExport, true);
    assert.equal(unsortedQuery.canWrapSortInSql, true);

    const sortedQuery = deriveActiveResultSql(
      {
        kind: "query",
        baseSql: semiCommentSql,
        sortColumn: "a",
        sortDir: "DESC",
        sqlAlreadySorted: false,
      },
      sampleSchema,
      "duckdb"
    );
    assert.equal(sortedQuery.activeSql, semiCommentSql);
    assert.equal(
      sortedQuery.exportSql,
      'SELECT * FROM (\nSELECT a, b FROM t -- trailing ; note\n) AS _q\nORDER BY "a" DESC'
    );
    assert.equal(sortedQuery.canExport, true);
    assert.equal(sortedQuery.canWrapSortInSql, true);

    const alreadySortedQuery = deriveActiveResultSql(
      {
        kind: "query",
        baseSql: sortedQuery.exportSql,
        sortColumn: "a",
        sortDir: "DESC",
        sqlAlreadySorted: true,
      },
      sampleSchema,
      "duckdb"
    );
    assert.equal(alreadySortedQuery.exportSql, sortedQuery.exportSql);

    const summarizeDerived = deriveActiveResultSql(
      {
        kind: "query",
        baseSql: "SUMMARIZE t",
        sortColumn: "column_name",
        sortDir: "ASC",
      },
      sampleSchema,
      "duckdb"
    );
    assert.equal(summarizeDerived.canWrapSortInSql, false);
    assert.equal(summarizeDerived.exportSql, "SUMMARIZE t");
    assert.equal(summarizeDerived.canExport, true);

    assert.deepEqual(
      deriveActiveResultSql({ kind: "query" }, sampleSchema, "duckdb"),
      {
        activeSql: undefined,
        exportSql: undefined,
        canExport: false,
        canWrapSortInSql: false,
      }
    );
    assert.equal(buildWrappedSortedSql("   ;  ", "a", "ASC"), undefined);
    assert.equal(buildWrappedSortedSql("   ", "a", "ASC"), undefined);

    const wvState = createInitialState();
    assert.equal(wvState.source.kind, "empty");
    assert.equal(canExportSource(wvState.source), false);
    assert.equal(isTruncatedSource(wvState.source), false);
    assert.equal(buildQueryFromClause(wvState.source, sampleSchema), null);

    wvState.selection.anchor = { row: 0, col: 0 };
    wvState.selection.focus = { row: 1, col: 1 };
    wvState.diff.pageState = {
      totalRows: 5,
      page: 0,
      pageSize: 100,
      onlyChanges: false,
    };

    applyQueryResultToState(wvState, {
      type: "queryResult",
      resultId: 10,
      columns: [{ name: "id", type: "INTEGER" }],
      rows: [[1], [2]],
      totalRows: 2,
      timeMs: 3,
      table: "analytics.events",
      sortColumn: "id",
      sortDir: "DESC",
      activeSql: 'SELECT * FROM "analytics"."events"',
      exportSql: 'SELECT * FROM "analytics"."events" ORDER BY "id" DESC',
      canExport: true,
    });
    assert.equal(wvState.source.kind, "table");
    assert.equal(wvState.selection.anchor, null);
    assert.equal(wvState.diff.pageState, null);
    assert.deepEqual(getSortState(wvState.source), {
      sortColumn: "id",
      sortDir: "DESC",
    });
    assert.equal(canExportSource(wvState.source), true);
    assert.equal(getColWidthKey(wvState.source, "id"), "analytics.events::id");
    assert.equal(getChartDataKey(wvState.source), "10|analytics.events|id|DESC");
    assert.equal(
      buildQueryFromClause(wvState.source, sampleSchema),
      '"analytics"."events"'
    );

    applyQueryResultToState(wvState, {
      type: "queryResult",
      resultId: 11,
      columns: [{ name: "x", type: "INTEGER" }],
      rows: [[2], [1]],
      totalRows: 2,
      timeMs: 4,
      truncated: true,
      sortColumn: "x",
      sortDir: "DESC",
      activeSql: "SELECT x FROM range(1, 3) t(x);",
      exportSql:
        'SELECT * FROM (\nSELECT x FROM range(1, 3) t(x)\n) AS _q\nORDER BY "x" DESC',
      canExport: true,
    });
    assert.equal(wvState.source.kind, "query");
    assert.equal(isTruncatedSource(wvState.source), true);
    assert.equal(getColWidthKey(wvState.source, "x"), "__query__::x");
    assert.equal(getChartDataKey(wvState.source), "11||x|DESC");
    assert.equal(
      buildQueryFromClause(wvState.source, sampleSchema),
      "(\nSELECT x FROM range(1, 3) t(x)\n) AS _q"
    );

    applyQueryResultToState(wvState, {
      type: "queryResult",
      resultId: 12,
      columns: [{ name: "column_name", type: "VARCHAR" }],
      rows: [["id"]],
      totalRows: 1,
      timeMs: 2,
      activeSql: "SUMMARIZE analytics.events",
      exportSql: "SUMMARIZE analytics.events",
      canExport: true,
    });
    assert.deepEqual(getSortState(wvState.source), {
      sortColumn: null,
      sortDir: "ASC",
    });
    assert.equal(buildQueryFromClause(wvState.source, sampleSchema), null);

    applyQueryResultToState(wvState, {
      type: "queryResult",
      resultId: 13,
      columns: [{ name: "id", type: "INTEGER" }],
      rows: [[1]],
      totalRows: 1,
      timeMs: 1,
      table: "analytics.events",
      activeSql: 'SELECT * FROM "analytics"."events"',
      exportSql: 'SELECT * FROM "analytics"."events"',
      canExport: true,
    });
    assert.equal(wvState.source.kind, "table");
    assert.deepEqual(getSortState(wvState.source), {
      sortColumn: null,
      sortDir: "ASC",
    });
  });

  it("formats CSV/JSON pages, column lines, and clamped copy ranges in sessionExport", () => {
    const {
      formatPageAsCsv,
      formatPageAsJson,
      formatRangeAsCsv,
      formatRangeAsJson,
      formatColumnLines,
      clampCopyRange,
    } = env.exports.sessionExport;

    const cols = [
      { name: "id", type: "INTEGER" },
      { name: "note", type: "VARCHAR" },
    ];
    const rows = [
      [1, 'a, "b"'],
      [2, null],
      [1, 'a, "b"'],
    ];

    assert.equal(
      formatPageAsCsv(cols, rows),
      'id,note\n1,"a, ""b"""\n2,\n1,"a, ""b"""'
    );
    assert.deepEqual(JSON.parse(formatPageAsJson(cols, rows)), [
      { id: 1, note: 'a, "b"' },
      { id: 2, note: null },
      { id: 1, note: 'a, "b"' },
    ]);
    assert.equal(
      formatRangeAsCsv(
        rows,
        cols,
        { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 },
        { includeHeaders: true }
      ),
      'id,note\n1,"a, ""b"""\n2,'
    );
    assert.equal(
      formatRangeAsCsv(
        rows,
        cols,
        { minRow: 0, maxRow: 0, minCol: 1, maxCol: 1 },
        { includeHeaders: false }
      ),
      '"a, ""b"""'
    );
    assert.deepEqual(
      JSON.parse(
        formatRangeAsJson(rows, cols, {
          minRow: 0,
          maxRow: 0,
          minCol: 0,
          maxCol: 1,
        })
      ),
      { id: 1, note: 'a, "b"' }
    );
    assert.deepEqual(
      JSON.parse(
        formatRangeAsJson(rows, cols, {
          minRow: 0,
          maxRow: 1,
          minCol: 0,
          maxCol: 1,
        })
      ),
      [
        { id: 1, note: 'a, "b"' },
        { id: 2, note: null },
      ]
    );
    assert.deepEqual(formatColumnLines(rows, 1, false), [
      'a, "b"',
      "",
      'a, "b"',
    ]);
    assert.deepEqual(formatColumnLines(rows, 1, true), ['a, "b"']);
    assert.deepEqual(
      clampCopyRange({ minRow: 5, maxRow: -2, minCol: 3, maxCol: 0 }, 3, 2),
      { minRow: 0, maxRow: 2, minCol: 0, maxCol: 1 }
    );
  });

  it("keeps required runtime assets packaged and excludes repo-only assets", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const expectedAssets = [
      "src/webview/style.css",
      "skills/dripview/SKILL.md",
      "images/icon.png",
      "images/screenshot-viewer.png",
      "images/walkthrough-poster.png",
    ];
    for (const relPath of expectedAssets) {
      assert.equal(
        existsSync(join(repoRoot, relPath)),
        true,
        `Expected asset ${relPath} to exist on disk`
      );
    }

    const rules = new Set(
      readFileSync(join(repoRoot, ".vscodeignore"), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
    );

    for (const forbidden of ["media/**", "media/*", "media/", "media", "images/icon.png"]) {
      assert.equal(
        rules.has(forbidden),
        false,
        `.vscodeignore must not exclude runtime assets via "${forbidden}"`
      );
    }
    assert.equal(
      rules.has("!src/webview/style.css"),
      true,
      ".vscodeignore should preserve !src/webview/style.css"
    );
    assert.equal(
      rules.has("assets/**"),
      true,
      ".vscodeignore should exclude assets/** from VSIX builds"
    );
    assert.equal(
      rules.has("**/*.mp4"),
      true,
      ".vscodeignore should exclude **/*.mp4 from VSIX builds"
    );

    const pkg = JSON.parse(
      readFileSync(join(repoRoot, "package.json"), "utf8")
    );
    assert.equal(pkg.capabilities?.agentsWindow?.supported, true);
    assert.equal(pkg.contributes?.chatParticipants, undefined);
    assert.equal(
      Array.isArray(pkg.contributes?.chatSkills) &&
        pkg.contributes.chatSkills.some(
          (s) => s.path === "./skills/dripview/SKILL.md"
        ),
      true
    );
  });

  it("computes compact column widths via fallback and custom text measurer", () => {
    const { computeColWidth } = env.exports.webviewState;
    const shortW = computeColWidth(
      { name: "id", type: "BIGINT" },
      0,
      [[1], [42]],
      380
    );
    assert.equal(shortW, 63);

    const medW = computeColWidth(
      { name: "Peptide Sequence", type: "VARCHAR" },
      0,
      [["SATFPRAMEAL"]],
      380
    );
    assert.ok(medW < 160, `Expected compact fallback width, got ${medW}`);

    const measurer = (text, role) =>
      text.length * (role === "header" ? 6.5 : role === "type" ? 5 : 6);
    const measuredW = computeColWidth(
      { name: "Peptide Sequence", type: "VARCHAR" },
      0,
      [["GPGLTLFPDPRGPRAME"]],
      380,
      measurer
    );
    assert.equal(measuredW, 150);

    const headerBoundName = "GenreId";
    const headerBoundW = computeColWidth(
      { name: headerBoundName, type: "integer" },
      0,
      [[1], [2]],
      380,
      measurer
    );
    assert.ok(
      headerBoundW >= measurer(headerBoundName, "header") + 46,
      `Expected header width ${headerBoundW} to reserve space for padding + sort arrow + inspect icon`
    );
  });

  it("classifies column type families, data bar scales, and deterministic category pills", () => {
    const { getColumnTypeFamily } = env.exports;
    assert.equal(getColumnTypeFamily("BIGINT"), "number");
    assert.equal(getColumnTypeFamily("DECIMAL(10,2)"), "number");
    assert.equal(getColumnTypeFamily("BOOLEAN"), "bool");
    assert.equal(getColumnTypeFamily("TIMESTAMP WITH TIME ZONE"), "date");
    assert.equal(getColumnTypeFamily("DATE"), "date");
    assert.equal(getColumnTypeFamily("INTEGER[]"), "complex");
    assert.equal(getColumnTypeFamily("STRUCT(id INT)"), "complex");
    assert.equal(getColumnTypeFamily("MAP(VARCHAR, DOUBLE)"), "complex");
    assert.equal(getColumnTypeFamily("JSON"), "complex");
    assert.equal(getColumnTypeFamily("VARCHAR"), "text");

    const {
      CATEGORY_PILL_COUNT,
      computeCellBarGeometry,
      computeColumnBarScale,
      getCategoryColorIndex,
      getCellClass,
    } = env.exports.webviewState;

    assert.equal(getCellClass(null, { name: "x", type: "BIGINT" }), "cell-null");
    assert.equal(getCellClass(10, { name: "x", type: "BIGINT" }), "cell-number");
    assert.equal(
      getCellClass(true, { name: "ok", type: "BOOLEAN" }),
      "cell-bool cell-bool-true"
    );
    assert.equal(
      getCellClass(false, { name: "ok", type: "BOOLEAN" }),
      "cell-bool cell-bool-false"
    );
    assert.equal(
      getCellClass("2026-12-02", { name: "dt", type: "DATE" }),
      "cell-date"
    );
    assert.equal(
      getCellClass("[1,2]", { name: "arr", type: "INTEGER[]" }),
      "cell-complex"
    );
    assert.equal(
      getCellClass("hello", { name: "s", type: "VARCHAR" }),
      ""
    );

    const posScale = computeColumnBarScale([[0], [50], [100]], 0);
    assert.deepEqual(posScale, {
      min: 0,
      max: 100,
      diverging: false,
      zeroPct: 0,
    });
    assert.deepEqual(computeCellBarGeometry(50, posScale), {
      leftPct: 0,
      widthPct: 50,
      negative: false,
    });

    const negScale = computeColumnBarScale([[-100], [-25]], 0);
    assert.deepEqual(negScale, {
      min: -100,
      max: -25,
      diverging: false,
      zeroPct: 100,
    });
    assert.deepEqual(computeCellBarGeometry(-25, negScale), {
      leftPct: 75,
      widthPct: 25,
      negative: true,
    });

    const divScale = computeColumnBarScale([[-50], [0], [150]], 0);
    assert.deepEqual(divScale, {
      min: -50,
      max: 150,
      diverging: true,
      zeroPct: 25,
    });
    assert.deepEqual(computeCellBarGeometry(-50, divScale), {
      leftPct: 0,
      widthPct: 25,
      negative: true,
    });
    assert.deepEqual(computeCellBarGeometry(150, divScale), {
      leftPct: 25,
      widthPct: 75,
      negative: false,
    });
    assert.equal(computeColumnBarScale([[null], [""]], 0), null);

    const p1 = getCategoryColorIndex("PRAME");
    const p2 = getCategoryColorIndex("PRAME");
    assert.equal(p1, p2);
    assert.ok(p1 >= 0 && p1 < CATEGORY_PILL_COUNT);

    const { normalizeMaxAutoColWidth } = env.exports;
    assert.equal(normalizeMaxAutoColWidth(undefined), 380);
    assert.equal(normalizeMaxAutoColWidth(Number.NaN), 380);
    assert.equal(normalizeMaxAutoColWidth(40), 120);
    assert.equal(normalizeMaxAutoColWidth(2500), 1200);
    assert.equal(normalizeMaxAutoColWidth(412.9), 412);

    const { computeVirtualWindow, computeRowCenterScrollTop } =
      env.exports.webviewState;
    assert.deepEqual(computeVirtualWindow(120, 0, 540), {
      start: 0,
      end: 120,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      virtualized: false,
    });

    const midWin = computeVirtualWindow(5000, 2700, 540, 27, 15, 150);
    assert.deepEqual(midWin, {
      start: 85,
      end: 135,
      topSpacerPx: 85 * 27,
      bottomSpacerPx: (5000 - 135) * 27,
      virtualized: true,
    });

    const endWin = computeVirtualWindow(5000, 5000 * 27, 540, 27, 15, 150);
    assert.equal(endWin.end, 5000);
    assert.equal(endWin.bottomSpacerPx, 0);
    assert.equal(endWin.virtualized, true);

    assert.equal(computeRowCenterScrollTop(0, 347, 540, 44, 27), 0);
    const albumsRow200Top = computeRowCenterScrollTop(200, 347, 540, 44, 27);
    assert.ok(albumsRow200Top > 0);
    const albumsMidWin = computeVirtualWindow(347, albumsRow200Top, 540, 27, 15, 150);
    assert.equal(albumsMidWin.virtualized, true);
    assert.ok(
      200 >= albumsMidWin.start && 200 < albumsMidWin.end,
      `Expected row 200 inside virtual window [${albumsMidWin.start}, ${albumsMidWin.end})`
    );
    const albumsLastTop = computeRowCenterScrollTop(346, 347, 540, 44, 27);
    const albumsLastWin = computeVirtualWindow(347, albumsLastTop, 540, 27, 15, 150);
    assert.ok(
      346 >= albumsLastWin.start && 346 < albumsLastWin.end,
      `Expected last row 346 inside virtual window [${albumsLastWin.start}, ${albumsLastWin.end})`
    );
    assert.equal(
      albumsLastTop,
      44 + 347 * 27 - 540,
      "Expected scrollTop at last row to clamp cleanly to maxScroll"
    );
  });

  it("centers columns horizontally and toggles responsive sidebar state", () => {
    const {
      NARROW_SIDEBAR_BREAKPOINT,
      computeColumnCenterScrollLeft,
      computeResponsiveSidebarState,
    } = env.exports.webviewState;

    assert.equal(
      computeColumnCenterScrollLeft(500, 120, 800, 44),
      500 - 44 - Math.floor((800 - 44 - 120) / 2)
    );
    assert.equal(computeColumnCenterScrollLeft(48, 90, 800, 44), 0);
    assert.equal(computeColumnCenterScrollLeft(420, 900, 600, 44), 420 - 44 - 8);

    const initial = {
      collapsed: false,
      autoCollapsed: false,
      expandedWhileNarrow: false,
    };
    assert.deepEqual(
      computeResponsiveSidebarState(initial, 0),
      initial,
      "Should ignore non-positive viewport widths"
    );

    const autoCollapsed = computeResponsiveSidebarState(
      initial,
      NARROW_SIDEBAR_BREAKPOINT - 10
    );
    assert.deepEqual(autoCollapsed, {
      collapsed: true,
      autoCollapsed: true,
      expandedWhileNarrow: false,
    });

    const autoExpanded = computeResponsiveSidebarState(
      autoCollapsed,
      NARROW_SIDEBAR_BREAKPOINT + 120
    );
    assert.deepEqual(autoExpanded, initial);

    const manuallyCollapsed = {
      collapsed: true,
      autoCollapsed: false,
      expandedWhileNarrow: false,
    };
    assert.deepEqual(
      computeResponsiveSidebarState(manuallyCollapsed, NARROW_SIDEBAR_BREAKPOINT + 120),
      manuallyCollapsed,
      "Should preserve manual collapse when widening"
    );

    const manuallyExpandedNarrow = {
      collapsed: false,
      autoCollapsed: false,
      expandedWhileNarrow: true,
    };
    assert.deepEqual(
      computeResponsiveSidebarState(
        manuallyExpandedNarrow,
        NARROW_SIDEBAR_BREAKPOINT - 40
      ),
      manuallyExpandedNarrow,
      "Should keep sidebar open while narrow after manual expand"
    );
    const resetAfterWiden = computeResponsiveSidebarState(
      manuallyExpandedNarrow,
      NARROW_SIDEBAR_BREAKPOINT + 50
    );
    assert.deepEqual(resetAfterWiden, initial);
    assert.deepEqual(
      computeResponsiveSidebarState(resetAfterWiden, NARROW_SIDEBAR_BREAKPOINT - 40),
      autoCollapsed
    );
  });

  it("builds dialect-aware filter SQL, smartly upserts filters, and matches rows in memory", () => {
    const {
      buildFilterPredicateSql,
      buildWhereClauseSql,
      upsertColumnFilter,
      removeColumnFilter,
      removeColumnFiltersForColumn,
      formatFilterChipLabel,
      filterRowsByColumnFilters,
    } = env.exports;

    // DuckDB / Postgres / MySQL SQL predicates
    assert.equal(
      buildFilterPredicateSql({
        id: "1",
        column: 'user"name',
        op: "eq",
        value: "O'Brien",
        columnType: "VARCHAR",
      }),
      '"user""name" = \'O\'\'Brien\''
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "2",
          column: "score",
          op: "gte",
          value: "42.5",
          columnType: "DOUBLE",
        },
        { dialect: "postgres" }
      ),
      '"score" >= 42.5'
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "3",
          column: "active",
          op: "eq",
          value: "true",
          columnType: "BOOLEAN",
        },
        { dialect: "duckdb" }
      ),
      '"active" = TRUE'
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "4",
          column: "note",
          op: "contains",
          value: "50%_\\x",
          columnType: "VARCHAR",
        },
        { dialect: "duckdb" }
      ),
      `CAST("note" AS VARCHAR) ILIKE '%50\\%\\_\\\\x%' ESCAPE '\\'`
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "5",
          column: "note`col",
          op: "contains",
          value: "abc",
          columnType: "TEXT",
        },
        { dialect: "mysql" }
      ),
      "LOWER(CAST(`note``col` AS CHAR)) LIKE LOWER('%abc%') ESCAPE '\\\\'"
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "6",
          column: "payload",
          op: "eq",
          value: "x\\' OR 1=1 -- ",
          columnType: "VARCHAR",
        },
        { dialect: "mysql" }
      ),
      "`payload` = 'x\\\\'' OR 1=1 -- '"
    );
    assert.equal(
      buildFilterPredicateSql(
        {
          id: "7",
          column: "payload",
          op: "contains",
          value: "50%_\\x",
          columnType: "VARCHAR",
        },
        { dialect: "mysql" }
      ),
      "LOWER(CAST(`payload` AS CHAR)) LIKE LOWER('%50\\\\%\\\\_\\\\\\\\x%') ESCAPE '\\\\'"
    );
    assert.equal(
      buildWhereClauseSql([
        { id: "a", column: "flag", op: "is_not_null" },
        { id: "b", column: "age", op: "lt", value: "30", columnType: "INTEGER" },
      ]),
      'WHERE "flag" IS NOT NULL AND "age" < 30'
    );
    assert.equal(buildWhereClauseSql([]), "");

    // Smart upsert rules
    let list = upsertColumnFilter([], {
      id: "f1",
      column: "flag",
      op: "is_null",
    });
    list = upsertColumnFilter(list, {
      id: "f2",
      column: "flag",
      op: "eq",
      value: "2",
      columnType: "VARCHAR",
    });
    assert.deepEqual(list.map((f) => [f.id, f.op, f.value]), [
      ["f2", "eq", "2"],
    ]);

    list = upsertColumnFilter(list, {
      id: "f3",
      column: "flag",
      op: "is_null",
    });
    assert.deepEqual(list.map((f) => [f.id, f.op]), [["f3", "is_null"]]);

    let range = upsertColumnFilter([], {
      id: "r1",
      column: "age",
      op: "gte",
      value: "18",
      columnType: "INTEGER",
    });
    range = upsertColumnFilter(range, {
      id: "r2",
      column: "age",
      op: "lte",
      value: "65",
      columnType: "INTEGER",
    });
    assert.equal(range.length, 2);

    range = upsertColumnFilter(range, {
      id: "r1",
      column: "age",
      op: "gt",
      value: "21",
      columnType: "INTEGER",
    });
    assert.equal(range[0].op, "gt");
    assert.equal(range[0].value, "21");

    const neqs = upsertColumnFilter(
      [{ id: "n1", column: "c", op: "neq", value: "a" }],
      { id: "n2", column: "c", op: "neq", value: "b" }
    );
    assert.equal(neqs.length, 2);
    assert.equal(removeColumnFilter(neqs, "n1").length, 1);
    assert.equal(removeColumnFiltersForColumn(neqs, "c").length, 0);

    // Chip labels
    assert.deepEqual(
      formatFilterChipLabel({
        id: "1",
        column: "longcol",
        op: "eq",
        value: "12345678901234567890123456",
        columnType: "VARCHAR",
      }),
      {
        text: "longcol = '123456789012345678901234…'",
        title: "longcol = '12345678901234567890123456'",
      }
    );

    // In-memory filter matching
    const cols = [
      { name: "id", type: "INTEGER" },
      { name: "name", type: "VARCHAR" },
    ];
    const rows = [
      [1, "Alice"],
      [2, null],
      [10, "Bob"],
    ];
    assert.deepEqual(
      filterRowsByColumnFilters(rows, cols, [
        { id: "1", column: "id", op: "gt", value: "2", columnType: "INTEGER" },
      ]),
      [[10, "Bob"]]
    );
    assert.deepEqual(
      filterRowsByColumnFilters(rows, cols, [
        { id: "2", column: "name", op: "is_null" },
      ]),
      [[2, null]]
    );
    assert.deepEqual(
      filterRowsByColumnFilters(rows, cols, [
        { id: "3", column: "name", op: "contains", value: "LIC" },
      ]),
      [[1, "Alice"]]
    );
  });

  it("derives wrapped filter+sort SQL without nesting and manages mirrored SQL, reset check, and view undo/redo", () => {
    const { buildWrappedQuerySql, deriveActiveResultSql } =
      env.exports.resultState;
    const {
      createInitialState,
      applyQueryResultToState,
      buildMirroredTableSql,
      isDefaultTableView,
      createViewHistory,
      pushViewHistory,
      popViewUndo,
      popViewRedo,
    } = env.exports.webviewState;

    const schema = [{ name: "data", rowCount: 10, columns: [] }];
    const filters = [{ id: "f1", column: "status", op: "eq", value: "open" }];

    assert.equal(
      buildWrappedQuerySql("SELECT * FROM data;", {
        filters,
        sortColumn: "id",
        sortDir: "DESC",
      }),
      'SELECT * FROM (\nSELECT * FROM data\n) AS _q\nWHERE "status" = \'open\'\nORDER BY "id" DESC'
    );
    assert.equal(
      buildWrappedQuerySql("SELECT * FROM data;", {}),
      "SELECT * FROM data"
    );

    const tblDerived = deriveActiveResultSql(
      {
        kind: "table",
        table: "data",
        filters,
        sortColumn: "id",
        sortDir: "DESC",
      },
      schema,
      "duckdb"
    );
    assert.equal(tblDerived.activeSql, 'SELECT * FROM "data" WHERE "status" = \'open\'');
    assert.equal(
      tblDerived.exportSql,
      'SELECT * FROM "data" WHERE "status" = \'open\' ORDER BY "id" DESC'
    );

    const qDerived = deriveActiveResultSql(
      {
        kind: "query",
        baseSql: "SELECT id, status FROM data",
        filters,
        sortColumn: "id",
        sortDir: "ASC",
      },
      schema,
      "duckdb"
    );
    assert.equal(qDerived.activeSql, "SELECT id, status FROM data");
    assert.equal(
      qDerived.exportSql,
      'SELECT * FROM (\nSELECT id, status FROM data\n) AS _q\nWHERE "status" = \'open\'\nORDER BY "id" ASC'
    );

    assert.equal(buildMirroredTableSql("data", schema), 'SELECT * FROM "data"');
    assert.equal(
      buildMirroredTableSql("data", schema, filters, "id", "DESC"),
      'SELECT * FROM "data"\nWHERE "status" = \'open\'\nORDER BY "id" DESC'
    );
    assert.equal(
      buildMirroredTableSql(
        "typing_alleles",
        [{ name: "typing_alleles", rowCount: 10, columns: [] }],
        [{ id: "f1", column: "AlleleIndex", op: "eq", value: "10" }],
        null,
        "ASC",
        "mysql"
      ),
      "SELECT * FROM `typing_alleles`\nWHERE `AlleleIndex` = '10'"
    );

    const wvState = createInitialState();
    wvState.schemaTables = schema;
    applyQueryResultToState(wvState, {
      type: "queryResult",
      resultId: 1,
      columns: [{ name: "id", type: "INTEGER" }],
      rows: [[1]],
      totalRows: 1,
      timeMs: 1,
      table: "data",
    });
    assert.equal(isDefaultTableView(wvState, 'SELECT * FROM "data"'), true);
    assert.equal(isDefaultTableView(wvState, 'SELECT * FROM "data" WHERE 1=1'), false);

    // ViewHistory push/dedup/undo/redo/cap
    const hist = createViewHistory(2);
    const snapA = {
      label: "filter a",
      kind: "table",
      table: "data",
      filters: [],
      sortColumn: null,
      sortDir: "ASC",
      sql: 'SELECT * FROM "data"',
      editorDirty: false,
      baseSql: null,
    };
    const snapB = {
      label: "sort id",
      kind: "table",
      table: "data",
      filters,
      sortColumn: null,
      sortDir: "ASC",
      sql: 'SELECT * FROM "data"\nWHERE "status" = \'open\'',
      editorDirty: false,
      baseSql: null,
    };
    const snapC = {
      label: "run custom",
      kind: "table",
      table: "data",
      filters,
      sortColumn: "id",
      sortDir: "DESC",
      sql: 'SELECT * FROM "data"\nWHERE "status" = \'open\'\nORDER BY "id" DESC',
      editorDirty: false,
      baseSql: null,
    };
    const current = {
      label: "cur",
      kind: "query",
      table: null,
      filters: [],
      sortColumn: null,
      sortDir: "ASC",
      sql: "SELECT 1",
      editorDirty: true,
      baseSql: "SELECT 1",
    };

    pushViewHistory(hist, snapA);
    pushViewHistory(hist, { ...snapA }); // dedup
    assert.equal(hist.undoStack.length, 1);
    pushViewHistory(hist, snapB);
    pushViewHistory(hist, snapC); // capped at 2 -> snapA evicted
    assert.equal(hist.undoStack.length, 2);
    assert.equal(hist.undoStack[0].label, "sort id");

    const undone1 = popViewUndo(hist, current);
    assert.equal(undone1?.label, "run custom");
    assert.equal(hist.redoStack.length, 1);
    const redone1 = popViewRedo(hist, snapC);
    assert.equal(redone1?.sql, "SELECT 1");
    assert.equal(hist.undoStack.length, 2);
  });

  it("computes in-memory column summaries across numeric, date, text, boolean, constant, and all-null columns", () => {
    const {
      isBucketableDateColumnType,
      formatDateBucketLabel,
      computeColumnSummaryInMemory,
    } = env.exports;

    assert.equal(isBucketableDateColumnType("DATE"), true);
    assert.equal(isBucketableDateColumnType("TIMESTAMPTZ"), true);
    assert.equal(isBucketableDateColumnType("INTERVAL"), false);
    assert.equal(isBucketableDateColumnType("VARCHAR"), false);
    assert.equal(
      formatDateBucketLabel(Date.UTC(2026, 0, 15, 9, 5), false),
      "2026-01-15"
    );
    assert.equal(
      formatDateBucketLabel(Date.UTC(2026, 0, 15, 9, 5), true),
      "2026-01-15 09:05"
    );

    const cols = [
      { name: "num", type: "DOUBLE" },
      { name: "dt", type: "DATE" },
      { name: "txt", type: "VARCHAR" },
      { name: "flag", type: "BOOLEAN" },
      { name: "const_col", type: "INTEGER" },
      { name: "empty_col", type: "VARCHAR" },
    ];
    const rows = [
      [-5, "2026-01-01", "alpha", true, 7, null],
      [0, "2026-01-10", "", false, 7, null],
      [10, "2026-01-20", "alpha", true, 7, null],
      [20, "2026-02-01", "beta", true, 7, null],
      [null, null, null, null, null, null],
    ];

    const numSum = computeColumnSummaryInMemory(rows, cols, "num", {
      scope: "query",
      truncated: true,
    });
    assert.ok(numSum);
    assert.equal(numSum.scope, "query");
    assert.equal(numSum.truncated, true);
    assert.equal(numSum.totalRows, 5);
    assert.equal(numSum.nonNullCount, 4);
    assert.equal(numSum.nullCount, 1);
    assert.equal(numSum.distinctCount, 4);
    assert.equal(numSum.min, "-5");
    assert.equal(numSum.max, "20");
    assert.equal(numSum.mean, 6.25);
    assert.equal(numSum.sum, 25);
    assert.equal(numSum.zeroCount, 1);
    assert.equal(numSum.negativeCount, 1);
    assert.equal(numSum.median, 5);
    assert.ok(numSum.stdDev && numSum.stdDev > 10);
    assert.equal(numSum.histogramKind, "numeric");
    assert.equal(numSum.histogram?.length, 16);
    assert.equal(
      numSum.histogram?.reduce((acc, b) => acc + b.count, 0),
      4
    );
    assert.equal(numSum.topValues?.length, 4);

    const dtSum = computeColumnSummaryInMemory(rows, cols, "dt");
    assert.ok(dtSum);
    assert.equal(dtSum.min, "2026-01-01");
    assert.equal(dtSum.max, "2026-02-01");
    assert.equal(dtSum.histogramKind, "date");
    assert.equal(dtSum.histogram?.length, 16);
    assert.equal(
      dtSum.histogram?.reduce((acc, b) => acc + b.count, 0),
      4
    );

    const txtSum = computeColumnSummaryInMemory(rows, cols, "txt");
    assert.ok(txtSum);
    assert.equal(txtSum.emptyStringCount, 1);
    assert.equal(txtSum.minLength, 0);
    assert.equal(txtSum.maxLength, 5);
    assert.equal(txtSum.avgLength, (5 + 0 + 5 + 4) / 4);
    assert.equal(txtSum.topValues?.[0].value, "alpha");
    assert.equal(txtSum.topValues?.[0].count, 2);

    const flagSum = computeColumnSummaryInMemory(rows, cols, "flag");
    assert.ok(flagSum);
    assert.equal(flagSum.topValues?.[0].value, "true");
    assert.equal(flagSum.topValues?.[0].count, 3);

    const constSum = computeColumnSummaryInMemory(rows, cols, "const_col");
    assert.ok(constSum);
    assert.equal(constSum.histogram, undefined);
    assert.equal(constSum.stdDev, 0);

    const allNullSum = computeColumnSummaryInMemory(rows, cols, "empty_col");
    assert.ok(allNullSum);
    assert.equal(allNullSum.nonNullCount, 0);
    assert.equal(allNullSum.nullCount, 5);
    assert.equal(allNullSum.distinctCount, 0);
    assert.deepEqual(allNullSum.topValues, []);
  });

  it("resolves Custom Editor viewType for openAt preview tabs and hands off pending targets", () => {
    const { ai } = env.exports;
    const { DripViewEditorProvider, resolveCustomEditorViewType } = ai;
    const { Uri } = env.mockVscode;

    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/sales.parquet")),
      "dripview.dataViewer"
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/events.csv.zst")),
      "dripview.dataViewer"
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/run.mzpeak")),
      "dripview.dataViewer"
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/eo.tacozip")),
      "dripview.dataViewer"
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/bundle.zip")),
      undefined
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/table.csv")),
      "dripview.textDataViewer"
    );
    assert.equal(
      resolveCustomEditorViewType(Uri.file("/tmp/logs.jsonl")),
      "dripview.textDataViewer"
    );
    assert.equal(resolveCustomEditorViewType(Uri.file("/tmp/legacy.db")), undefined);
    assert.equal(
      resolveCustomEditorViewType(Uri.parse("dripdb://mysql/prod")),
      undefined
    );

    const provider = new DripViewEditorProvider(createMockContext(env.mockVscode));
    const parquetUri = Uri.file("/tmp/preview-target.parquet");
    const target = { version: 1, kind: "value", row: 12, column: "id" };
    provider.setPendingTarget(parquetUri, target);
    assert.deepEqual(provider.consumePendingTarget(parquetUri), target);
    assert.equal(provider.consumePendingTarget(parquetUri), undefined);

    provider.setPendingTarget(parquetUri, target);
    provider.clearPendingTarget(parquetUri);
    assert.equal(provider.consumePendingTarget(parquetUri), undefined);

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    for (const editor of pkg.contributes.customEditors) {
      for (const sel of editor.selector) {
        const samplePath = `/tmp/sample${sel.filenamePattern.replace(/^\*/, "")}`;
        assert.equal(
          resolveCustomEditorViewType(Uri.file(samplePath)),
          editor.viewType,
          `Expected ${sel.filenamePattern} to resolve to ${editor.viewType}`
        );
      }
    }
  });

  it("drops remote password references after attach and refreshes transiently on reconnect", async () => {
    const { DuckDBProvider, ai } = env.exports;
    const { RemoteDbAdapter } = ai;

    const secretPassword = "super-secret-db-password";
    const sampleParams = {
      ...env.mockParams,
      password: secretPassword,
    };

    let refreshCount = 0;
    const provider = DuckDBProvider.forRemote(sampleParams, async () => {
      refreshCount += 1;
      return null;
    });
    assert.equal("remoteParams" in provider, false);
    await assert.rejects(() => provider.connect());
    assert.equal(JSON.stringify(provider).includes(secretPassword), false);
    provider.dispose();

    // Verify RemoteDbAdapter clears pendingParams even when attach fails,
    // invokes refreshParams on subsequent open(), and throws the refresh error when null.
    let nextRefreshed = null;
    const adapter = new RemoteDbAdapter(sampleParams, async () => {
      refreshCount += 1;
      return nextRefreshed;
    });

    await assert.rejects(() =>
      adapter.open({
        loadedExtensions: new Set(),
        schemaCtx: {
          tableCatalog: new Map(),
          tableRowCountCache: new Map(),
        },
        useSharedInstance: true,
      })
    );
    assert.equal(JSON.stringify(adapter).includes(secretPassword), false);

    await assert.rejects(
      () =>
        adapter.open({
          loadedExtensions: new Set(),
          schemaCtx: {
            tableCatalog: new Map(),
            tableRowCountCache: new Map(),
          },
          useSharedInstance: true,
        }),
      /Unable to refresh database credentials for DuckDB ATTACH/
    );
    assert.equal(refreshCount, 1);

    nextRefreshed = {
      ...sampleParams,
      password: "refreshed-secret-password",
    };
    await assert.rejects(() =>
      adapter.open({
        loadedExtensions: new Set(),
        schemaCtx: {
          tableCatalog: new Map(),
          tableRowCountCache: new Map(),
        },
        useSharedInstance: true,
      })
    );
    assert.equal(refreshCount, 2);
    assert.equal(
      JSON.stringify(adapter).includes("refreshed-secret-password"),
      false
    );
  });

  it("detects Delta, Iceberg, Lance, Hive, Sharded Parquet, QPX/multi-file folders, and ignores directories in Custom Editor resolver", () => {
    const {
      ai,
      createDuckDBSourceAdapter,
      detectFolderDataset,
      formatFolderDatasetBadge,
      isDirectoryPath,
      isShardedParquetSet,
    } = env.exports;
    const { resolveCustomEditorViewType } = ai;
    const { Uri } = env.mockVscode;

    // isShardedParquetSet
    assert.equal(
      isShardedParquetSet(["part-0000.parquet", "part-0001.parquet"]),
      true
    );
    assert.equal(isShardedParquetSet(["0000.parquet", "0001.parquet"]), true);
    assert.equal(
      isShardedParquetSet(["events_000.parquet", "events_001.parquet"]),
      true
    );
    assert.equal(
      isShardedParquetSet(["events-0-of-2.parquet", "events-1-of-2.parquet"]),
      true
    );
    assert.equal(
      isShardedParquetSet(["users.parquet", "orders.parquet"]),
      false
    );
    assert.equal(isShardedParquetSet(["part-0000.parquet"]), false);

    const root = join(env.workDir, "folder-detect");
    mkdirSync(root, { recursive: true });
    assert.equal(isDirectoryPath(root), true);
    assert.equal(isDirectoryPath(join(root, "missing")), false);

    // 1. Delta Lake
    const deltaDir = join(root, "delta_tbl");
    mkdirSync(join(deltaDir, "_delta_log"), { recursive: true });
    writeFileSync(join(deltaDir, "_delta_log", "00000000000000000000.json"), "{}");
    const deltaDet = detectFolderDataset(deltaDir);
    assert.equal(deltaDet?.kind, "delta");
    assert.equal(formatFolderDatasetBadge(deltaDet).badgeLabel, "Delta Lake");
    assert.equal(createDuckDBSourceAdapter(deltaDir).kind, "folder-dataset");

    // 2a. Iceberg with version-hint.text
    const iceHintDir = join(root, "ice_hint");
    mkdirSync(join(iceHintDir, "metadata"), { recursive: true });
    writeFileSync(join(iceHintDir, "metadata", "version-hint.text"), "2");
    writeFileSync(join(iceHintDir, "metadata", "v2.metadata.json"), "{}");
    const iceHintDet = detectFolderDataset(iceHintDir);
    assert.equal(iceHintDet?.kind, "iceberg");
    assert.equal(iceHintDet?.scanTarget, iceHintDir);
    assert.equal(iceHintDet?.allowMovedPaths, true);
    assert.equal(formatFolderDatasetBadge(iceHintDet).badgeLabel, "Iceberg");

    // 2b. Iceberg without version-hint.text picks highest version metadata.json
    const iceJsonDir = join(root, "ice_json");
    mkdirSync(join(iceJsonDir, "metadata"), { recursive: true });
    writeFileSync(join(iceJsonDir, "metadata", "v1.metadata.json"), "{}");
    writeFileSync(join(iceJsonDir, "metadata", "v10.metadata.json"), "{}");
    writeFileSync(join(iceJsonDir, "metadata", "v2.metadata.json"), "{}");
    const iceJsonDet = detectFolderDataset(iceJsonDir);
    assert.equal(iceJsonDet?.kind, "iceberg");
    assert.equal(
      iceJsonDet?.scanTarget,
      join(iceJsonDir, "metadata", "v10.metadata.json")
    );
    assert.equal(iceJsonDet?.allowMovedPaths, false);

    // 3a. Single Lance dataset
    const lanceDir = join(root, "vecs.lance");
    mkdirSync(join(lanceDir, "_versions"), { recursive: true });
    mkdirSync(join(lanceDir, "data"), { recursive: true });
    const lanceDet = detectFolderDataset(lanceDir);
    assert.equal(lanceDet?.kind, "lance");
    assert.equal(formatFolderDatasetBadge(lanceDet).badgeLabel, "Lance");

    // 3b. Lance catalog directory
    const lanceCatDir = join(root, "lance_cat");
    mkdirSync(join(lanceCatDir, "docs.lance", "_versions"), { recursive: true });
    mkdirSync(join(lanceCatDir, "docs.lance", "data"), { recursive: true });
    mkdirSync(join(lanceCatDir, "users.lance", "_versions"), { recursive: true });
    mkdirSync(join(lanceCatDir, "users.lance", "data"), { recursive: true });
    const lanceCatDet = detectFolderDataset(lanceCatDir);
    assert.equal(lanceCatDet?.kind, "lance-catalog");
    assert.deepEqual(
      lanceCatDet?.datasets.map((d) => d.tableName),
      ["docs", "users"]
    );

    // 4. Hive-partitioned Parquet
    const hiveDir = join(root, "hive_ds");
    mkdirSync(join(hiveDir, "year=2024", "region=eu"), { recursive: true });
    mkdirSync(join(hiveDir, "year=2025", "region=us"), { recursive: true });
    writeFileSync(join(hiveDir, "year=2024", "region=eu", "a.parquet"), "x");
    writeFileSync(join(hiveDir, "year=2025", "region=us", "b.parquet"), "y");
    const hiveDet = detectFolderDataset(hiveDir);
    assert.equal(hiveDet?.kind, "hive-parquet");
    assert.deepEqual(hiveDet?.partitionKeys, ["year"]);
    assert.equal(hiveDet?.parquetFiles.length, 2);
    assert.equal(formatFolderDatasetBadge(hiveDet).badgeLabel, "Hive Parquet");

    // 5a. Sharded Parquet
    const shardedDir = join(root, "sharded_ds");
    mkdirSync(shardedDir, { recursive: true });
    writeFileSync(join(shardedDir, "part-0000.parquet"), "a");
    writeFileSync(join(shardedDir, "part-0001.parquet"), "b");
    const shardedDet = detectFolderDataset(shardedDir);
    assert.equal(shardedDet?.kind, "sharded-parquet");
    assert.equal(shardedDet?.parquetFiles.length, 2);

    // 5b. QPX + heterogeneous multi-file folder
    const qpxDir = join(root, "qpx_ds");
    mkdirSync(qpxDir, { recursive: true });
    writeFileSync(join(qpxDir, "PXD012345.psm.parquet"), "a");
    writeFileSync(join(qpxDir, "PXD012345.feature.parquet"), "b");
    writeFileSync(join(qpxDir, "sdrf.csv"), "a,b\n1,2\n");
    writeFileSync(join(qpxDir, "datapackage.json"), "{}");
    const qpxDet = detectFolderDataset(qpxDir);
    assert.equal(qpxDet?.kind, "multi-file");
    assert.equal(qpxDet?.strippedPrefix, "PXD012345");
    assert.deepEqual(
      qpxDet?.entries.map((e) => e.tableName),
      ["feature", "psm", "sdrf", "datapackage"]
    );

    // 6. Empty folder returns null
    const emptyDir = join(root, "empty_dir");
    mkdirSync(emptyDir, { recursive: true });
    assert.equal(detectFolderDataset(emptyDir), null);

    // Custom editor resolver returns undefined for a directory even if named *.parquet
    const dirNamedParquet = join(root, "folder.parquet");
    mkdirSync(dirNamedParquet, { recursive: true });
    assert.equal(
      resolveCustomEditorViewType(Uri.file(dirNamedParquet)),
      undefined
    );
  });

  it("aligns diff schemas, computes key-matched diffs, parses git URIs, and builds DuckDB diff SQL", () => {
    const { alignDiffColumns, computeTableDiff, detectInMemoryAutoKey, gitSupport, duckdbDiff } =
      env.exports;

    // 1. alignDiffColumns: added, removed, reordered, type-changed
    const aligned = alignDiffColumns(
      [
        { name: "id", type: "INTEGER" },
        { name: "legacy", type: "VARCHAR" },
        { name: "score", type: "INTEGER" },
      ],
      [
        { name: "score", type: "DOUBLE" },
        { name: "id", type: "integer" },
        { name: "tag", type: "VARCHAR" },
      ]
    );
    assert.deepEqual(aligned.schemaChanges, {
      added: ["tag"],
      removed: ["legacy"],
      typeChanged: [{ name: "score", oldType: "INTEGER", newType: "DOUBLE" }],
    });
    assert.deepEqual(aligned.sharedColumns, ["score", "id"]);
    assert.deepEqual(
      aligned.columns.map((c) => [c.name, c.status, c.leftIdx, c.rightIdx]),
      [
        ["score", "type_changed", 2, 0],
        ["id", "unchanged", 0, 1],
        ["tag", "added", -1, 2],
        ["legacy", "removed", 1, -1],
      ]
    );

    // 2. Key-column matching: row inserted at index 0, NULL keys, composite keys, duplicate keys
    const leftCols = [
      { name: "id", type: "INTEGER" },
      { name: "group", type: "VARCHAR" },
      { name: "val", type: "VARCHAR" },
      { name: "old_only", type: "VARCHAR" },
    ];
    const rightCols = [
      { name: "id", type: "INTEGER" },
      { name: "group", type: "VARCHAR" },
      { name: "val", type: "VARCHAR" },
      { name: "new_only", type: "VARCHAR" },
    ];
    const keyDiff = computeTableDiff(
      leftCols,
      [
        [1, "A", "one", "x"],
        [2, "B", "two", "y"],
        [null, "N", "null-key", "z"],
      ],
      rightCols,
      [
        [0, "Z", "inserted-first", "n0"],
        [1, "A", "one", "n1"],
        [2, "B", "two-edited", "n2"],
        [null, "N", "null-key", "n3"],
      ],
      { keyColumns: ["id", "group"] }
    );
    assert.deepEqual(keyDiff.summary, {
      added: 1,
      removed: 0,
      changed: 1,
      unchanged: 2,
    });
    assert.deepEqual(keyDiff.keyColumns, ["id", "group"]);
    assert.equal(keyDiff.duplicateKeys, undefined);
    assert.deepEqual(keyDiff.schemaChanges, {
      added: ["new_only"],
      removed: ["old_only"],
      typeChanged: [],
    });
    assert.equal(keyDiff.rows[0].status, "added");
    assert.equal(keyDiff.rows[1].status, "unchanged");
    assert.equal(keyDiff.rows[2].status, "changed");
    assert.deepEqual(keyDiff.rows[2].changedCells, [
      { col: 2, oldVal: "two", newVal: "two-edited" },
    ]);
    assert.equal(keyDiff.rows[3].status, "unchanged");

    // Duplicate key disambiguation by occurrence rank
    const dupDiff = computeTableDiff(
      [
        { name: "k", type: "VARCHAR" },
        { name: "v", type: "INTEGER" },
      ],
      [
        ["dup", 10],
        ["dup", 20],
      ],
      [
        { name: "k", type: "VARCHAR" },
        { name: "v", type: "INTEGER" },
      ],
      [
        ["dup", 10],
        ["dup", 99],
        ["dup", 30],
      ],
      { keyColumns: ["k"] }
    );
    assert.equal(dupDiff.duplicateKeys, true);
    assert.deepEqual(dupDiff.summary, {
      added: 1,
      removed: 0,
      changed: 1,
      unchanged: 1,
    });

    // 3. parseGitUri & formatVirtualDisplayLabel
    const sha40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const parsedHead = gitSupport.parseGitUri({
      scheme: "git",
      fsPath: "/repo/sales.parquet",
      query: JSON.stringify({ path: "/repo/sales.parquet", ref: "HEAD" }),
    });
    assert.deepEqual(parsedHead, {
      filePath: "/repo/sales.parquet",
      ref: "HEAD",
      gitShowRef: "HEAD",
      displayRef: "HEAD",
    });

    const parsedIndex = gitSupport.parseGitUri({
      scheme: "git",
      fsPath: "/repo/sales.parquet",
      query: JSON.stringify({ path: "/repo/sales.parquet", ref: "" }),
    });
    assert.equal(parsedIndex?.gitShowRef, "");
    assert.equal(parsedIndex?.displayRef, "index");

    const parsedSha = gitSupport.parseGitUri({
      scheme: "git",
      fsPath: "/repo/sales.parquet",
      query: JSON.stringify({ path: "/repo/sales.parquet", ref: sha40 }),
    });
    assert.equal(parsedSha?.displayRef, "a1b2c3d");

    const parsedMalformed = gitSupport.parseGitUri({
      scheme: "git",
      fsPath: "/repo/fallback.csv",
      query: "{bad-json",
    });
    assert.equal(parsedMalformed?.filePath, "/repo/fallback.csv");
    assert.equal(parsedMalformed?.ref, "HEAD");

    assert.equal(
      gitSupport.parseGitUri({ scheme: "file", fsPath: "/tmp/a.csv" }),
      null
    );
    assert.equal(
      gitSupport.formatVirtualDisplayLabel({
        scheme: "memfs",
        path: "/folder/metrics.csv",
      }),
      "metrics.csv (memfs)"
    );
    assert.equal(
      gitSupport.formatVirtualDisplayLabel({
        scheme: "git",
        fsPath: "/repo/sales.parquet",
        query: JSON.stringify({ path: "/repo/sales.parquet", ref: "~" }),
      }),
      "sales.parquet (index)"
    );

    // 4. buildDuckDbDiffPlan SQL generation & collision avoidance
    const planPos = duckdbDiff.buildDuckDbDiffPlan({
      leftRel: '"git_base"',
      rightRel: '"data"',
      leftCols: [
        { name: "__dv_lpos", type: "INTEGER" },
        { name: "val", type: "INTEGER" },
      ],
      rightCols: [
        { name: "__dv_lpos", type: "INTEGER" },
        { name: "val", type: "VARCHAR" },
      ],
    });
    assert.ok(planPos.summarySql.includes('FULL OUTER JOIN _r ON _l."__dv_lpos_1" = _r."__dv_rpos"'));
    assert.ok(planPos.summarySql.includes('CAST(_l."val" AS VARCHAR) IS DISTINCT FROM CAST(_r."val" AS VARCHAR)'));
    assert.ok(
      planPos
        .buildPageSql({ onlyChanges: true, page: 2, pageSize: 50 })
        .includes("LIMIT 50 OFFSET 100")
    );

    const planAllKeys = duckdbDiff.buildDuckDbDiffPlan({
      leftRel: '"a"',
      rightRel: '"b"',
      leftCols: [
        { name: "id", type: "INTEGER" },
        { name: "code", type: "VARCHAR" },
      ],
      rightCols: [
        { name: "id", type: "INTEGER" },
        { name: "code", type: "VARCHAR" },
      ],
      keyColumns: ["id", "code"],
    });
    assert.ok(planAllKeys.summarySql.includes("WHEN FALSE THEN 'changed'"));
    assert.ok(planAllKeys.summarySql.includes('PARTITION BY "id", "code"'));

    // Materialized TEMP TABLE diff cache SQL helpers
    const matSql = planPos.buildMaterializeSql();
    assert.ok(
      matSql.startsWith(
        `CREATE OR REPLACE TEMP TABLE ${duckdbDiff.qualifyDiffCacheTable()} AS`
      )
    );
    assert.ok(matSql.includes("FULL OUTER JOIN _r ON"));
    const cachedSumSql = planPos.buildCachedSummarySql();
    assert.ok(cachedSumSql.includes(`FROM ${duckdbDiff.qualifyDiffCacheTable()}`));
    assert.ok(!cachedSumSql.includes("FULL OUTER JOIN"));
    const cachedPageChanged = planPos.buildCachedPageSql({
      onlyChanges: true,
      page: 1,
      pageSize: 25,
    });
    assert.ok(
      cachedPageChanged.includes(`FROM ${duckdbDiff.qualifyDiffCacheTable()}`)
    );
    assert.ok(cachedPageChanged.includes(`WHERE "__dv_status" != 'unchanged'`));
    assert.ok(cachedPageChanged.includes("LIMIT 25 OFFSET 25"));
    assert.ok(!cachedPageChanged.includes("FULL OUTER JOIN"));
    const cachedPageAll = planPos.buildCachedPageSql({
      onlyChanges: false,
      page: 0,
      pageSize: 10,
      cacheTableName: "__dripview_diff_custom",
    });
    assert.ok(
      cachedPageAll.includes('FROM temp.main."__dripview_diff_custom"')
    );
    assert.ok(!cachedPageAll.includes("WHERE "));
    assert.equal(
      duckdbDiff.buildDropDiffCacheSql(),
      'DROP TABLE IF EXISTS temp.main."__dripview_diff_cache"'
    );
    assert.equal(
      duckdbDiff.isMissingDiffCacheTableError(
        new Error('Catalog Error: Table with name "__dripview_diff_cache" does not exist!')
      ),
      true
    );
    assert.equal(
      duckdbDiff.isMissingDiffCacheTableError(
        new Error('Catalog Error: Table with name "other_table" does not exist!')
      ),
      false
    );

    // 5. detectInMemoryAutoKey
    assert.deepEqual(
      detectInMemoryAutoKey(
        [
          { name: "CustomerId", type: "BIGINT" },
          { name: "Name", type: "VARCHAR" },
        ],
        [
          [1, "Alice"],
          [2, "Bob"],
        ],
        [
          { name: "CustomerId", type: "BIGINT" },
          { name: "Name", type: "VARCHAR" },
        ],
        [
          [0, "Ada"],
          [1, "Alice"],
          [2, "Bob"],
        ]
      ),
      ["CustomerId"]
    );
    // Rejects duplicate or null keys and falls back to []
    assert.deepEqual(
      detectInMemoryAutoKey(
        [{ name: "id", type: "BIGINT" }],
        [[1], [1]],
        [{ name: "id", type: "BIGINT" }],
        [[1], [2]]
      ),
      []
    );
    assert.deepEqual(
      detectInMemoryAutoKey(
        [{ name: "id", type: "BIGINT" }],
        [[null], [2]],
        [{ name: "id", type: "BIGINT" }],
        [[1], [2]]
      ),
      []
    );
  });

  it("decodes ISO/OGC WKB and EWKB to WKT and registers .geoparquet", () => {
    const {
      formatWkbAsWkt,
      getColumnTypeFamily,
      formats,
      isShardedParquetSet,
      ai,
    } = env.exports;

    const hexToBytes = (hex) => Buffer.from(hex, "hex");
    const makePoint = (coords, { le = true, typeCode = 1, srid } = {}) => {
      const hasSrid = srid !== undefined;
      const buf = Buffer.alloc(1 + 4 + (hasSrid ? 4 : 0) + coords.length * 8);
      let off = 0;
      buf.writeUInt8(le ? 1 : 0, off);
      off += 1;
      if (le) buf.writeUInt32LE(typeCode, off);
      else buf.writeUInt32BE(typeCode, off);
      off += 4;
      if (hasSrid) {
        if (le) buf.writeUInt32LE(srid, off);
        else buf.writeUInt32BE(srid, off);
        off += 4;
      }
      for (const c of coords) {
        if (le) buf.writeDoubleLE(c, off);
        else buf.writeDoubleBE(c, off);
        off += 8;
      }
      return buf;
    };

    // LE & BE 2D Point (including -0 normalization)
    assert.equal(formatWkbAsWkt(makePoint([-0, 2.5], { le: true })), "POINT (0 2.5)");
    assert.equal(formatWkbAsWkt(makePoint([1, -2], { le: false })), "POINT (1 -2)");

    // ISO Z / M / ZM and EMPTY
    assert.equal(formatWkbAsWkt(makePoint([1, 2, 3], { typeCode: 1001 })), "POINT Z (1 2 3)");
    assert.equal(formatWkbAsWkt(makePoint([1, 2, 4], { typeCode: 2001 })), "POINT M (1 2 4)");
    assert.equal(formatWkbAsWkt(makePoint([1, 2, 3, 4], { typeCode: 3001 })), "POINT ZM (1 2 3 4)");
    assert.equal(formatWkbAsWkt(makePoint([NaN, NaN], { typeCode: 1 })), "POINT EMPTY");
    assert.equal(formatWkbAsWkt(makePoint([NaN, NaN, NaN], { typeCode: 1001 })), "POINT Z EMPTY");

    // PostGIS EWKB flags + SRID
    assert.equal(
      formatWkbAsWkt(makePoint([10, 20, 30], { typeCode: 0x80000001 })),
      "POINT Z (10 20 30)"
    );
    assert.equal(
      formatWkbAsWkt(makePoint([10, 20, 40], { typeCode: 0x40000001 })),
      "POINT M (10 20 40)"
    );
    assert.equal(
      formatWkbAsWkt(makePoint([10, 20, 30, 40], { typeCode: 0xe0000001, srid: 4326 })),
      "POINT ZM (10 20 30 40)"
    );

    // LineString, Polygon w/ hole, MultiPoint (incl EMPTY), MultiLineString, MultiPolygon, GeometryCollection
    const makeLine = (pts) => {
      const buf = Buffer.alloc(1 + 4 + 4 + pts.length * 16);
      buf.writeUInt8(1, 0);
      buf.writeUInt32LE(2, 1);
      buf.writeUInt32LE(pts.length, 5);
      let off = 9;
      for (const [x, y] of pts) {
        buf.writeDoubleLE(x, off);
        buf.writeDoubleLE(y, off + 8);
        off += 16;
      }
      return buf;
    };
    assert.equal(
      formatWkbAsWkt(makeLine([[0, 0], [1, 1], [2, 0]])),
      "LINESTRING (0 0, 1 1, 2 0)"
    );
    assert.equal(formatWkbAsWkt(makeLine([])), "LINESTRING EMPTY");

    const makePoly = (rings) => {
      const ringSize = rings.reduce((sum, r) => sum + 4 + r.length * 16, 0);
      const buf = Buffer.alloc(1 + 4 + 4 + ringSize);
      buf.writeUInt8(1, 0);
      buf.writeUInt32LE(3, 1);
      buf.writeUInt32LE(rings.length, 5);
      let off = 9;
      for (const ring of rings) {
        buf.writeUInt32LE(ring.length, off);
        off += 4;
        for (const [x, y] of ring) {
          buf.writeDoubleLE(x, off);
          buf.writeDoubleLE(y, off + 8);
          off += 16;
        }
      }
      return buf;
    };
    assert.equal(
      formatWkbAsWkt(
        makePoly([
          [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
          [[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]],
        ])
      ),
      "POLYGON ((0 0, 4 0, 4 4, 0 4, 0 0), (1 1, 2 1, 2 2, 1 2, 1 1))"
    );
    assert.equal(formatWkbAsWkt(makePoly([])), "POLYGON EMPTY");

    const makeContainer = (typeCode, children) => {
      const header = Buffer.alloc(9);
      header.writeUInt8(1, 0);
      header.writeUInt32LE(typeCode, 1);
      header.writeUInt32LE(children.length, 5);
      return Buffer.concat([header, ...children]);
    };
    assert.equal(
      formatWkbAsWkt(
        makeContainer(4, [makePoint([NaN, NaN]), makePoint([1, 2])])
      ),
      "MULTIPOINT (EMPTY, 1 2)"
    );
    assert.equal(
      formatWkbAsWkt(
        makeContainer(5, [
          makeLine([[0, 0], [1, 1]]),
          makeLine([[2, 2], [3, 3]]),
        ])
      ),
      "MULTILINESTRING ((0 0, 1 1), (2 2, 3 3))"
    );
    assert.equal(
      formatWkbAsWkt(
        makeContainer(6, [
          makePoly([[[0, 0], [1, 0], [1, 1], [0, 0]]]),
          makePoly([[[2, 2], [3, 2], [3, 3], [2, 2]]]),
        ])
      ),
      "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((2 2, 3 2, 3 3, 2 2)))"
    );
    assert.equal(
      formatWkbAsWkt(
        makeContainer(7, [
          makePoint([1, 2]),
          makeLine([[0, 0], [1, 1]]),
          makePoly([]),
        ])
      ),
      "GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1), POLYGON EMPTY)"
    );

    // Truncation budget
    const longLine = makeLine(Array.from({ length: 50 }, (_, i) => [i, i * 2]));
    const truncated = formatWkbAsWkt(longLine, { maxChars: 30 });
    assert.ok(truncated && truncated.includes("… (") && truncated.endsWith("bytes WKB)"));
    assert.ok(truncated.startsWith("LINESTRING (0 0, 1 2"));

    // Malformed / truncated / invalid inputs return null
    assert.equal(formatWkbAsWkt(new Uint8Array([1, 1, 0])), null);
    assert.equal(formatWkbAsWkt(new Uint8Array([2, 1, 0, 0, 0, 0])), null);
    assert.equal(formatWkbAsWkt(hexToBytes("010100000000000000")), null);
    assert.equal(formatWkbAsWkt(hexToBytes("016300000000000000")), null);

    // Excessive recursion depth returns null
    let nested = makePoint([1, 2]);
    for (let i = 0; i < 18; i++) {
      nested = makeContainer(7, [nested]);
    }
    assert.equal(formatWkbAsWkt(nested), null);

    // Type family classification & .geoparquet registration
    assert.equal(getColumnTypeFamily("GEOMETRY"), "complex");
    assert.equal(getColumnTypeFamily("GEOMETRY('OGC:CRS84')"), "complex");
    assert.equal(getColumnTypeFamily("GEOGRAPHY"), "complex");
    assert.equal(
      ai.resolveCustomEditorViewType({
        scheme: "file",
        fsPath: "/tmp/cities.geoparquet",
      }),
      "dripview.dataViewer"
    );
    assert.equal(formats.findSingleFileFormatSpec("cities.geoparquet")?.id, "parquet");
    assert.equal(formats.stripDataExtension("cities.geoparquet"), "cities");
    assert.equal(
      isShardedParquetSet(["part-0.geoparquet", "part-1.geoparquet"]),
      true
    );
  });

  it("computes in-memory column sparklines", () => {
    const {
      computeColumnSparklinesInMemory,
      SPARKLINE_BINS,
    } = env.exports;

    const cols = [
      { name: "score", type: "DOUBLE" },
      { name: "created_at", type: "TIMESTAMP" },
      { name: "active", type: "BOOLEAN" },
      { name: "status", type: "VARCHAR" },
      { name: "user_id", type: "VARCHAR" },
      { name: "empty_col", type: "INTEGER" },
      { name: "const_col", type: "INTEGER" },
    ];
    const rows = Array.from({ length: 20 }, (_, i) => [
      i === 19 ? null : i * 5,
      i === 0 ? null : new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
      i % 4 === 0 ? null : i % 2 === 0,
      i % 3 === 0 ? "open" : i % 3 === 1 ? "closed" : "pending",
      `u_${i}`,
      null,
      42,
    ]);

    const sparks = computeColumnSparklinesInMemory(rows, cols, { scope: "query" });
    assert.equal(sparks.length, cols.length);

    const score = sparks.find((s) => s.column === "score");
    assert.equal(score.typeFamily, "number");
    assert.equal(score.scope, "query");
    assert.equal(score.totalRows, 20);
    assert.equal(score.nonNullCount, 19);
    assert.equal(score.nullCount, 1);
    assert.equal(score.min, "0");
    assert.equal(score.max, "90");
    assert.equal(score.bins.length, SPARKLINE_BINS);
    assert.equal(
      score.bins.reduce((a, b) => a + b, 0),
      19
    );

    const created = sparks.find((s) => s.column === "created_at");
    assert.equal(created.typeFamily, "date");
    assert.equal(created.nullCount, 1);
    assert.equal(created.bins.length, SPARKLINE_BINS);
    assert.equal(
      created.bins.reduce((a, b) => a + b, 0),
      19
    );

    const active = sparks.find((s) => s.column === "active");
    assert.equal(active.typeFamily, "bool");
    assert.equal(active.nullCount, 5);
    assert.ok(active.topValues && active.topValues.length === 2);

    const status = sparks.find((s) => s.column === "status");
    assert.equal(status.distinctCount, 3);
    assert.equal(status.topValues.length, 3);
    assert.equal(status.topValues[0].value, "closed");

    const userId = sparks.find((s) => s.column === "user_id");
    assert.equal(userId.distinctCount, 20);
    assert.equal(userId.topValues, undefined);

    const emptyCol = sparks.find((s) => s.column === "empty_col");
    assert.equal(emptyCol.nonNullCount, 0);
    assert.equal(emptyCol.nullCount, 20);
    assert.equal(emptyCol.bins, undefined);

    const constCol = sparks.find((s) => s.column === "const_col");
    assert.equal(constCol.distinctCount, 1);
    assert.equal(constCol.bins, undefined);
    assert.equal(constCol.min, "42");
    assert.equal(constCol.max, "42");
  });

  it("sniffs image bytes, extracts struct images, and detects base64/data-URI strings", () => {
    const {
      sniffImageBytes,
      extractImageFromRawCell,
      detectImageInString,
      bytesToBase64,
    } = env.exports;

    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngBytes = new Uint8Array(Buffer.from(pngB64, "base64"));

    const sniffedPng = sniffImageBytes(pngBytes);
    assert.deepEqual(sniffedPng, {
      mime: "image/png",
      formatLabel: "PNG",
      width: 1,
      height: 1,
    });
    assert.equal(bytesToBase64(pngBytes), pngB64);

    // JPEG magic
    const jpegBytes = new Uint8Array(16);
    jpegBytes[0] = 0xff;
    jpegBytes[1] = 0xd8;
    jpegBytes[2] = 0xff;
    assert.equal(sniffImageBytes(jpegBytes)?.mime, "image/jpeg");

    // GIF magic + dimensions (4 x 3 LE)
    const gifBytes = new Uint8Array(16);
    gifBytes.set(Buffer.from("GIF89a", "ascii"), 0);
    gifBytes[6] = 4;
    gifBytes[8] = 3;
    assert.deepEqual(sniffImageBytes(gifBytes), {
      mime: "image/gif",
      formatLabel: "GIF",
      width: 4,
      height: 3,
    });

    // WebP magic
    const webpBytes = new Uint8Array(16);
    webpBytes.set(Buffer.from("RIFF", "ascii"), 0);
    webpBytes.set(Buffer.from("WEBP", "ascii"), 8);
    assert.equal(sniffImageBytes(webpBytes)?.mime, "image/webp");

    // Non-image bytes
    assert.equal(sniffImageBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), null);

    // Raw blob + HF { bytes, path } struct + Arrow-like .toJSON() struct
    const fromBlob = extractImageFromRawCell(pngBytes);
    assert.equal(fromBlob?.sourceKind, "blob");
    assert.equal(fromBlob?.mime, "image/png");
    assert.equal(fromBlob?.width, 1);

    const fromStruct = extractImageFromRawCell({ bytes: pngBytes, path: "cats/tabby.png" });
    assert.equal(fromStruct?.sourceKind, "struct");
    assert.equal(fromStruct?.path, "cats/tabby.png");

    const fromArrowStruct = extractImageFromRawCell({
      toJSON: () => ({ image: pngBytes, filename: "arrow.png" }),
    });
    assert.equal(fromArrowStruct?.sourceKind, "struct");
    assert.equal(fromArrowStruct?.path, "arrow.png");

    // String detections: data URI, raw base64, JSON embedded data URI
    const fromDataUri = detectImageInString(`data:image/png;base64,${pngB64}`);
    assert.equal(fromDataUri?.mime, "image/png");
    assert.equal(fromDataUri?.width, 1);
    assert.equal(fromDataUri?.height, 1);

    const fromRawB64 = detectImageInString(pngB64);
    assert.equal(fromRawB64?.mime, "image/png");
    assert.equal(fromRawB64?.dataUrl, `data:image/png;base64,${pngB64}`);

    const fromJson = detectImageInString(
      JSON.stringify({ bytes: `data:image/png;base64,${pngB64}`, path: "nested.png" })
    );
    assert.equal(fromJson?.mime, "image/png");
    assert.equal(fromJson?.path, "nested.png");

    // Rejects invalid / plain text strings
    assert.equal(detectImageInString("hello world"), null);
    assert.equal(detectImageInString("data:image/png;base64,!!!invalid!!!"), null);

    // decodeImageDataUrl round-trips PNG bytes and rejects invalid inputs
    const { decodeImageDataUrl } = env.exports;
    const decoded = decodeImageDataUrl(`data:image/png;base64,${pngB64}`);
    assert.ok(decoded);
    assert.equal(decoded.mime, "image/png");
    assert.deepEqual(Array.from(decoded.bytes), Array.from(pngBytes));
    assert.equal(decodeImageDataUrl("data:text/plain;base64,SGVsbG8="), null);
    assert.equal(decodeImageDataUrl("data:image/png;base64,!!!"), null);
  });

  it("computes nice chart scales, readable tick/tooltip formatting, and rejects non-wrappable chart SQL", async () => {
    const {
      computeNiceScale,
      formatAxisNumber,
      formatTooltipNumber,
      formatDateTick,
      serializeChartRequestKey,
      runDuckDbChartQuery,
    } = env.exports;

    const posScale = computeNiceScale(0, 87, 5, true);
    assert.equal(posScale.min, 0);
    assert.ok(posScale.max >= 87);
    assert.ok(posScale.ticks.length >= 3);
    assert.ok(posScale.step === 20 || posScale.step === 25);

    const flatZero = computeNiceScale(0, 0, 5, true);
    assert.equal(flatZero.min, 0);
    assert.equal(flatZero.max, 1);

    const negPos = computeNiceScale(-12, 34, 5, true);
    assert.ok(negPos.min <= -12 && negPos.max >= 34);
    assert.ok(negPos.ticks.includes(0));

    assert.equal(formatAxisNumber(0), "0");
    assert.equal(formatAxisNumber(1500), "1.5K");
    assert.equal(formatAxisNumber(2_500_000), "2.5M");
    assert.equal(formatAxisNumber(0.0042), "0.0042");
    assert.equal(formatTooltipNumber(12345), "12,345");
    assert.equal(formatTooltipNumber(0.00425), "0.00425");
    assert.equal(formatDateTick(Date.UTC(2026, 4, 12), 10 * 86_400_000, "month"), "2026-05");
    assert.equal(formatDateTick(Date.UTC(2026, 4, 12), 10 * 86_400_000, "day"), "2026-05-12");

    const k1 = serializeChartRequestKey("1|sales|id|ASC", {
      chartType: "bar",
      xCol: "region",
      yCol: "rev",
      agg: "sum",
      sort: "value_desc",
    });
    const k2 = serializeChartRequestKey("1|sales|id|ASC", {
      chartType: "hbar",
      xCol: "region",
      yCol: "rev",
      agg: "sum",
      sort: "value_desc",
    });
    assert.notEqual(k1, k2);

    await assert.rejects(
      () =>
        runDuckDbChartQuery({
          runner: async () => ({ columns: [], rows: [] }),
          source: { kind: "query", baseSql: "PRAGMA table_info('t')" },
          columns: [{ name: "a", type: "INTEGER" }],
          request: { chartType: "bar", xCol: "a", agg: "count" },
        }),
      /Charts require a table or SELECT query/
    );

    await assert.rejects(
      () =>
        runDuckDbChartQuery({
          runner: async () => ({ columns: [], rows: [] }),
          source: { kind: "table", table: "t" },
          columns: [{ name: "label", type: "VARCHAR" }],
          request: { chartType: "histogram", xCol: "label", agg: "none" },
        }),
      /Histogram requires a numeric or date\/timestamp column/
    );

    // Integer histogram caps bin count to integer span when span < requested bins
    let seenHistSql = "";
    const histRes = await runDuckDbChartQuery({
      runner: async (sql) => {
        if (sql.includes("FILTER")) {
          return { columns: [], rows: [[6, 6, 1, 3]] };
        }
        seenHistSql = sql;
        return {
          columns: [],
          rows: [
            [0, 2],
            [1, 1],
            [2, 3],
          ],
        };
      },
      source: { kind: "table", table: "t" },
      columns: [{ name: "rating", type: "INTEGER" }],
      request: { chartType: "histogram", xCol: "rating", agg: "none", bins: 20 },
    });
    assert.equal(histRes.payload.kind, "histogram");
    assert.equal(histRes.payload.bins.length, 3);
    assert.match(seenHistSql, /LEAST\(2,/);
  });

  it("handles Wave 3 backend checks (.db diff, nonce CSPRNG, attachable zip, xml entities, hive glob)", async () => {
    const {
      ATTACHABLE_DATA_EXTENSIONS,
      DuckDBProvider,
      decodeXmlEntities,
      escapeDuckDbGlobLiteral,
      getNonce,
      isLocalDatabasePath,
    } = env.exports;

    if (typeof isLocalDatabasePath === "function") {
      assert.equal(isLocalDatabasePath("/tmp/example.db"), true);
    }
    assert.ok(ATTACHABLE_DATA_EXTENSIONS.includes("tacozip"));
    assert.ok(ATTACHABLE_DATA_EXTENSIONS.includes("zip"));

    if (typeof getNonce === "function") {
      const n1 = getNonce();
      const n2 = getNonce();
      assert.match(n1, /^[A-Za-z0-9]{32}$/);
      assert.match(n2, /^[A-Za-z0-9]{32}$/);
      assert.notEqual(n1, n2);
    }

    if (typeof decodeXmlEntities === "function") {
      assert.equal(
        decodeXmlEntities("&amp;lt;tag&amp;gt; &amp;#65; &lt;ok&gt;"),
        "&lt;tag&gt; &#65; <ok>"
      );
    }

    if (typeof escapeDuckDbGlobLiteral === "function") {
      assert.equal(
        escapeDuckDbGlobLiteral("/data/a[1]/b*c?d"),
        "/data/a[[]1[]]/b[*]c[?]d"
      );
    }

    // Real DuckDB check: hive-partitioned folder with [brackets] and a non-hive sibling dir
    const rootDir = join(env.workDir, "hive[2025]");
    const pDir = join(rootDir, "year=2025");
    const nonHiveDir = join(rootDir, "other_notes");
    mkdirSync(pDir, { recursive: true });
    mkdirSync(nonHiveDir, { recursive: true });

    const { DuckDBInstance } = await import("@duckdb/node-api");
    const inst = await DuckDBInstance.create();
    const conn = await inst.connect();
    try {
      const pqGood = join(pDir, "part1.parquet").replace(/\\/g, "/");
      const pqSkip = join(nonHiveDir, "unrelated.parquet").replace(/\\/g, "/");
      await conn.run(
        `COPY (SELECT 1 AS id, 'hive_ok' AS label) TO '${pqGood}' (FORMAT PARQUET)`
      );
      await conn.run(
        `COPY (SELECT 999 AS id, 'should_not_load' AS label) TO '${pqSkip}' (FORMAT PARQUET)`
      );
    } finally {
      conn.closeSync?.();
      inst.closeSync?.();
    }

    const hiveProvider = new DuckDBProvider(rootDir);
    await hiveProvider.connect();
    try {
      const res = await hiveProvider.runQuery("SELECT id, label FROM data ORDER BY id", 10);
      assert.deepEqual(res.rows, [[1, "hive_ok"]]);

      // Grouped category chart with reserved alias & `$` column names
      await hiveProvider.runQuery(
        `CREATE TEMP TABLE grp_collide AS SELECT 'A' AS "_x", 'S1' AS "_ord", 10.0 AS "price$usd", 1 AS "_sort_y" UNION ALL SELECT 'B', 'S2', 20.0, 2`,
        1
      );
      const { runDuckDbChartQuery } = env.exports;
      const chartRes = await runDuckDbChartQuery({
        runner: (sql, maxRows) => hiveProvider.runQuery(sql, maxRows),
        source: { kind: "table", table: "grp_collide" },
        columns: [
          { name: "_x", type: "VARCHAR" },
          { name: "_ord", type: "VARCHAR" },
          { name: "price$usd", type: "DOUBLE" },
          { name: "_sort_y", type: "INTEGER" },
        ],
        request: {
          chartType: "bar",
          xCol: "_x",
          yCol: "price$usd",
          groupCol: "_ord",
          agg: "sum",
        },
      });
      assert.equal(chartRes.payload.kind, "category");
      assert.deepEqual(chartRes.payload.categories, ["B", "A"]);
    } finally {
      hiveProvider.dispose();
    }
  });

  it("computes distinct in-memory sparklines and summaries for duplicate column names by colIdx", () => {
    const columns = [
      { name: "EmployeeId", type: "INT" },
      { name: "Email", type: "VARCHAR" },
      { name: "EmployeeId", type: "INT" },
      { name: "Email", type: "VARCHAR" },
    ];
    const rows = [
      [2, "nancy@example", 1, "andrew@example"],
      [3, "jane@example", 2, "nancy@example"],
      [4, "margaret@example", 2, "nancy@example"],
      [5, "steve@example", 2, "nancy@example"],
      [6, "michael@example", 1, "andrew@example"],
      [7, "robert@example", 6, "michael@example"],
      [8, "laura@example", 6, "michael@example"],
    ];

    const sparklines = computeColumnSparklinesInMemory(rows, columns, {
      scope: "query",
      columnIndices: [0, 1, 2, 3],
    });
    assert.equal(sparklines.length, 4);
    assert.deepEqual(
      sparklines.map((s) => s.colIdx),
      [0, 1, 2, 3]
    );
    assert.equal(sparklines[0].min, "2");
    assert.equal(sparklines[0].max, "8");
    assert.equal(sparklines[0].distinctCount, 7);
    assert.equal(sparklines[2].min, "1");
    assert.equal(sparklines[2].max, "6");
    assert.equal(sparklines[2].distinctCount, 3);
    assert.equal(sparklines[1].distinctCount, 7);
    assert.equal(sparklines[3].distinctCount, 3);

    const sumFirst = computeColumnSummaryInMemory(rows, columns, "EmployeeId", {
      scope: "query",
      colIdx: 0,
    });
    const sumSecond = computeColumnSummaryInMemory(rows, columns, "EmployeeId", {
      scope: "query",
      colIdx: 2,
    });
    assert.ok(sumFirst && sumSecond);
    assert.equal(sumFirst.min, "2");
    assert.equal(sumFirst.max, "8");
    assert.equal(sumFirst.distinctCount, 7);
    assert.equal(sumSecond.min, "1");
    assert.equal(sumSecond.max, "6");
    assert.equal(sumSecond.distinctCount, 3);
  });
});
