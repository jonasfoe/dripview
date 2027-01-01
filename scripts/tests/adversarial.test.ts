import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
  AI_PRIVACY_NOTICE_KEY,
  ensureAiNoticeAcknowledged,
} from "../../src/aiNotice";
import { validateReadOnlySql } from "../../src/aiSqlGuard";
import {
  execAttachSource,
  execDiscoverSources,
  execGetActiveContext,
  execRunQuery,
} from "../../src/aiTools";
import { computeTableColumnSparklines } from "../../src/columnSparklines";
import { computeTableColumnSummary } from "../../src/columnSummary";
import { createProviderForUri } from "../../src/connectionResolver";
import { createCredentialInbox } from "../../src/credentialInboxCore";
import { buildDuckDbDiffPlan } from "../../src/duckdbDiff";
import {
  resolveDuckDBRemoteTlsConfig,
  verifyMysqlServerSupportsTls,
} from "../../src/duckdbExtensions";
import { DuckDBProvider } from "../../src/duckdbProvider";
import { escapeDuckDbGlobLiteral } from "../../src/folderDataset";
import {
  computeGitRelativePath,
  listGitRevisions,
  materializeGitFile,
  parseGitUri,
  sanitizeTempFileName,
} from "../../src/gitSupport";
import {
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
  resolveBrowserRemoteUrl,
} from "../../src/remoteDatasetUri";
import { runDuckDbChartQuery } from "../../src/shared/charts";
import {
  buildFilterPredicateSql,
  buildWhereClauseSql,
} from "../../src/shared/filters";
import { readXlsxSheetMetadata } from "../../src/xlsxSheets";
import {
  createMockContext,
  createMockWebview,
  loadTestEnv,
  writeStoredZip,
} from "./harness";

let env: Awaited<ReturnType<typeof loadTestEnv>>;

beforeAll(async () => {
  env = await loadTestEnv();
});

afterAll(() => {
  env?.dispose();
});

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T;
function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>
): Promise<T>;
function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => T | Promise<T>
): T | Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const result = fn(dir);
    if (result && typeof (result as PromiseLike<T>).then === "function") {
      return (result as Promise<T>).finally(() => {
        rmSync(dir, { recursive: true, force: true });
      });
    }
    rmSync(dir, { recursive: true, force: true });
    return result;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function writeCustomZip(
  outPath: string,
  entries: Array<{
    name: string;
    data: Buffer;
    method?: 0 | 8;
    spoofUncompressedSize?: number;
  }>
): void {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 0;
    const compressed =
      method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;
    const uncompressedSize =
      entry.spoofUncompressedSize ?? entry.data.byteLength;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

// =============================================================================
// 1. AI Read-Only SQL Guard & Tools (aiSqlGuard.ts, aiTools.ts, aiNotice.ts)
// =============================================================================

describe("Area 1: AI SQL guard, tools, and privacy notice", () => {
  test("DEFENSE: validateReadOnlySql blocks direct mutating, extension, secret, and multi-statement SQL", () => {
    const blocked = [
      "",
      "   -- comment only\n/* block */",
      ";",
      "INSERT INTO data VALUES (1)",
      "UPDATE data SET x = 1",
      "DELETE FROM data",
      "DROP TABLE data",
      "CREATE TABLE pwn (x INT)",
      "ALTER TABLE data ADD COLUMN y INT",
      "TRUNCATE TABLE data",
      "MERGE INTO data USING other ON true WHEN MATCHED THEN DELETE",
      "COPY (SELECT 1) TO '/tmp/pwn.csv'",
      "ATTACH '/tmp/other.duckdb' AS other",
      "DETACH other",
      "INSTALL httpfs",
      "LOAD httpfs",
      "EXPORT DATABASE '/tmp/out'",
      "IMPORT DATABASE '/tmp/in'",
      "CALL pragma_version()",
      "PRAGMA database_list",
      "VACUUM",
      "CHECKPOINT",
      "SET home_directory = '/tmp'",
      "USE other",
      "PREPARE q AS SELECT 1",
      "EXECUTE q",
      "PIVOT data ON a USING SUM(b)",
      "EXPLAIN DELETE FROM data",
      "EXPLAIN ANALYZE DROP TABLE data",
      "WITH x AS (DELETE FROM data RETURNING *) SELECT * FROM x",
      "SELECT 1; SELECT 2",
      "SELECT 1; DROP TABLE data",
      "SELECT getenv('HOME')",
      "SELECT * FROM duckdb_secrets()",
      "SELECT * FROM which_secret('s3://a', 's3')",
      "SELECT * FROM postgres_query('pg', 'SELECT 1')",
      "SELECT * FROM postgres_execute('pg', 'DROP TABLE x')",
      "SELECT * FROM mysql_query('my', 'SELECT 1')",
      "SELECT * FROM sqlite_query('sq', 'SELECT 1')",
      "SELECT 'unterminated",
      'SELECT "unterminated',
      "SELECT `unterminated",
      "SELECT /* unterminated /* nested */",
      "SELECT $tag$unterminated",
    ];

    for (const sql of blocked) {
      const res = validateReadOnlySql(sql);
      assert.equal(res.ok, false, `Expected guard to reject: ${sql}`);
    }

    const allowed = [
      "SELECT 1",
      "SELECT t.update, t.delete, t.copy FROM data t WHERE t.create = 'DROP TABLE x'",
      "WITH c AS (SELECT 1 AS a) SELECT * FROM c;",
      "EXPLAIN (FORMAT JSON) SELECT * FROM data",
      "SUMMARIZE data",
      "DESCRIBE data",
      "SHOW TABLES",
    ];
    for (const sql of allowed) {
      const res = validateReadOnlySql(sql);
      assert.equal(res.ok, true, `Expected guard to allow: ${sql}`);
    }
  });

  test("DEFENSE: AI privacy notice blocks all tools when declined, coalesces concurrent prompts, and recovers from errors", async () => {
    const ctx = createMockContext(env.mockVscode) as any;
    env.mockState.noticeDecision = undefined;
    env.mockState.noticePromptCount = 0;

    // Concurrent calls coalesce into a single prompt and all decline cleanly
    let releaseGate!: () => void;
    env.mockState.noticeGate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const p1 = execGetActiveContext(ctx);
    const p2 = execDiscoverSources(ctx);
    const p3 = execAttachSource(ctx, { kind: "dataFile", path: "/etc/hosts" });
    const p4 = execRunQuery(ctx, { sql: "SELECT 1" });
    releaseGate();
    env.mockState.noticeGate = null;

    const results = await Promise.all([p1, p2, p3, p4]);
    assert.equal(env.mockState.noticePromptCount, 1);
    for (const r of results) {
      assert.equal(r.ok, false);
      assert.match(String(r.error), /declined/i);
    }
    assert.equal(ctx.globalState.get(AI_PRIVACY_NOTICE_KEY, false), false);

    // Accepting persists acknowledgment and avoids reprompting
    env.mockState.noticeDecision = "Continue";
    const ok1 = await ensureAiNoticeAcknowledged(ctx);
    const ok2 = await ensureAiNoticeAcknowledged(ctx);
    assert.equal(ok1, true);
    assert.equal(ok2, true);
    assert.equal(env.mockState.noticePromptCount, 2);
  });

  test("DEFENSE: AI privacy notice prompt clearly warns about local DuckDB environment and configured database account permissions", async () => {
    const ctx = createMockContext(env.mockVscode) as any;
    const origShow = env.mockVscode.window.showInformationMessage;
    const shownMessages: string[] = [];
    env.mockVscode.window.showInformationMessage = async (
      message: string,
      ..._args: unknown[]
    ) => {
      shownMessages.push(message);
      return "Continue";
    };
    try {
      const accepted = await ensureAiNoticeAcknowledged(ctx);
      assert.equal(accepted, true);
      assert.equal(shownMessages.length, 1);
      assert.match(shownMessages[0], /local DuckDB environment/i);
      assert.match(shownMessages[0], /configured database account permissions/i);
      assert.match(shownMessages[0], /read-only SQL queries/i);
    } finally {
      env.mockVscode.window.showInformationMessage = origShow;
    }
  });

  test("DEFENSE: DuckDB conn.prepare() rejects E-escape backslash-quote multi-statement DDL smuggling through execRunQuery", async () => {
    const payload = "SELECT E'\\''; CREATE TABLE pwned_by_ai(x INT); -- '";

    await withTempDir("dv-adv-esql-", async (dir) => {
      const csvPath = join(dir, "safe.csv");
      writeFileSync(csvPath, "id\n1\n", "utf8");
      const mockCtx = createMockContext(env.mockVscode, [
        [AI_PRIVACY_NOTICE_KEY, true],
      ]) as any;
      const { webview, dispatch } = createMockWebview();
      const uri = env.mockVscode.Uri.file(csvPath);
      const { DripViewSession, sessionRegistry } = env.exports.ai;
      const session = new DripViewSession(mockCtx, webview, uri);
      const regEntry = {
        panel: { visible: true, active: true, reveal() {} },
        session,
      };
      sessionRegistry.register(uri, regEntry);
      try {
        await session.initialize();
        await dispatch({ type: "ready" });

        const runRes = await execRunQuery(mockCtx, { sql: payload });
        assert.equal(
          runRes.ok,
          false,
          "execRunQuery must reject E-string backslash-quote smuggling via conn.prepare()"
        );
        assert.match(
          String(runRes.error),
          /multiple statements/i,
          "DuckDB prepare() must reject multi-statement SQL"
        );
        const verifyRes = await execRunQuery(mockCtx, {
          sql: "SELECT COUNT(*) FROM information_schema.tables WHERE table_name = 'pwned_by_ai'",
        });
        assert.equal(verifyRes.ok, true);
        assert.equal(Number((verifyRes.previewRows as unknown[][])[0][0]), 0);
      } finally {
        sessionRegistry.unregister(uri, regEntry);
        session.dispose();
      }
    });
  });
});

// =============================================================================
// 2. SQL Quoting, Adversarial Identifiers/Paths, Charts, Filters, Diff & XLSX
// =============================================================================

describe("Area 2: SQL quoting, adversarial names/paths, charts, filters, diff, and XLSX/ZIP", () => {
  test("DEFENSE: DuckDBProvider, filters, summary, sparklines, and diff safely quote adversarial filenames, table names, column names, and filter values", async () => {
    await withTempDir("dv-adv-quote-", async (dir) => {
      // Adversarial filename with single quote, double quote (non-Windows), semicolon, SQL comment
      const trickyCsv = join(
        dir,
        process.platform === "win32"
          ? `o'reilly (test); -- end.csv`
          : `o'reilly "test"; -- end.csv`
      );
      const colQuote = `col"quote`;
      const colInject = `a; DROP TABLE data; --`;
      const colCollision = `__dv_status`;
      const colApos = `user's_val`;

      // Create DuckDB database with adversarial table & column names
      const trickyDb = join(dir, `db'quote; -- .duckdb`);
      const tableName = `tbl'1"2; -- /*x*/`;
      {
        const inst = await DuckDBInstance.create(trickyDb);
        const conn = await inst.connect();
        try {
          const qTbl = `"${tableName.replace(/"/g, '""')}"`;
          const q1 = `"${colQuote.replace(/"/g, '""')}"`;
          const q2 = `"${colInject.replace(/"/g, '""')}"`;
          const q3 = `"${colCollision.replace(/"/g, '""')}"`;
          const q4 = `"${colApos.replace(/"/g, '""')}"`;
          await conn.run(
            `CREATE TABLE ${qTbl} (${q1} INTEGER, ${q2} VARCHAR, ${q3} VARCHAR, ${q4} VARCHAR)`
          );
          await conn.run(
            `INSERT INTO ${qTbl} VALUES (1, 'ok''val', 'row1', '100%_\\test'), (2, 'other; DROP TABLE x; --', 'row2', 'plain')`
          );
        } finally {
          conn.disconnectSync();
          inst.closeSync();
        }
      }

      // 1. Single-file CSV with quotes/semicolons/comments
      writeFileSync(
        trickyCsv,
        `"${colQuote.replace(/"/g, '""')}","${colInject}"\n1,"hello'world"\n2,"a; DROP TABLE data; --"\n`,
        "utf8"
      );
      const csvProv = new DuckDBProvider(trickyCsv);
      try {
        await csvProv.connect();
        const schema = await csvProv.getSchema();
        assert.equal(schema.tables.length, 1);
        assert.equal(schema.tables[0].rowCount, 2);

        // Filtered query with SQL-injection value and LIKE wildcard/escape characters
        const filtered = await csvProv.getTableData(
          "data",
          0,
          colInject,
          "ASC",
          undefined,
          50,
          undefined,
          [
            {
              id: "f1",
              column: colInject,
              op: "contains",
              value: "'; DROP TABLE data; --",
              columnType: "VARCHAR",
            },
          ]
        );
        assert.equal(filtered.rows.length, 0);

        // Numeric filter rejects non-numeric SQL injection payload by quoting it as string
        const numPred = buildFilterPredicateSql({
          id: "f2",
          column: colQuote,
          op: "eq",
          value: "1 OR 1=1",
          columnType: "INTEGER",
        });
        assert.equal(numPred, `"col""quote" = '1 OR 1=1'`);

        // MySQL dialect escapes backslash, NUL, and single quote
        const mysqlWhere = buildWhereClauseSql(
          [
            {
              id: "f3",
              column: "col`backtick",
              op: "eq",
              value: "a\\'b\0; DROP TABLE x",
              columnType: "VARCHAR",
            },
          ],
          { dialect: "mysql" }
        );
        assert.equal(
          mysqlWhere,
          "WHERE `col``backtick` = 'a\\\\''b\\0; DROP TABLE x'"
        );
      } finally {
        csvProv.dispose();
      }

      // 2. DuckDB database with adversarial table & column names + summary + sparklines + diff
      const dbProv = new DuckDBProvider(trickyDb);
      try {
        await dbProv.connect();
        const schema = await dbProv.getSchema();
        assert.equal(schema.tables.length, 1);
        assert.equal(schema.tables[0].name, tableName);

        const data = await dbProv.getTableData(
          tableName,
          0,
          colQuote,
          "ASC",
          undefined,
          50,
          undefined,
          [
            {
              id: "f4",
              column: colApos,
              op: "contains",
              value: "100%_\\",
              columnType: "VARCHAR",
            },
          ]
        );
        assert.equal(data.rows.length, 1);
        assert.equal(data.rows[0][0], 1);

        // Summary and sparklines handle adversarial column & table names cleanly
        const summary = await computeTableColumnSummary({
          provider: dbProv,
          table: tableName,
          column: colInject,
          columnType: "VARCHAR",
          schemaTables: schema.tables,
        });
        assert.equal(summary.totalRows, 2);

        const sparklines = await computeTableColumnSparklines({
          provider: dbProv,
          table: tableName,
          columns: schema.tables[0].columns,
          schemaTables: schema.tables,
          totalRows: 2,
        });
        assert.equal(sparklines.length, 4);

        // Diff plan handles internal-name collision (__dv_status) & adversarial column names
        const qTbl = `"${tableName.replace(/"/g, '""')}"`;
        const plan = buildDuckDbDiffPlan({
          leftRel: qTbl,
          rightRel: qTbl,
          leftCols: schema.tables[0].columns,
          rightCols: schema.tables[0].columns,
          keyColumns: [colQuote],
        });
        const sumRes = await dbProv.runQuery(plan.summarySql, 1);
        assert.equal(Number(sumRes.rows[0][3]), 2); // 2 unchanged rows
      } finally {
        dbProv.dispose();
      }
    });
  });

  test("DEFENSE: escapeDuckDbGlobLiteral escapes all DuckDB glob metacharacters", () => {
    assert.equal(
      escapeDuckDbGlobLiteral("/data/dir[1]/file*?.parquet"),
      "/data/dir[[]1[]]/file[*][?].parquet"
    );
  });

  test("DEFENSE: readXlsxSheetMetadata resists XXE, Billion Laughs entity expansion, deflate zip bombs, malformed ZIPs, and weird sheet names", () => {
    withTempDir("dv-adv-xlsx-", (dir) => {
      // 1. XXE + Billion Laughs + adversarial sheet names
      const xxePath = join(dir, "xxe.xlsx");
      const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
]>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Users&apos; OR &apos;1&apos;=&apos;1" sheetId="1" r:id="rId1"/>
    <sheet name="XXE_&xxe;_&lol3;" sheetId="2" r:id="rId2"/>
    <sheet name="Sheet &quot;Q&quot;; DROP TABLE x; --" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>`;
      const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Target="worksheets/sheet3.xml"/>
</Relationships>`;
      const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A2"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;_col</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>&lol3;</t></is></c></row>
  </sheetData>
</worksheet>`;

      writeStoredZip(xxePath, [
        ["xl/workbook.xml", workbookXml],
        ["xl/_rels/workbook.xml.rels", relsXml],
        ["xl/worksheets/sheet1.xml", sheetXml],
        ["xl/worksheets/sheet2.xml", sheetXml],
        ["xl/worksheets/sheet3.xml", sheetXml],
      ]);

      const meta = readXlsxSheetMetadata(xxePath);
      assert.equal(meta.length, 3);
      assert.equal(meta[0].name, "Users' OR '1'='1");
      // Custom entities must NOT be expanded (no /etc/passwd leak, no exponential expansion)
      assert.equal(meta[1].name, "XXE_&xxe;_&lol3;");
      assert.equal(meta[2].name, 'Sheet "Q"; DROP TABLE x; --');
      assert.equal(meta[0].columns[0]?.name, "&xxe;_col");

      // 2. Deflate zip bomb (20 MB of zeros compressed to ~20 KB, with spoofed small uncompressedSize)
      const bombPath = join(dir, "bomb.xlsx");
      const bombPayload = Buffer.alloc(20 * 1024 * 1024, 0x20);
      writeCustomZip(bombPath, [
        {
          name: "xl/workbook.xml",
          data: Buffer.from(
            '<workbook><sheets><sheet name="Bomb" sheetId="1" r:id="rId1"/></sheets></workbook>',
            "utf8"
          ),
          method: 0,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: Buffer.from(
            '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            "utf8"
          ),
          method: 0,
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: bombPayload,
          method: 8,
          spoofUncompressedSize: 100, // Spoof small header to test inflate maxOutputLength guard
        },
      ]);
      const bombMeta = readXlsxSheetMetadata(bombPath);
      // Should survive cleanly without crashing or inflating 20MB (sheet parse fails safely -> estimatedRows = -1)
      assert.equal(bombMeta.length, 1);
      assert.equal(bombMeta[0].name, "Bomb");
      assert.equal(bombMeta[0].estimatedRows, -1);

      // 3. Truncated / garbage files return [] cleanly
      const badPath = join(dir, "corrupt.xlsx");
      writeFileSync(badPath, Buffer.from("PK\x03\x04truncated"));
      assert.deepEqual(readXlsxSheetMetadata(badPath), []);
    });
  });

  test("DEFENSE: runDuckDbChartQuery validates dateGranularity against allowlist before DATE_TRUNC SQL", async () => {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          "CREATE TABLE events (ts TIMESTAMP, val DOUBLE); INSERT INTO events VALUES ('2025-01-01 00:00:00', 10), ('2025-01-02 00:00:00', 20);"
        );
        const runner = async (sql: string) => {
          const reader = await conn.runAndReadAll(sql);
          return {
            columns: [],
            rows: reader.getRows(),
          };
        };

        // Crafted dateGranularity breaks out of DATE_TRUNC('<gran>', ...) and executes an injected SQL subquery
        const sqlInjectionGran =
          "' || CASE WHEN (SELECT COUNT(*) FROM duckdb_secrets()) >= 0 THEN 'year' ELSE 'day' END || '";

        await assert.rejects(
          () =>
            runDuckDbChartQuery({
              runner,
              source: { kind: "table", table: "events" },
              columns: [
                { name: "ts", type: "TIMESTAMP" },
                { name: "val", type: "DOUBLE" },
              ],
              request: {
                chartType: "line",
                xCol: "ts",
                yCol: "val",
                agg: "sum",
                dateGranularity: sqlInjectionGran as any,
              },
            }),
          /invalid|granularity/i,
          "runDuckDbChartQuery must reject invalid dateGranularity values instead of interpolating them into SQL"
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
  });

  test("DEFENSE: DuckDBProvider / SingleFileAdapter escapes DuckDB glob characters ([], *, ?) in literal local file paths", async () => {
      await withTempDir("dv-adv-glob-", async (dir) => {
        const realCsv = join(dir, "report[1].csv");
        const decoyCsv = join(dir, "report1.csv");
        writeFileSync(realCsv, "source,val\nreal_bracket_file,42\n", "utf8");
        writeFileSync(decoyCsv, "source,val\ndecoy_file,999\n", "utf8");

        const provider = new DuckDBProvider(realCsv);
        try {
          await provider.connect();
          const data = await provider.getTableData("data", 0);
          // Expected: reads real_bracket_file (42) from report[1].csv, NOT decoy_file (999) from report1.csv!
          assert.equal(data.rows[0]?.[0], "real_bracket_file");
          assert.equal(Number(data.rows[0]?.[1]), 42);
        } finally {
          provider.dispose();
        }
      });
  });

  test("DEFENSE: readXlsxSheetMetadata enforces maxUncompressedBytes for stored ZIP entries even with spoofed uncompressedSize", () => {
      withTempDir("dv-adv-xlsx-stored-", (dir) => {
        const spoofPath = join(dir, "spoof-styles.xlsx");
        // Build a stored xl/styles.xml larger than MAX_STYLES_UNCOMPRESSED_BYTES (4 MB)
        // with a custom date format at xf index 0, but spoof uncompressedSize = 10 in ZIP CD.
        const pad = " ".repeat(4 * 1024 * 1024 + 1024);
        const stylesXml =
          `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>` +
          `<cellXfs><xf numFmtId="164"/></cellXfs><!--${pad}--></styleSheet>`;
        const sheetXml =
          `<worksheet><dimension ref="A1:A2"/><sheetData>` +
          `<row r="1"><c r="A1" t="inlineStr"><is><t>dt</t></is></c></row>` +
          `<row r="2"><c r="A2" s="0"><v>45000</v></c></row>` +
          `</sheetData></worksheet>`;

        writeCustomZip(spoofPath, [
          {
            name: "xl/workbook.xml",
            data: Buffer.from(
              '<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>',
              "utf8"
            ),
            method: 0,
          },
          {
            name: "xl/_rels/workbook.xml.rels",
            data: Buffer.from(
              '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
              "utf8"
            ),
            method: 0,
          },
          {
            name: "xl/styles.xml",
            data: Buffer.from(stylesXml, "utf8"),
            method: 0,
            spoofUncompressedSize: 10,
          },
          {
            name: "xl/worksheets/sheet1.xml",
            data: Buffer.from(sheetXml, "utf8"),
            method: 0,
          },
        ]);

        const meta = readXlsxSheetMetadata(spoofPath);
        assert.equal(meta.length, 1);
        // Because styles.xml exceeds 4 MB, it MUST be rejected so column type stays DOUBLE (not DATE from styles.xml)
        assert.equal(
          meta[0].columns[0]?.type,
          "DOUBLE",
          "Oversized stored xl/styles.xml must not bypass MAX_STYLES_UNCOMPRESSED_BYTES via spoofed uncompressedSize"
        );
      });
  });

  test("DEFENSE: DuckDBProvider.getTableData clamps negative and NaN page/pageSize values", async () => {
      await withTempDir("dv-adv-page-", async (dir) => {
        const csvPath = join(dir, "rows.csv");
        writeFileSync(csvPath, "id\n1\n2\n", "utf8");
        const provider = new DuckDBProvider(csvPath);
        try {
          await provider.connect();
          const resNeg = await provider.getTableData("data", -1);
          assert.equal(resNeg.rows.length, 2);
          const resNan = await provider.getTableData("data", Number.NaN);
          assert.equal(resNan.rows.length, 2);
        } finally {
          provider.dispose();
        }
      });
  });
});

// =============================================================================
// 3. Git Diff, Remote URIs, TLS Fail-Closed Policy & Credential Inbox
// =============================================================================

describe("Area 3: Git support, remote dataset URIs, TLS fail-closed, and credential inbox", () => {
  test("DEFENSE: gitSupport blocks option injection in refs, handles dash-prefixed filenames safely, and rejects out-of-repo paths", async () => {
    await withTempDir("dv-adv-git-", async (rootDir) => {
      const repoDir = join(rootDir, "repo");
      const outsideDir = join(rootDir, "outside");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });

      const normalCsv = join(repoDir, "data.csv");
      const dashCsv = join(repoDir, "--weird.csv");
      const outsideCsv = join(outsideDir, "secret.csv");
      writeFileSync(normalCsv, "id\n1\n", "utf8");
      writeFileSync(dashCsv, "id\n99\n", "utf8");
      writeFileSync(outsideCsv, "id\n0\n", "utf8");

      execFileSync("git", ["add", "--", "data.csv", "--weird.csv"], {
        cwd: repoDir,
      });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      // 1. Option/argument injection via ref strings must be rejected
      const pwnOut = join(rootDir, "pwned-by-git");
      for (const evilRef of [
        `--output=${pwnOut}`,
        "-c",
        "--format=raw",
        "HEAD\n--output=/tmp/pwn",
        "HEAD\r--output=/tmp/pwn",
        "HEAD\0--output=/tmp/pwn",
      ]) {
        await assert.rejects(
          () => materializeGitFile(normalCsv, evilRef),
          /Invalid Git revision/
        );
      }
      assert.equal(existsSync(pwnOut), false);

      // 2. Dash-prefixed filename inside repo works cleanly in materializeGitFile & listGitRevisions
      const mat = await materializeGitFile(dashCsv, "HEAD");
      try {
        assert.equal(readFileSync(mat.filePath, "utf8"), "id\n99\n");
      } finally {
        mat.cleanup();
      }
      const revs = await listGitRevisions(dashCsv);
      assert.ok(revs.some((r) => r.ref === "HEAD"));

      // 3. Out-of-repo and traversal paths rejected by computeGitRelativePath
      assert.throws(
        () => computeGitRelativePath(repoDir, outsideCsv),
        /outside Git repository/
      );
      assert.throws(
        () => computeGitRelativePath(repoDir, join(repoDir, "../outside/secret.csv")),
        /outside Git repository/
      );

      // 4. Temp file name sanitization & malformed git URI query handling
      assert.equal(sanitizeTempFileName("../../evil.csv"), "evil.csv");
      assert.equal(sanitizeTempFileName(".."), "data");
      assert.equal(sanitizeTempFileName("a\0b.csv"), "ab.csv");
      const parsedNull = parseGitUri({
        scheme: "git",
        path: normalCsv,
        query: "null",
      });
      assert.equal(parsedNull?.ref, "HEAD");
      const parsedBadPct = parseGitUri({
        scheme: "git",
        path: normalCsv,
        query: "%E0%A4%A",
      });
      assert.equal(parsedBadPct?.ref, "HEAD");
    });
  });

  test("DEFENSE: remoteDatasetUri rejects unsupported schemes, survives malformed percent-encoding, and blocks md:/glob in browser resolution", () => {
    for (const bad of [
      "",
      "   ",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://example.com/a.csv",
      "data:text/csv,a,b",
      "dripdb://mysql/conn-1",
    ]) {
      assert.equal(isRemoteDatasetUri(bad), false);
      assert.throws(() => parseRemoteDatasetUri(bad));
    }

    // Malformed percent-encoding must not crash parseRemoteDatasetUri
    const badPct = parseRemoteDatasetUri(
      "https://example.com/path/bad%ZZfile%E0%A4%A.parquet"
    );
    assert.equal(badPct.fileName, "bad%ZZfile%E0%A4%A.parquet");

    // Browser resolver rejects md:, r2://, and globs
    assert.equal(resolveBrowserRemoteUrl(parseRemoteDatasetUri("md:db")).ok, false);
    assert.equal(
      resolveBrowserRemoteUrl(parseRemoteDatasetUri("r2://b/a.parquet")).ok,
      false
    );
    assert.equal(
      resolveBrowserRemoteUrl(parseRemoteDatasetUri("s3://b/dir/*.parquet")).ok,
      false
    );
  });

  test("DEFENSE: TLS fail-closed policy blocks pin-cert, MySQL require, unknown modes, and non-TLS MySQL handshakes", async () => {
    // 1. Unknown/invalid TLS modes must NEVER allow native fallback
    for (const badSsl of ["", "prefer", "verify-ca", "allow", "off", "bogus"]) {
      for (const dialect of ["mysql", "postgres"] as const) {
        const res = resolveDuckDBRemoteTlsConfig({ dialect, ssl: badSsl });
        assert.equal(res.supported, false);
        assert.equal(res.allowNativeFallback, false);
      }
    }

    // 2. pin-cert (both dialects) and MySQL require refuse DuckDB downgrade
    assert.equal(
      resolveDuckDBRemoteTlsConfig({ dialect: "postgres", ssl: "pin-cert" })
        .supported,
      false
    );
    assert.equal(
      resolveDuckDBRemoteTlsConfig({ dialect: "mysql", ssl: "pin-cert" })
        .supported,
      false
    );
    assert.equal(
      resolveDuckDBRemoteTlsConfig({ dialect: "mysql", ssl: "require" })
        .supported,
      false
    );

    // 3. DuckDBProvider.forRemote fails closed before network on unsupported modes
    const badProvider = DuckDBProvider.forRemote({
      ...env.mockParams,
      dialect: "mysql",
      ssl: "require",
    });
    try {
      await assert.rejects(
        () => badProvider.connect(),
        /cannot enforce strict CA and hostname verification/i
      );
    } finally {
      badProvider.dispose();
    }

    const unknownProvider = DuckDBProvider.forRemote({
      ...env.mockParams,
      dialect: "postgres",
      ssl: "prefer" as any,
    });
    try {
      await assert.rejects(
        () => unknownProvider.connect(),
        /Unsupported TLS mode/i
      );
    } finally {
      unknownProvider.dispose();
    }

    // 4. verifyMysqlServerSupportsTls rejects non-TLS greeting (CLIENT_SSL = 0) and malformed packets
    const buildGreetingNoSsl = () => {
      const payload = Buffer.concat([
        Buffer.from([10]),
        Buffer.from("8.0.36\0"),
        Buffer.alloc(4),
        Buffer.alloc(8, 0x41),
        Buffer.from([0x00]),
        Buffer.from([0x00, 0x02]), // capLow without 0x0800 (CLIENT_SSL)
      ]);
      const hdr = Buffer.alloc(4);
      hdr.writeUIntLE(payload.length, 0, 3);
      return Buffer.concat([hdr, payload]);
    };

    const server = net.createServer((sock) => {
      sock.end(buildGreetingNoSsl());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      await assert.rejects(
        () => verifyMysqlServerSupportsTls("127.0.0.1", port, 2000),
        /does not support it/i
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("DEFENSE: credentialInboxCore (shared-core) enforces CSPRNG IDs, single-use replay protection, cancel/expiry, and prototype-key safety", async () => {
    const inbox = createCredentialInbox<{ password: string }>();

    // Prototype/object-property keys and invalid types must be rejected
    assert.equal(inbox.receiveConnectionParams("__proto__", { password: "x" }), false);
    assert.equal(inbox.receiveConnectionParams("constructor", { password: "x" }), false);
    assert.equal(inbox.receiveConnectionParams("toString", { password: "x" }), false);
    assert.equal(inbox.receiveConnectionParams("", { password: "x" }), false);
    assert.equal(
      inbox.receiveConnectionParams(null as any, { password: "x" }),
      false
    );
    assert.equal(inbox.receiveConnectionParams("abc", null as any), false);

    // Single-use delivery & replay rejection
    const req1 = inbox.createCredentialRequest(2000);
    const req2 = inbox.createCredentialRequest(2000);
    assert.match(req1.requestId, /^[0-9a-f]{32}$/);
    assert.notEqual(req1.requestId, req2.requestId);

    assert.equal(
      inbox.receiveConnectionParams(req1.requestId, { password: "p1" }),
      true
    );
    // Replay on same requestId must fail
    assert.equal(
      inbox.receiveConnectionParams(req1.requestId, { password: "p1-replay" }),
      false
    );
    assert.deepEqual(await req1.promise, { password: "p1" });

    // Cancelled request rejects subsequent delivery
    req2.cancel();
    assert.equal(
      inbox.receiveConnectionParams(req2.requestId, { password: "late" }),
      false
    );
    assert.equal(await req2.promise, null);

    // Expired request rejects subsequent delivery
    const req3 = inbox.createCredentialRequest(15);
    assert.equal(await req3.promise, null);
    assert.equal(
      inbox.receiveConnectionParams(req3.requestId, { password: "expired" }),
      false
    );
  });

  test("DEFENSE: parseRemoteDatasetUri and createProviderForUri redact credentials and tokens from displayLabel, sourceTooltip, tableName, and error messages", async () => {
      // 1. MotherDuck URI with embedded token must not leak token in displayLabel or tableName
      const mdSecret = "eyJSECRET_MD_TOKEN_987654321";
      const parsedMd = parseRemoteDatasetUri(
        `md:sample_data?motherduck_token=${mdSecret}`
      );
      assert.equal(
        parsedMd.displayLabel.includes(mdSecret),
        false,
        "MotherDuck displayLabel must not leak motherduck_token"
      );
      assert.equal(
        parsedMd.tableName.includes(mdSecret),
        false,
        "MotherDuck tableName must not leak motherduck_token"
      );

      // 2. Glob URL with userinfo credentials must not leak password in displayLabel
      const userPass = "SuperSecretPass999";
      const parsedGlob = parseRemoteDatasetUri(
        `https://alice:${userPass}@example.com/*.parquet`
      );
      assert.equal(
        parsedGlob.displayLabel.includes(userPass),
        false,
        "Glob displayLabel must not leak URL password"
      );

      // 3. createProviderForUri sourceTooltip must strip userinfo credentials and presigned query secrets
      const presignedSig = "TOPSECRET_AMZ_SIG_ABCDEF";
      const provider = await createProviderForUri(
        env.mockVscode.Uri.parse(
          `https://alice:${userPass}@example.com/data.parquet?X-Amz-Signature=${presignedSig}`
        ) as any
      );
      try {
        assert.equal(
          provider.sourceTooltip.includes(userPass),
          false,
          "sourceTooltip must redact URL userinfo password"
        );
        assert.equal(
          provider.sourceTooltip.includes(presignedSig),
          false,
          "sourceTooltip must redact presigned query parameters"
        );
      } finally {
        provider.dispose();
      }

      // 4. Error message for invalid directory URI must not echo credentials
      assert.throws(
        () =>
          parseRemoteDatasetUri(
            `https://alice:${userPass}@example.com/some-dir/`
          ),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          return !msg.includes(userPass);
        }
      );
  });

  test("DEFENSE: resolveBrowserRemoteUrl blocks SSRF host override via s3:// bucket injection and path traversal in gs:// and hf:// URIs (and parseRemoteDatasetUri rejects pathless hosts)", () => {
      // 1. s3:// bucket injection hijacking resolved URL hostname
      for (const evilS3 of [
        "s3://evil.com#@legit/data.parquet",
        "s3://169.254.169.254?x/latest/meta-data",
        "s3://evil.com:8443?/secret.parquet",
      ]) {
        let parsed;
        try {
          parsed = parseRemoteDatasetUri(evilS3);
        } catch {
          continue;
        }
        const res = resolveBrowserRemoteUrl(parsed);
        if (res.ok) {
          const host = new URL(res.url).hostname;
          assert.ok(
            host.endsWith(".s3.amazonaws.com"),
            `Resolved S3 URL must stay on *.s3.amazonaws.com, got host '${host}' for '${evilS3}'`
          );
        }
      }

      // 1b. Direct resolveBrowserRemoteUrl rejects invalid bucket names even if pre-parsed
      for (const badBucket of [
        "evil.com:8443",
        "evil.com#frag",
        "evil.com?q",
        "user@evil.com",
        "a..b",
        "bad bucket",
      ]) {
        const directRes = resolveBrowserRemoteUrl({
          raw: `s3://${badBucket}/a.parquet`,
          scheme: "s3",
          normalizedUri: `s3://${badBucket}/a.parquet`,
          displayLabel: "a.parquet",
          tableName: "a",
          fileName: "a.parquet",
          isGlob: false,
          isMotherDuck: false,
        });
        assert.equal(
          directRes.ok,
          false,
          `Expected resolveBrowserRemoteUrl to reject invalid S3 bucket '${badBucket}'`
        );
      }

      // 2. gs:// path traversal out of bucket
      const gsRes = resolveBrowserRemoteUrl(
        parseRemoteDatasetUri("gs://../other-api/secret.parquet")
      );
      assert.equal(
        gsRes.ok,
        false,
        "gs:// must reject '..' bucket path traversal"
      );

      // 3. hf:// path traversal out of /datasets/<owner>/<repo>/resolve/
      const hfRes = resolveBrowserRemoteUrl(
        parseRemoteDatasetUri(
          "hf://datasets/org/repo/../../../../api/whoami-v2"
        )
      );
      assert.equal(
        hfRes.ok,
        false,
        "hf:// must reject '..' path traversal segments"
      );

      // 4. Pathless host/bucket URI must be rejected by parseRemoteDatasetUri
      assert.throws(
        () => parseRemoteDatasetUri("https://example.com"),
        /path|file/i
      );
      assert.throws(
        () => parseRemoteDatasetUri("s3://just-a-bucket"),
        /path|file/i
      );
  });

  test("DEFENSE: AutoRemoteProvider.reconnect rethrows fail-closed unknown TLS mode errors instead of falling back to RemoteDbProvider", async () => {
      const prevMode = env.mockState.remoteEngine;
      const origSsl = env.mockParams.ssl;
      const origDialect = env.mockParams.dialect;

      env.mockState.remoteEngine = "auto";
      env.mockState.allowCredentialDelivery = true;
      // Initial connection params use valid Postgres strict TLS so AutoRemoteProvider is created
      env.mockParams.dialect = "postgres";
      env.mockParams.ssl = "require";

      const provider = await createProviderForUri(
        env.mockVscode.Uri.parse("dripdb://postgres/conn-1") as any
      );
      try {
        // Simulate refreshed credentials carrying an unrecognized TLS mode (allowNativeFallback: false)
        env.mockParams.ssl = "bogus-unrecognized-tls-mode";

        // Must fail closed (reject with Unsupported TLS mode) instead of silently falling back to RemoteDbProvider!
        await assert.rejects(
          () => provider.reconnect(),
          /Unsupported TLS mode/i
        );
      } finally {
        provider.dispose();
        env.mockParams.ssl = origSsl;
        env.mockParams.dialect = origDialect;
        env.mockState.remoteEngine = prevMode;
      }
  });
});
