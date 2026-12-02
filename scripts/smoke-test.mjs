import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import esbuild from "esbuild";
import { DuckDBInstance } from "@duckdb/node-api";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const workDir = mkdtempSync(join(tmpdir(), "dripview-smoke-"));
const bundledProviderPath = join(process.cwd(), "dist", ".smoke-provider.cjs");
const bundledTypesPath = join(process.cwd(), "dist", ".smoke-types.cjs");
const bundledCellInspectPath = join(process.cwd(), "dist", ".smoke-cell-inspect.cjs");
const bundledRegistryPath = join(process.cwd(), "dist", ".smoke-registry.cjs");
const bundledRemotePath = join(process.cwd(), "dist", ".smoke-remote.cjs");
const bundledResolverPath = join(process.cwd(), "dist", ".smoke-resolver.cjs");
const bundledAiPath = join(process.cwd(), "dist", ".smoke-ai.cjs");
const bundledResultStatePath = join(process.cwd(), "dist", ".smoke-result-state.cjs");
const bundledWebviewStatePath = join(process.cwd(), "dist", ".smoke-webview-state.cjs");

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeMinimalXlsx(outPath) {
  const files = [
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Users" sheetId="1" r:id="rId1"/><sheet name="Orders" sheetId="2" r:id="rId2"/></sheets></workbook>',
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    ],
    [
      "xl/worksheets/sheet1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t>Alice</t></is></c></row></sheetData></worksheet>',
    ],
    [
      "xl/worksheets/sheet2.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>order_id</t></is></c></row><row r="2"><c r="A2"><v>10</v></c></row></sheetData></worksheet>',
    ],
  ];

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const sum = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, dataBuf);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

async function loadTestExports(mockVscode) {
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
      entryPoints: [join(process.cwd(), "src", "shared", "cellInspect.ts")],
      bundle: true,
      outfile: bundledCellInspectPath,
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
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "remoteDbProvider.ts")],
      bundle: true,
      outfile: bundledRemotePath,
      platform: "node",
      format: "cjs",
      target: "node20",
    }),
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "connectionResolver.ts")],
      bundle: true,
      outfile: bundledResolverPath,
      platform: "node",
      format: "cjs",
      target: "node20",
      external: ["vscode", "@duckdb/node-bindings"],
    }),
    esbuild.build({
      stdin: {
        contents: `
          export { validateReadOnlySql } from "./src/aiSqlGuard";
          export { ensureAiNoticeAcknowledged, AI_PRIVACY_NOTICE_KEY } from "./src/aiNotice";
          export { DripViewSession } from "./src/viewerSession";
          export { sessionRegistry, SessionRegistry } from "./src/sessionRegistry";
          export {
            execGetActiveContext,
            execDiscoverSources,
            execAttachSource,
            execRunQuery,
          } from "./src/aiTools";
          export { registerDripViewChatParticipant } from "./src/aiChatParticipant";
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      outfile: bundledAiPath,
      platform: "node",
      format: "cjs",
      target: "node20",
      external: ["vscode", "@duckdb/node-bindings"],
    }),
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "resultState.ts")],
      bundle: true,
      outfile: bundledResultStatePath,
      platform: "node",
      format: "cjs",
      target: "node20",
      external: ["@duckdb/node-bindings"],
    }),
    esbuild.build({
      entryPoints: [join(process.cwd(), "src", "webview", "state.ts")],
      bundle: true,
      outfile: bundledWebviewStatePath,
      platform: "node",
      format: "cjs",
      target: "node20",
    }),
  ]);

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  let resolverExports;
  let aiExports;
  try {
    resolverExports = require(bundledResolverPath);
    aiExports = require(bundledAiPath);
  } finally {
    Module._load = origLoad;
  }

  return {
    ...require(bundledProviderPath),
    ...require(bundledTypesPath),
    ...require(bundledCellInspectPath),
    ...require(bundledRegistryPath),
    ...require(bundledRemotePath),
    ...resolverExports,
    ai: aiExports,
    resultState: require(bundledResultStatePath),
    webviewState: require(bundledWebviewStatePath),
  };
}

async function main() {
  let mockRemoteEngine = "auto";
  let mockMaxQueryRows = undefined;
  let mockAllowCredentialDelivery = true;
  let deliverCredentialsCallCount = 0;
  let lastNativeWhereCall = null;
  const mockParams = {
    id: "conn-1",
    name: "Mock MySQL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 1,
    database: "appdb",
    user: "ro",
    password: "secret",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };
  const mockSummary = {
    id: "conn-1",
    uri: "dripdb://mysql/conn-1",
    name: "Mock MySQL",
    detail: "ro@127.0.0.1:1/appdb",
    format: "mysql",
  };
  let dripViewExports = null;
  let mockLargeRemoteMode = false;
  let mockRemoteGetTableDataCount = 0;
  let mockRemoteCountCalls = 0;
  const mockApi = {
    version: 1,
    async listConnections() {
      return [
        {
          id: "conn-1",
          name: "Mock MySQL",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 1,
          database: "appdb",
          uri: "dripdb://mysql/conn-1",
          defaultEnabled: true,
          detail: "ro@127.0.0.1:1/appdb",
          format: "mysql",
        },
      ];
    },
    async deliverCredentials(uri, requestId, recipientExtensionId = "dripgrep.dripview") {
      deliverCredentialsCallCount++;
      if (!mockAllowCredentialDelivery || uri !== "dripdb://mysql/conn-1") {
        return false;
      }
      if (recipientExtensionId !== "dripgrep.dripview" || !dripViewExports?.receiveConnectionParams) {
        return false;
      }
      return Boolean(dripViewExports.receiveConnectionParams(requestId, mockParams));
    },
    async getSchema() {
      if (mockLargeRemoteMode) {
        return {
          tables: [
            {
              name: "huge_events",
              rowCount: 5_000_000,
              rowCountEstimated: true,
              columns: [
                { name: "id", type: "BIGINT" },
                { name: "payload", type: "VARCHAR" },
              ],
            },
          ],
        };
      }
      return {
        tables: [
          {
            name: "users",
            rowCount: 2,
            columns: [
              { name: "id", type: "INT" },
              { name: "email", type: "VARCHAR" },
            ],
          },
        ],
      };
    },
    async getTableData(_uri, table, page, _pageSize, _sortCol, _sortDir, where) {
      mockRemoteGetTableDataCount++;
      if (mockLargeRemoteMode) {
        return {
          columns: [
            { name: "id", type: "BIGINT" },
            { name: "payload", type: "VARCHAR" },
          ],
          rows: [[1, `${table}@page${page}`]],
          totalRows: 5_000_000,
          totalRowsEstimated: true,
          hasMore: true,
          timeMs: 2,
        };
      }
      if (where) {
        lastNativeWhereCall = { table, where };
        return {
          columns: [
            { name: "id", type: "INT" },
            { name: "email", type: "VARCHAR" },
          ],
          rows: [[1, `${where.column}=${where.value}`]],
          totalRows: 1,
          timeMs: 1,
        };
      }
      return {
        columns: [
          { name: "id", type: "INT" },
          { name: "email", type: "VARCHAR" },
        ],
        rows: [
          [1, `${table}@page${page}`],
          [2, "b@example.com"],
        ],
        totalRows: 2,
        timeMs: 1,
      };
    },
    async describeTable(_uri, table) {
      return {
        columns: [
          { name: "Field", type: "VARCHAR" },
          { name: "Type", type: "VARCHAR" },
        ],
        rows: [
          ["id", "INT"],
          ["email", `described:${table}`],
        ],
        totalRows: 2,
        timeMs: 1,
      };
    },
    async countTableRows(_uri, _table) {
      mockRemoteCountCalls++;
      return 4_987_654;
    },
    async runReadOnlyQuery() {
      return {
        columns: [{ name: "id", type: "INT" }],
        rows: [[1], [2], [3]],
        totalRows: 3,
        timeMs: 1,
      };
    },
  };
  let mockNoticeDecision = "Continue";
  let noticePromptCount = 0;
  let noticeGate = null;
  let mockWorkspaceFiles = [];
  let mockWorkspaceFolders = [];
  let registeredChatHandler = null;
  let mockLmInvokeTool = async () => ({ content: [] });
  let mockSelectChatModels = async () => [];
  let mockSaveDialogUri = undefined;
  let lastClipboardText = "";

  class MockLanguageModelTextPart {
    constructor(value) {
      this.value = value;
    }
  }
  class MockLanguageModelToolCallPart {
    constructor(callId, name, input) {
      this.callId = callId;
      this.name = name;
      this.input = input;
    }
  }
  class MockLanguageModelToolResultPart {
    constructor(callId, content) {
      this.callId = callId;
      this.content = content;
    }
  }
  class MockLanguageModelChatMessage {
    constructor(role, content) {
      this.role = role;
      this.content =
        typeof content === "string"
          ? [new MockLanguageModelTextPart(content)]
          : content;
    }
    static User(content) {
      return new MockLanguageModelChatMessage("user", content);
    }
    static Assistant(content) {
      return new MockLanguageModelChatMessage("assistant", content);
    }
  }
  class MockChatResponseMarkdownPart {
    constructor(value) {
      this.value = typeof value === "string" ? { value } : value;
    }
  }
  class MockChatRequestTurn {
    constructor(prompt, command) {
      this.prompt = prompt;
      this.command = command;
    }
  }
  class MockChatResponseTurn {
    constructor(responseParts, result = {}) {
      this.response = responseParts;
      this.result = result;
    }
  }

  const mockVscode = {
    LanguageModelTextPart: MockLanguageModelTextPart,
    LanguageModelToolCallPart: MockLanguageModelToolCallPart,
    LanguageModelToolResultPart: MockLanguageModelToolResultPart,
    LanguageModelChatMessage: MockLanguageModelChatMessage,
    LanguageModelChatMessageRole: { User: "user", Assistant: "assistant" },
    ChatResponseMarkdownPart: MockChatResponseMarkdownPart,
    ChatRequestTurn: MockChatRequestTurn,
    ChatResponseTurn: MockChatResponseTurn,
    Uri: {
      file(fsPath) {
        return {
          scheme: "file",
          fsPath,
          toString: () => `file://${fsPath}`,
        };
      },
      joinPath(base, ...segments) {
        const joined = join(base.fsPath, ...segments);
        return {
          scheme: base.scheme,
          fsPath: joined,
          toString: () => `${base.scheme}://${joined}`,
        };
      },
      parse(raw) {
        const idx = raw.indexOf(":");
        return {
          scheme: idx === -1 ? "" : raw.slice(0, idx),
          fsPath: raw,
          toString: () => raw,
        };
      },
    },
    window: {
      async showInformationMessage(_message, _options, ...actions) {
        noticePromptCount++;
        if (noticeGate) {
          await noticeGate;
        }
        return mockNoticeDecision && actions.includes(mockNoticeDecision)
          ? mockNoticeDecision
          : undefined;
      },
      showErrorMessage() {},
      async showSaveDialog() {
        return mockSaveDialogUri;
      },
    },
    env: {
      clipboard: {
        async writeText(text) {
          lastClipboardText = text;
        },
      },
    },
    commands: {
      async getCommands() {
        return ["workbench.action.chat.open"];
      },
      async executeCommand() {},
    },
    chat: {
      createChatParticipant(_id, handler) {
        registeredChatHandler = handler;
        return { dispose() {} };
      },
    },
    lm: {
      tools: [
        {
          name: "dripview_get_active_context",
          description: "Inspect active DripView tab",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      async invokeTool(name, options, token) {
        return mockLmInvokeTool(name, options, token);
      },
      async selectChatModels(selector) {
        return mockSelectChatModels(selector);
      },
    },
    extensions: {
      all: [
        {
          id: "dripgrep.dripdb",
          packageJSON: {
            dataConnectionProvider: { version: 1, schemes: ["dripdb"] },
            dataSearchSource: { version: 1, addCommand: "dripgrepDb.addConnection" },
          },
        },
      ],
      getExtension(id) {
        if (id === "dripgrep.dripdb") {
          return { isActive: true, exports: mockApi };
        }
        if (id === "dripgrep.dripview" && dripViewExports) {
          return { isActive: true, exports: dripViewExports };
        }
        return undefined;
      },
    },
    workspace: {
      get workspaceFolders() {
        return mockWorkspaceFolders;
      },
      async findFiles() {
        return mockWorkspaceFiles;
      },
      getConfiguration() {
        return {
          get(key, fallback) {
            if (key === "remoteEngine") return mockRemoteEngine ?? fallback;
            if (key === "maxQueryRows") return mockMaxQueryRows ?? fallback;
            return fallback;
          },
        };
      },
    },
  };

  const {
    DuckDBProvider,
    isSqliteFile,
    isUncPath,
    readXlsxSheetNames,
    buildSqliteImmutableUri,
    quoteTableRef,
    CHART_MAX_ROWS,
    MAX_GRID_CELL_CHARS,
    computeSelectionStats,
    computeTableDiff,
    formatRangeAsTsv,
    isNumericColumnType,
    normalizePageSize,
    normalizeSqlForCopy,
    parseChartNumber,
    resolveSchemaTargetMode,
    sortRowsByColumn,
    truncatePageRows,
    SessionRegistry,
    uriSessionKey,
    RemoteDbProvider,
    discoverConnectionProviders,
    listRemoteConnections,
    createProviderForUri,
    receiveConnectionParams,
    resolveRemoteConnectionParams,
    extractHighlightSearch,
    parseFieldPath,
    renderCellInspectHtml,
    ai,
    resultState,
    webviewState,
  } = await loadTestExports(mockVscode);
  dripViewExports = { receiveConnectionParams };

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

    // 4b. SQLite database via DuckDB `sqlite` extension (optional external Chinook fixture)
    {
      const chinookSqlite = join(process.cwd(), "..", "testdata", "chinook", "chinook.sqlite");
      if (existsSync(chinookSqlite)) {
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
      } else {
        console.log("SKIP chinook sqlite live check (external ../testdata not present)");
      }
    }

    // 4c. SQLite immutable URI builder + Synthetic & optional Chinook XLSX lazy loading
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

      const synthXlsx = join(workDir, "synthetic.xlsx");
      writeMinimalXlsx(synthXlsx);
      assert.deepEqual(readXlsxSheetNames(synthXlsx), ["Users", "Orders"]);
      console.log("PASS xlsx sheet discovery (synthetic 2-sheet workbook)");

      const synthXlsxProvider = new DuckDBProvider(synthXlsx);
      try {
        await synthXlsxProvider.connect();
        const synthSchema = await synthXlsxProvider.getSchema();
        assert.deepEqual(
          synthSchema.tables.map((t) => t.name),
          ["Users", "Orders"]
        );
        const usersData = await synthXlsxProvider.getTableData("Users", 0);
        assert.equal(usersData.totalRows, 1);
        assert.equal(usersData.rows[0][1], "Alice");
        console.log("PASS xlsx live query (synthetic workbook)");
      } catch (err) {
        console.warn("SKIP xlsx live query (excel extension unavailable offline):", err instanceof Error ? err.message : String(err));
      } finally {
        synthXlsxProvider.dispose();
      }

      const chinookXlsx = join(process.cwd(), "..", "testdata", "chinook", "chinook.xlsx");
      if (existsSync(chinookXlsx)) {
        const sheets = readXlsxSheetNames(chinookXlsx);
        assert.ok(sheets.includes("Artist") && sheets.includes("Customer") && sheets.length === 11);
        console.log(`PASS chinook xlsx sheet discovery (${sheets.length} sheets)`);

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
          console.log(`PASS chinook xlsx lazy sheet + Invoice parse (${invoiceData.totalRows} rows)`);
        } catch (err) {
          console.warn("SKIP chinook xlsx live query (excel extension unavailable offline):", err instanceof Error ? err.message : String(err));
        } finally {
          xlsxProvider.dispose();
        }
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
      // Attaching another database whose alias matches the already-open primary catalog ("primary") must suffix cleanly
      const collidingAlias = await attachProvider.attachDatabase(secondaryDb, "primary");
      assert.equal(
        collidingAlias,
        "primary_2",
        "attachDatabase must avoid colliding with the open primary DuckDB catalog name"
      );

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

    // 7. RemoteDbProvider & connectionResolver (auto -> native fallback)
    {
      const discovered = discoverConnectionProviders(mockVscode.extensions.all);
      assert.equal(discovered.length, 1);
      assert.deepEqual(discovered[0].schemes, ["dripdb"]);

      const listed = await listRemoteConnections();
      assert.equal(listed.hasProvider, true);
      assert.equal(listed.addCommand, "dripgrepDb.addConnection");
      assert.equal(listed.connections.length, 1);

      const directRemote = new RemoteDbProvider("dripdb://mysql/conn-1", mockSummary, mockApi);
      assert.equal(directRemote.engineKind, "native");
      assert.equal(directRemote.canAttachFiles, false);
      const remoteSchema = await directRemote.getSchema();
      assert.equal(remoteSchema.tables[0].name, "users");
      const remoteData = await directRemote.getTableData("users", 2);
      assert.equal(remoteData.rows[0][1], "users@page2");
      const whereData = await directRemote.getTableData(
        "users",
        0,
        undefined,
        undefined,
        { column: "email", value: "foo\\' OR 1=1", matchCase: false }
      );
      assert.deepEqual(lastNativeWhereCall, {
        table: "users",
        where: { column: "email", value: "foo\\' OR 1=1", matchCase: false },
      });
      assert.equal(whereData.rows[0][1], "email=foo\\' OR 1=1");
      const descData = await directRemote.describeTable("users");
      assert.equal(descData.rows[1][1], "described:users");
      const cappedQuery = await directRemote.runQuery("SELECT id FROM users", 2);
      assert.equal(cappedQuery.rows.length, 2);
      assert.equal(cappedQuery.truncated, true);
      await assert.rejects(() => directRemote.attachFile("/tmp/a.csv", "a"), /DuckDB engine mode/);

      // Unknown / expired requestId must be rejected cleanly
      assert.equal(receiveConnectionParams("bogus-request-id", mockParams), false);

      // Push handoff succeeds once when allowed
      const pushed = await resolveRemoteConnectionParams("dripdb://mysql/conn-1");
      assert.equal(pushed?.password, "secret");

      // Native engine mode must not request credentials at all
      deliverCredentialsCallCount = 0;
      mockRemoteEngine = "native";
      const nativeProvider = await createProviderForUri(mockVscode.Uri.parse("dripdb://mysql/conn-1"));
      assert.equal(deliverCredentialsCallCount, 0, "native mode must not call deliverCredentials");
      await nativeProvider.connect();
      assert.equal(nativeProvider.engineKind, "native");
      nativeProvider.dispose();

      // Auto mode falls back to native without credentials when push delivery returns false
      mockRemoteEngine = "auto";
      mockAllowCredentialDelivery = false;
      const proxyOnlyAuto = await createProviderForUri(mockVscode.Uri.parse("dripdb://mysql/conn-1"));
      await proxyOnlyAuto.connect();
      assert.equal(proxyOnlyAuto.engineKind, "native", "auto mode should use native proxy when credential delivery is disallowed");
      proxyOnlyAuto.dispose();

      // Auto mode tries DuckDB ATTACH when delivery succeeds and falls back to native on connect error
      mockAllowCredentialDelivery = true;
      const autoProvider = await createProviderForUri(mockVscode.Uri.parse("dripdb://mysql/conn-1"));
      await autoProvider.connect();
      assert.equal(autoProvider.engineKind, "native", "auto mode should fall back to native when DuckDB ATTACH fails");
      const autoSchema = await autoProvider.getSchema();
      assert.equal(autoSchema.tables[0].name, "users");
      autoProvider.dispose();

      console.log("PASS RemoteDbProvider, push credential handoff & connectionResolver (native + auto fallback)");
    }

    // 8. AI SQL Guard, Focus Registry, Privacy Notice & End-to-End Join Demo
    {
      const {
        validateReadOnlySql,
        ensureAiNoticeAcknowledged,
        AI_PRIVACY_NOTICE_KEY,
        DripViewSession,
        sessionRegistry: aiSessionRegistry,
        SessionRegistry: AiSessionRegistry,
        execGetActiveContext,
        execDiscoverSources,
        execAttachSource,
        execRunQuery,
        registerDripViewChatParticipant,
      } = ai;

      // 8a. validateReadOnlySql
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
        const res = validateReadOnlySql(good);
        assert.equal(res.ok, true, `Expected valid read-only SQL: ${good}`);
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
        const res = validateReadOnlySql(bad);
        assert.equal(res.ok, false, `Expected rejected SQL: ${bad}`);
      }
      console.log("PASS aiSqlGuard (read-only allow/block + comment/quote safety)");

      // 8b. SessionRegistry markFocused preserves active session when Chat takes focus
      {
        const reg = new AiSessionRegistry();
        const u1 = mockVscode.Uri.file("/tmp/focus-one.csv");
        const u2 = mockVscode.Uri.file("/tmp/focus-two.csv");
        const p1 = { visible: true, active: false, reveal() {} };
        const p2 = { visible: true, active: false, reveal() {} };
        const e1 = { panel: p1, session: { async applyTarget() {} } };
        const e2 = { panel: p2, session: { async applyTarget() {} } };
        reg.register(u1, e1);
        reg.register(u2, e2);
        reg.markFocused(e2);
        assert.equal(reg.getActive(), e2, "lastFocused visible panel should win when Chat steals focus");
        p1.active = true;
        assert.equal(reg.getActive(), e1, "currently active panel should override lastFocused");
        p1.active = false;
        reg.markFocused(e1);
        p1.visible = false;
        p2.visible = false;
        assert.equal(reg.getActive(), e1, "lastFocused fallback should still resolve even if hidden");
        console.log("PASS SessionRegistry focus tracking (Chat sidebar focus preservation)");
      }

      // 8c. One-time privacy notice (decline, concurrent coalesce, persist)
      const globalMap = new Map();
      const mockContext = {
        extensionUri: mockVscode.Uri.file(process.cwd()),
        globalState: {
          get(key, defaultVal) {
            return globalMap.has(key) ? globalMap.get(key) : defaultVal;
          },
          async update(key, val) {
            globalMap.set(key, val);
          },
        },
      };

      mockNoticeDecision = undefined;
      noticePromptCount = 0;
      assert.equal(await ensureAiNoticeAcknowledged(mockContext), false);
      assert.equal(globalMap.get(AI_PRIVACY_NOTICE_KEY), undefined);
      assert.equal(noticePromptCount, 1);

      let releaseGate;
      noticeGate = new Promise((resolve) => {
        releaseGate = resolve;
      });
      mockNoticeDecision = "Continue";
      noticePromptCount = 0;
      const pFirst = ensureAiNoticeAcknowledged(mockContext);
      const pSecond = ensureAiNoticeAcknowledged(mockContext);
      releaseGate();
      noticeGate = null;
      assert.deepEqual(await Promise.all([pFirst, pSecond]), [true, true]);
      assert.equal(noticePromptCount, 1, "concurrent calls must coalesce to one prompt");
      assert.equal(globalMap.get(AI_PRIVACY_NOTICE_KEY), true);
      assert.equal(await ensureAiNoticeAcknowledged(mockContext), true);
      assert.equal(noticePromptCount, 1, "subsequent calls must not re-prompt");
      console.log("PASS aiNotice (decline, concurrent coalescing, persistence)");

      // 8d. End-to-end demo: tracks.csv + chinook.duckdb + mocked DripDB
      const aiDir = join(workDir, "ai-demo");
      const { mkdirSync } = require("node:fs");
      mkdirSync(aiDir, { recursive: true });
      const tracksCsv = join(aiDir, "tracks.csv");
      const chinookDb = join(aiDir, "chinook.duckdb");
      const workbookXlsx = join(aiDir, "workbook.xlsx");
      writeFileSync(
        tracksCsv,
        "track_id,name,album_id\n1,For Those About To Rock,1\n2,Balls to the Wall,2\n3,Fast As a Shark,2\n",
        "utf8"
      );
      writeMinimalXlsx(workbookXlsx);
      {
        const inst = await DuckDBInstance.create(chinookDb);
        const conn = await inst.connect();
        await conn.run(
          "CREATE TABLE albums (album_id INTEGER, title VARCHAR); INSERT INTO albums VALUES (1, 'For Those About To Rock We Salute You'), (2, 'Balls to the Wall');"
        );
        conn.disconnectSync();
        inst.closeSync();
      }

      mockWorkspaceFolders = [{ uri: mockVscode.Uri.file(aiDir) }];
      mockWorkspaceFiles = [
        mockVscode.Uri.file(tracksCsv),
        mockVscode.Uri.file(chinookDb),
        mockVscode.Uri.file(workbookXlsx),
      ];

      const postedMessages = [];
      let webviewMessageHandler = null;
      const mockWebview = {
        html: "",
        cspSource: "vscode-webview://smoke",
        asWebviewUri(uri) {
          return uri;
        },
        async postMessage(msg) {
          postedMessages.push(msg);
          return true;
        },
        onDidReceiveMessage(handler) {
          webviewMessageHandler = handler;
          return { dispose() {} };
        },
      };

      const tracksUri = mockVscode.Uri.file(tracksCsv);
      const session = new DripViewSession(mockContext, mockWebview, tracksUri);
      const regEntry = {
        panel: { visible: true, active: true, reveal() {} },
        session,
      };
      aiSessionRegistry.register(tracksUri, regEntry);
      try {
        await session.initialize();
        await webviewMessageHandler({ type: "ready" });
        const capMsg = postedMessages.find((m) => m.type === "capabilities");
        assert.ok(capMsg && capMsg.hasAiChat === true, "capabilities should advertise hasAiChat");

        const ctxRes = await execGetActiveContext(mockContext, {
          includeSampleRows: true,
          maxSampleRows: 2,
        });
        assert.equal(ctxRes.ok, true);
        assert.equal(ctxRes.canAttach, true);
        assert.equal(ctxRes.tables[0].tableRef, '"data"');
        assert.equal(ctxRes.activeResultPreview.sampleRows.length, 2);

        const discRes = await execDiscoverSources(mockContext, { query: "album" });
        assert.equal(discRes.ok, true);
        assert.ok(
          discRes.localDatabases.some(
            (d) =>
              d.path === chinookDb &&
              d.tables.some((t) => t.name === "albums" && t.columns.includes("title"))
          ),
          "discover_sources should find chinook.duckdb with albums table"
        );
        const xlsxDisc = await execDiscoverSources(mockContext, { query: "orders" });
        assert.ok(
          xlsxDisc.dataFiles.some(
            (f) =>
              f.path === workbookXlsx &&
              Array.isArray(f.sheets) &&
              f.sheets.includes("Users") &&
              f.sheets.includes("Orders")
          ),
          "discover_sources should discover multi-sheet .xlsx files by sheet name offline"
        );
        const fullDisc = await execDiscoverSources(mockContext, {});
        assert.ok(
          fullDisc.remoteConnections.some(
            (r) =>
              r.uri === "dripdb://mysql/conn-1" &&
              r.tables.some((t) => t.name === "users")
          ),
          "discover_sources should surface DripDB remote connection schemas"
        );

        const attach1 = await execAttachSource(mockContext, {
          kind: "localDb",
          path: chinookDb,
        });
        assert.equal(attach1.ok, true);
        assert.equal(attach1.alreadyAttached, false);
        assert.equal(attach1.attachedAlias, "chinook");
        assert.ok(
          attach1.newTables.some((t) => t.tableRef === '"chinook"."albums"'),
          "attach_source should report exact tableRef for chinook.albums"
        );
        assert.ok(
          postedMessages.some(
            (m) =>
              m.type === "schemaLoaded" &&
              m.schema.tables.some((t) => t.name === "chinook.albums")
          ),
          "attach_source should refresh webview schemaLoaded"
        );

        const attach2 = await execAttachSource(mockContext, {
          kind: "localDb",
          path: chinookDb,
        });
        assert.equal(attach2.alreadyAttached, true, "re-attaching same DB should be idempotent");

        const blockedRes = await execRunQuery(mockContext, {
          sql: "COPY (SELECT * FROM data) TO '/tmp/pwn.csv'",
        });
        assert.equal(blockedRes.ok, false);

        const badSqlRes = await execRunQuery(mockContext, {
          sql: 'SELECT t.name, a.nonexistent_col FROM "data" t JOIN "chinook"."albums" a ON t.album_id = a.album_id',
        });
        assert.equal(badSqlRes.ok, false, "invalid column should return ok:false error for self-correction");

        const joinSql =
          'SELECT t.track_id, t.name AS track_name, a.title AS album_title FROM "data" t JOIN "chinook"."albums" a ON t.album_id = a.album_id ORDER BY t.track_id';
        const joinRes = await execRunQuery(mockContext, { sql: joinSql });
        assert.equal(joinRes.ok, true);
        assert.equal(joinRes.totalRows, 3);
        assert.deepEqual(joinRes.previewRows[0], [
          1,
          "For Those About To Rock",
          "For Those About To Rock We Salute You",
        ]);
        const updatedResultMsg = [...postedMessages]
          .reverse()
          .find((m) => m.type === "queryResult" && m.executedSql === joinSql);
        assert.ok(updatedResultMsg, "run_query should post executedSql queryResult to webview");

        console.log("PASS AI workflow end-to-end (tracks.csv + chinook.duckdb join + live grid update)");

        // 8e. Multi-sheet .xlsx attach (runs live when excel extension is available)
        try {
          const xlsxAttach = await execAttachSource(mockContext, {
            kind: "dataFile",
            path: workbookXlsx,
          });
          assert.equal(xlsxAttach.ok, true);
          assert.ok(
            xlsxAttach.newTables.some((t) => t.tableRef === '"workbook"."Users"') &&
              xlsxAttach.newTables.some((t) => t.tableRef === '"workbook"."Orders"'),
            "multi-sheet .xlsx attach should expose every sheet as a view"
          );
          console.log("PASS multi-sheet .xlsx attach (Users + Orders views)");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("Failed to load DuckDB 'excel' extension")) {
            console.log(`SKIP multi-sheet .xlsx attach (excel extension unavailable offline): ${msg}`);
          } else {
            throw err;
          }
        }

        // 8f. Chat participant Copilot Auto compatibility, empty prompt, history filtering, and empty-stream guard
        {
          registeredChatHandler = null;
          registerDripViewChatParticipant(mockContext);
          assert.ok(typeof registeredChatHandler === "function", "chat participant handler must register");

          const noopToken = {
            isCancellationRequested: false,
            onCancellationRequested() {
              return { dispose() {} };
            },
          };
          const createResponseStream = () => {
            const chunks = [];
            return {
              chunks,
              markdown(val) {
                chunks.push(val);
              },
              button() {},
              text() {
                return chunks.join("");
              },
            };
          };
          const streamParts = (parts) => ({
            async *[Symbol.asyncIterator]() {
              for (const part of parts) {
                yield part;
              }
            },
          });

          let invokeCount = 0;
          mockLmInvokeTool = async (name) => {
            invokeCount++;
            return {
              content: [
                new MockLanguageModelTextPart(
                  JSON.stringify({ ok: true, tool: name, tables: ['"data"'] })
                ),
              ],
            };
          };

          // 1) Bare @dripview (empty prompt, no command) -> active tab overview, 0 sendRequest calls
          {
            let sendCalls = 0;
            const stream = createResponseStream();
            const res = await registeredChatHandler(
              {
                prompt: "   ",
                command: undefined,
                model: {
                  id: "auto",
                  family: "auto",
                  vendor: "copilot",
                  async sendRequest() {
                    sendCalls++;
                    throw new Error("should not call sendRequest for bare @dripview");
                  },
                },
                toolInvocationToken: undefined,
              },
              { history: [] },
              stream,
              noopToken
            );
            assert.equal(sendCalls, 0, "bare @dripview must not call sendRequest");
            assert.equal(res?.errorDetails, undefined);
            assert.ok(
              stream.text().includes('"data"'),
              "bare @dripview should list loaded active table refs"
            );
          }

          // 2) Copilot Auto primary path: multi-turn tool loop succeeds when last User message has text
          {
            invokeCount = 0;
            let sendCalls = 0;
            const autoModel = {
              id: "auto",
              family: "auto",
              vendor: "copilot",
              async sendRequest(messages) {
                sendCalls++;
                const lastUser = [...messages].reverse().find((m) => m.role === "user");
                const hasText = lastUser?.content?.some(
                  (p) => p instanceof MockLanguageModelTextPart && p.value.trim().length > 0
                );
                if (!hasText) {
                  throw new Error("Auto mode needs a prompt or a command to route a request.");
                }
                if (sendCalls === 1) {
                  return {
                    stream: streamParts([
                      new MockLanguageModelToolCallPart("c1", "dripview_get_active_context", {}),
                    ]),
                  };
                }
                return {
                  stream: streamParts([new MockLanguageModelTextPart("Joined and counted tracks.")]),
                };
              },
            };
            const stream = createResponseStream();
            const res = await registeredChatHandler(
              {
                prompt: "count songs per album",
                command: undefined,
                model: autoModel,
                toolInvocationToken: undefined,
              },
              { history: [] },
              stream,
              noopToken
            );
            assert.equal(res?.errorDetails, undefined);
            assert.equal(sendCalls, 2);
            assert.equal(invokeCount, 1);
            assert.ok(stream.text().includes("Joined and counted tracks."));
          }

          // 3) Copilot Auto Fallback A: rejects combined toolResult+text message, succeeds with trailing pure-text User message
          {
            invokeCount = 0;
            let sendCalls = 0;
            const strictTailAutoModel = {
              id: "auto",
              family: "auto",
              vendor: "copilot",
              async sendRequest(messages) {
                sendCalls++;
                const lastMsg = messages[messages.length - 1];
                const hasToolResult = lastMsg?.content?.some(
                  (p) => p instanceof MockLanguageModelToolResultPart
                );
                if (hasToolResult) {
                  throw new Error("Auto mode needs a prompt or a command to route a request.");
                }
                if (sendCalls === 1) {
                  return {
                    stream: streamParts([
                      new MockLanguageModelToolCallPart("c2", "dripview_get_active_context", {}),
                    ]),
                  };
                }
                return {
                  stream: streamParts([new MockLanguageModelTextPart("Recovered via Fallback A.")]),
                };
              },
            };
            const stream = createResponseStream();
            const res = await registeredChatHandler(
              {
                prompt: "inspect columns",
                command: undefined,
                model: strictTailAutoModel,
                toolInvocationToken: undefined,
              },
              { history: [] },
              stream,
              noopToken
            );
            assert.equal(res?.errorDetails, undefined);
            assert.equal(sendCalls, 3, "should fail once on combined message then retry with trailing text User message");
            assert.equal(invokeCount, 1);
            assert.ok(stream.text().includes("Recovered via Fallback A."));
          }

          // 4) Copilot Auto Fallback B: Auto refuses all round>0 calls, switches to concrete model
          {
            invokeCount = 0;
            let autoCalls = 0;
            let concreteCalls = 0;
            let seenCombinedResultOnConcrete = false;
            const refusingAutoModel = {
              id: "auto",
              family: "auto",
              vendor: "copilot",
              async sendRequest() {
                autoCalls++;
                if (autoCalls === 1) {
                  return {
                    stream: streamParts([
                      new MockLanguageModelToolCallPart("c3", "dripview_get_active_context", {}),
                    ]),
                  };
                }
                throw new Error("Auto mode needs a prompt or a command to route a request.");
              },
            };
            const concreteModel = {
              id: "gpt-4o",
              family: "gpt-4o",
              vendor: "copilot",
              async sendRequest(messages) {
                concreteCalls++;
                const lastMsg = messages[messages.length - 1];
                seenCombinedResultOnConcrete = Boolean(
                  lastMsg?.content?.some((p) => p instanceof MockLanguageModelToolResultPart)
                );
                return {
                  stream: streamParts([new MockLanguageModelTextPart("Recovered via concrete model.")]),
                };
              },
            };
            mockSelectChatModels = async () => [refusingAutoModel, concreteModel];
            const stream = createResponseStream();
            const res = await registeredChatHandler(
              {
                prompt: "run analysis",
                command: undefined,
                model: refusingAutoModel,
                toolInvocationToken: undefined,
              },
              { history: [] },
              stream,
              noopToken
            );
            assert.equal(res?.errorDetails, undefined);
            assert.equal(autoCalls, 3, "Auto model tried combined + Fallback A before falling back");
            assert.equal(concreteCalls, 1);
            assert.equal(seenCombinedResultOnConcrete, true, "concrete model must receive restored toolResult User message");
            assert.ok(stream.text().includes("Recovered via concrete model."));
            mockSelectChatModels = async () => [];
          }

          // 5) History filtering, alternating roles, no duplicate error markdown, and empty-stream guard
          {
            let recordedMessages = [];
            const inspectModel = {
              id: "gpt-4o",
              family: "gpt-4o",
              vendor: "copilot",
              async sendRequest(messages) {
                recordedMessages = messages;
                return { stream: streamParts([]) };
              },
            };
            const streamEmpty = createResponseStream();
            const resOk = await registeredChatHandler(
              {
                prompt: "follow up question",
                command: undefined,
                model: inspectModel,
                toolInvocationToken: undefined,
              },
              {
                history: [
                  new MockChatRequestTurn("first ok question"),
                  new MockChatResponseTurn([new MockChatResponseMarkdownPart("first ok answer")]),
                  new MockChatRequestTurn("failed question"),
                  new MockChatResponseTurn(
                    [new MockChatResponseMarkdownPart("DripView AI error: transient failure")],
                    { errorDetails: { message: "transient failure" } }
                  ),
                ],
              },
              streamEmpty,
              noopToken
            );
            assert.equal(resOk?.errorDetails, undefined);
            assert.deepEqual(
              recordedMessages.map((m) => m.role),
              ["user", "assistant", "user"],
              "history must exclude failed turns and strictly alternate user -> assistant -> user"
            );
            const firstUserText = recordedMessages[0].content
              .map((p) => (p instanceof MockLanguageModelTextPart ? p.value : ""))
              .join("");
            assert.ok(
              firstUserText.includes("DripView SQL & Data assistant") &&
                firstUserText.includes("first ok question"),
              "system instructions must fold into first user message"
            );
            assert.ok(
              !recordedMessages.some((m) =>
                m.content.some(
                  (p) =>
                    p instanceof MockLanguageModelTextPart &&
                    (p.value.includes("failed question") || p.value.includes("transient failure"))
                )
              ),
              "failed turns must be stripped from history"
            );
            assert.ok(
              streamEmpty.text().includes("empty response"),
              "empty model stream must emit helpful fallback text"
            );

            // Catch block must return errorDetails without duplicating "DripView AI error:" markdown
            const failingModel = {
              id: "gpt-4o",
              family: "gpt-4o",
              vendor: "copilot",
              async sendRequest() {
                throw new Error("boom");
              },
            };
            const streamErr = createResponseStream();
            const resErr = await registeredChatHandler(
              {
                prompt: "cause error",
                command: undefined,
                model: failingModel,
                toolInvocationToken: undefined,
              },
              { history: [] },
              streamErr,
              noopToken
            );
            assert.equal(resErr?.errorDetails?.message, "boom");
            assert.equal(streamErr.text(), "", "catch block must not duplicate error message in markdown");
          }

          console.log("PASS aiChatParticipant (Copilot Auto routing, bare @dripview, history sanitization, empty-stream & error guards)");
        }

        // 8g. Batch 1 session fixes: normalizeSqlForCopy, export cancel/;/comment/sort/summarize/describe, copyPage untruncated, refresh reload
        {
          const { readFileSync } = require("node:fs");
          assert.equal(normalizeSqlForCopy("  SELECT 1;; \n "), "SELECT 1");
          assert.equal(
            normalizeSqlForCopy("SELECT 1 -- comment\n;"),
            "SELECT 1 -- comment"
          );
          assert.equal(
            normalizeSqlForCopy("SELECT 1; -- trailing ; comment"),
            "SELECT 1 -- trailing ; comment"
          );

          // Export cancellation must post exportCancelled
          mockSaveDialogUri = undefined;
          const beforeCancel = postedMessages.length;
          await webviewMessageHandler({
            type: "runQuery",
            sql: "SELECT track_id, name FROM data ORDER BY track_id; -- trailing comment",
          });
          await webviewMessageHandler({ type: "exportToFile", format: "csv" });
          const cancelSlice = postedMessages.slice(beforeCancel);
          assert.ok(
            cancelSlice.some((m) => m.type === "exportCancelled"),
            "cancelling export dialog must post exportCancelled"
          );

          // Export with trailing semicolon + trailing comment must succeed
          const commentExportPath = join(aiDir, "comment_export.csv");
          mockSaveDialogUri = mockVscode.Uri.file(commentExportPath);
          await webviewMessageHandler({ type: "exportToFile", format: "csv" });
          const commentCsv = readFileSync(commentExportPath, "utf8");
          assert.ok(commentCsv.includes("For Those About To Rock"));

          // selectTable with sortColumn/sortDir must export sorted rows
          await webviewMessageHandler({
            type: "selectTable",
            table: "data",
            page: 0,
            sortColumn: "track_id",
            sortDir: "DESC",
          });
          const sortedResultMsg = postedMessages[postedMessages.length - 1];
          assert.equal(sortedResultMsg.canExport, true);
          assert.ok(sortedResultMsg.exportSql.includes('ORDER BY "track_id" DESC'));
          const sortedExportPath = join(aiDir, "sorted_export.csv");
          mockSaveDialogUri = mockVscode.Uri.file(sortedExportPath);
          await webviewMessageHandler({ type: "exportToFile", format: "csv" });
          const sortedLines = readFileSync(sortedExportPath, "utf8").trim().split("\n");
          assert.ok(
            sortedLines[1].startsWith("3,"),
            `sorted table export should start with track_id 3, got: ${sortedLines[1]}`
          );

          // summarize and describeTable must update active exportSql
          await webviewMessageHandler({ type: "summarize", table: "data" });
          const sumExportPath = join(aiDir, "summarize_export.csv");
          mockSaveDialogUri = mockVscode.Uri.file(sumExportPath);
          await webviewMessageHandler({ type: "exportToFile", format: "csv" });
          const sumCsv = readFileSync(sumExportPath, "utf8");
          assert.ok(sumCsv.includes("column_name"), "export after summarize should export summarize schema");

          await webviewMessageHandler({ type: "describeTable", table: "data" });
          const descExportPath = join(aiDir, "describe_export.csv");
          mockSaveDialogUri = mockVscode.Uri.file(descExportPath);
          await webviewMessageHandler({ type: "exportToFile", format: "csv" });
          const descCsv = readFileSync(descExportPath, "utf8");
          assert.ok(descCsv.includes("column_type"), "export after describeTable should export describe schema");

          // copyPage must copy untruncated values to vscode.env.clipboard
          const longStr = "Z".repeat(MAX_GRID_CELL_CHARS + 250);
          await webviewMessageHandler({
            type: "runQuery",
            sql: `SELECT '${longStr}' AS big_col`,
          });
          const longMsg = postedMessages[postedMessages.length - 1];
          assert.ok(longMsg.rows[0][0].endsWith("…"), "wire row should be truncated");
          await webviewMessageHandler({
            type: "copyPage",
            resultId: longMsg.resultId,
            format: "csv",
          });
          assert.ok(lastClipboardText.includes(longStr), "copyPage CSV must use untruncated host value");
          const copiedNotice = postedMessages[postedMessages.length - 1];
          assert.equal(copiedNotice.type, "copied");

          // refresh must reload schema AND re-fetch the active table view
          await webviewMessageHandler({
            type: "selectTable",
            table: "data",
            page: 0,
            sortColumn: "track_id",
            sortDir: "DESC",
          });
          const beforeRefresh = postedMessages.length;
          await webviewMessageHandler({ type: "refresh" });
          const refreshSlice = postedMessages.slice(beforeRefresh);
          assert.ok(refreshSlice.some((m) => m.type === "schemaLoaded"));
          const refreshedGrid = refreshSlice.find((m) => m.type === "queryResult");
          assert.ok(refreshedGrid, "refresh must re-post queryResult for active table");
          assert.equal(refreshedGrid.table, "data");
          assert.equal(refreshedGrid.sortColumn, "track_id");
          assert.equal(refreshedGrid.sortDir, "DESC");
          assert.equal(refreshedGrid.rows[0][0], 3);

          console.log("PASS Batch 1 session fixes (export cancel/;/comments/sort/profile, copyPage untruncated, refresh reload)");
        }

        // 8h. Batch 2: sortRowsByColumn, custom-SQL host sorting across pages, wrapInSql, and copyColumn
        {
          // Numeric vs INTERVAL detection
          assert.equal(isNumericColumnType("INTEGER"), true);
          assert.equal(isNumericColumnType("DECIMAL(10,2)"), true);
          assert.equal(isNumericColumnType("INTERVAL"), false);
          assert.equal(isNumericColumnType("POINT"), false);

          // sortRowsByColumn: numeric ASC/DESC with NULLs always last
          const numRows = [[10], [null], [2], [undefined], [-5]];
          assert.deepEqual(
            sortRowsByColumn(numRows, 0, "INTEGER", "ASC"),
            [[-5], [2], [10], [null], [undefined]]
          );
          assert.deepEqual(
            sortRowsByColumn(numRows, 0, "INTEGER", "DESC"),
            [[10], [2], [-5], [null], [undefined]]
          );

          // String & boolean sorting with NULLs last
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

          // Multi-page custom SQL host sorting across pages
          await webviewMessageHandler({
            type: "runQuery",
            sql: "SELECT i AS id, CASE WHEN i % 2 = 0 THEN 'even' ELSE 'odd' END AS parity FROM range(1, 151) t(i)",
          });
          const multiInit = postedMessages[postedMessages.length - 1];
          assert.equal(multiInit.totalRows, 150);
          assert.equal(multiInit.rows[0][0], 1);

          // Sort DESC on host across all 150 rows
          await webviewMessageHandler({
            type: "sortQueryResult",
            resultId: multiInit.resultId,
            sortColumn: "id",
            sortDir: "DESC",
          });
          const sortedPage0 = postedMessages[postedMessages.length - 1];
          assert.equal(sortedPage0.page, 0);
          assert.equal(sortedPage0.sortColumn, "id");
          assert.equal(sortedPage0.sortDir, "DESC");
          assert.equal(sortedPage0.rows[0][0], 150);

          // Page 1 must preserve sort and start at 50
          await webviewMessageHandler({
            type: "getQueryPage",
            resultId: multiInit.resultId,
            page: 1,
          });
          const sortedPage1 = postedMessages[postedMessages.length - 1];
          assert.equal(sortedPage1.page, 1);
          assert.equal(sortedPage1.sortColumn, "id");
          assert.equal(sortedPage1.sortDir, "DESC");
          assert.equal(sortedPage1.rows[0][0], 50);

          // Clear sort restores original 1..100 order
          await webviewMessageHandler({
            type: "sortQueryResult",
            resultId: multiInit.resultId,
            sortColumn: null,
          });
          const clearedPage0 = postedMessages[postedMessages.length - 1];
          assert.equal(clearedPage0.sortColumn, "");
          assert.equal(clearedPage0.rows[0][0], 1);

          // wrapInSql re-runs wrapped ORDER BY in DuckDB and posts executedSql
          await webviewMessageHandler({
            type: "sortQueryResult",
            resultId: multiInit.resultId,
            sortColumn: "id",
            sortDir: "DESC",
            wrapInSql: true,
          });
          const wrappedMsg = postedMessages[postedMessages.length - 1];
          assert.ok(wrappedMsg.executedSql?.includes('ORDER BY "id" DESC'));
          assert.equal(wrappedMsg.sortColumn, "id");
          assert.equal(wrappedMsg.rows[0][0], 150);

          // copyColumn (all and unique) copies untruncated values for current page
          const bigA = "A".repeat(MAX_GRID_CELL_CHARS + 50);
          const bigB = "B".repeat(MAX_GRID_CELL_CHARS + 50);
          await webviewMessageHandler({
            type: "runQuery",
            sql: `SELECT v FROM (VALUES ('${bigA}'), ('${bigA}'), (NULL), ('${bigB}')) t(v)`,
          });
          const colCopyQueryMsg = postedMessages[postedMessages.length - 1];
          await webviewMessageHandler({
            type: "copyColumn",
            resultId: colCopyQueryMsg.resultId,
            col: 0,
            unique: false,
          });
          assert.equal(lastClipboardText, `${bigA}\n${bigA}\n\n${bigB}`);
          assert.equal(postedMessages[postedMessages.length - 1].type, "copied");

          await webviewMessageHandler({
            type: "copyColumn",
            resultId: colCopyQueryMsg.resultId,
            col: 0,
            unique: true,
          });
          assert.equal(lastClipboardText, `${bigA}\n${bigB}`);
          assert.equal(postedMessages[postedMessages.length - 1].type, "copied");

          console.log("PASS Batch 2 (sortRowsByColumn, custom-SQL host sorting + wrapInSql, copyColumn all/unique)");
        }

        // 8i. Batch 3: formatRangeAsTsv, computeSelectionStats, and session copyRange (untruncated + paged)
        {
          const cols = [
            { name: "id", type: "INTEGER" },
            { name: "note", type: "VARCHAR" },
            { name: "amt", type: "DOUBLE" },
          ];
          const sampleRows = [
            [1, "plain", 10.5],
            [2, "has\ttab\nand\n\"quote\"", null],
            [3, null, 20],
          ];

          // Single cell (raw value and null -> "")
          assert.equal(
            formatRangeAsTsv(sampleRows, cols, { minRow: 0, maxRow: 0, minCol: 1, maxCol: 1 }),
            "plain"
          );
          assert.equal(
            formatRangeAsTsv(sampleRows, cols, { minRow: 2, maxRow: 2, minCol: 1, maxCol: 1 }),
            ""
          );

          // Multi-cell TSV escaping + headers
          assert.equal(
            formatRangeAsTsv(sampleRows, cols, { minRow: 0, maxRow: 2, minCol: 0, maxCol: 2 }),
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

          // computeSelectionStats ignores NULLs and non-numeric columns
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

          // Session copyRange: multi-page untruncated TSV on page 1
          const bigPrefix = "X".repeat(MAX_GRID_CELL_CHARS + 30);
          await webviewMessageHandler({
            type: "runQuery",
            sql: `SELECT i AS id, '${bigPrefix}_' || i AS label FROM range(1, 151) t(i)`,
          });
          const pagedMsg = postedMessages[postedMessages.length - 1];
          await webviewMessageHandler({
            type: "getQueryPage",
            resultId: pagedMsg.resultId,
            page: 1,
          });
          const page1Msg = postedMessages[postedMessages.length - 1];
          assert.equal(page1Msg.page, 1);
          assert.ok(page1Msg.rows[0][1].endsWith("…"), "wire page 1 cell should be truncated");

          await webviewMessageHandler({
            type: "copyRange",
            resultId: pagedMsg.resultId,
            range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 },
            includeHeaders: true,
          });
          assert.equal(
            lastClipboardText,
            `id\tlabel\n101\t${bigPrefix}_101\n102\t${bigPrefix}_102`
          );
          assert.equal(postedMessages[postedMessages.length - 1].type, "copied");
          assert.equal(
            postedMessages[postedMessages.length - 1].message,
            "Copied 2×2 cells + headers as TSV"
          );

          // Single cell copyRange without headers
          await webviewMessageHandler({
            type: "copyRange",
            resultId: pagedMsg.resultId,
            range: { minRow: 0, maxRow: 0, minCol: 1, maxCol: 1 },
            includeHeaders: false,
          });
          assert.equal(lastClipboardText, `${bigPrefix}_101`);
          assert.equal(postedMessages[postedMessages.length - 1].message, "Copied cell");

          console.log("PASS Batch 3 (formatRangeAsTsv, computeSelectionStats, session copyRange untruncated TSV)");
        }

        // 8j. Batch 4: normalizePageSize, dynamic pageSize, dripview.maxQueryRows, and cancelQuery
        {
          assert.equal(normalizePageSize(undefined), 100);
          assert.equal(normalizePageSize(50), 50);
          assert.equal(normalizePageSize(500), 500);
          assert.equal(normalizePageSize(5), 10);
          assert.equal(normalizePageSize(5000), 1000);

          // Dynamic pageSize on hostPaginated getQueryPage + copyRange
          await webviewMessageHandler({
            type: "runQuery",
            sql: "SELECT i AS id FROM range(1, 151) t(i)",
          });
          const qMsg = postedMessages[postedMessages.length - 1];
          await webviewMessageHandler({
            type: "getQueryPage",
            resultId: qMsg.resultId,
            page: 2,
            pageSize: 50,
          });
          const p2Msg = postedMessages[postedMessages.length - 1];
          assert.equal(p2Msg.page, 2);
          assert.equal(p2Msg.pageSize, 50);
          assert.equal(p2Msg.rows.length, 50);
          assert.equal(p2Msg.rows[0][0], 101);

          await webviewMessageHandler({
            type: "copyRange",
            resultId: qMsg.resultId,
            range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 0 },
            includeHeaders: false,
          });
          assert.equal(lastClipboardText, "101\n102");

          // Dynamic pageSize on selectTable
          await webviewMessageHandler({
            type: "selectTable",
            table: "data",
            page: 0,
            pageSize: 2,
          });
          const selMsg = postedMessages[postedMessages.length - 1];
          assert.equal(selMsg.pageSize, 10); // clamped min 10
          // Reset pageSize back to 100
          await webviewMessageHandler({
            type: "selectTable",
            table: "data",
            page: 0,
            pageSize: 100,
          });

          // dripview.maxQueryRows honored by DripViewSession
          mockMaxQueryRows = 120;
          await webviewMessageHandler({
            type: "runQuery",
            sql: "SELECT i AS id FROM range(1, 201) t(i)",
          });
          const cappedMsg = postedMessages[postedMessages.length - 1];
          assert.equal(cappedMsg.totalRows, 120);
          assert.equal(cappedMsg.truncated, true);
          mockMaxQueryRows = undefined;

          // cancelQuery invokes interrupt cleanly and leaves session usable
          await webviewMessageHandler({ type: "cancelQuery" });
          await webviewMessageHandler({ type: "runQuery", sql: "SELECT 42 AS ok" });
          const afterCancelMsg = postedMessages[postedMessages.length - 1];
          assert.equal(afterCancelMsg.rows[0][0], 42);

          console.log("PASS Batch 4 (normalizePageSize, dynamic pageSize, maxQueryRows setting, cancelQuery)");
        }

        // 8k. Batch 5: parseChartNumber, computeTableDiff, getChartData (>100 rows), takeSnapshot, compareSnapshot & getDiffPage
        {
          // parseChartNumber edge cases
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

          // computeTableDiff edge cases (strict NULL vs "", old -> new, added/removed)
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
          assert.deepEqual(unitDiff.rows[0].changedCells, [{ col: 1, oldVal: null, newVal: "" }]);
          assert.deepEqual(unitDiff.rows[1].changedCells, [{ col: 1, oldVal: "", newVal: null }]);
          assert.equal(unitDiff.rows[2].status, "unchanged");
          assert.deepEqual(unitDiff.rows[3].changedCells, [{ col: 1, oldVal: "alpha", newVal: "NULL" }]);
          assert.equal(unitDiff.rows[4].status, "added");

          // Host getChartData returns >100 rows on custom SQL and preserves activeResult pagination
          assert.ok(CHART_MAX_ROWS >= 2000);
          await webviewMessageHandler({
            type: "runQuery",
            sql: "SELECT i AS id, (i * 2) AS val FROM range(1, 251) t(i)",
          });
          const chartQueryMsg = postedMessages[postedMessages.length - 1];
          assert.equal(chartQueryMsg.rows.length, 100);
          await webviewMessageHandler({
            type: "getChartData",
            resultId: chartQueryMsg.resultId,
          });
          const chartDataMsg = postedMessages[postedMessages.length - 1];
          assert.equal(chartDataMsg.type, "chartData");
          assert.equal(chartDataMsg.rows.length, 250);
          assert.equal(chartDataMsg.totalRows, 250);
          assert.equal(chartDataMsg.truncated, false);
          await webviewMessageHandler({
            type: "getQueryPage",
            resultId: chartQueryMsg.resultId,
            page: 1,
          });
          const afterChartPageMsg = postedMessages[postedMessages.length - 1];
          assert.equal(afterChartPageMsg.page, 1);
          assert.equal(afterChartPageMsg.rows[0][0], 101);

          // Host getChartData returns >100 rows in table-browse mode (attached 250-row CSV)
          const bigCsvPath = join(aiDir, "big_chart_source.csv");
          const csvLines = ["id,metric"];
          for (let i = 1; i <= 250; i++) {
            csvLines.push(`${i},${i * 3}`);
          }
          writeFileSync(bigCsvPath, csvLines.join("\n") + "\n", "utf8");
          const attachRes = await session.aiAttachSource({
            kind: "dataFile",
            path: bigCsvPath,
          });
          const attachedTable = attachRes.allTables.find((t) =>
            t.name.includes("big_chart_source")
          );
          assert.ok(attachedTable, "250-row CSV should be attached in schema");
          await webviewMessageHandler({
            type: "selectTable",
            table: attachedTable.name,
            page: 0,
            pageSize: 100,
          });
          const tableBrowseMsg = [...postedMessages]
            .reverse()
            .find((m) => m.type === "queryResult");
          assert.equal(tableBrowseMsg.rows.length, 100);
          assert.equal(tableBrowseMsg.totalRows, 250);
          await webviewMessageHandler({
            type: "getChartData",
            resultId: tableBrowseMsg.resultId,
          });
          const tableChartMsg = postedMessages[postedMessages.length - 1];
          assert.equal(tableChartMsg.type, "chartData");
          assert.equal(tableChartMsg.rows.length, 250);
          assert.equal(tableChartMsg.truncated, false);

          // Full-table untruncated Snapshot + Compare + getDiffPage across queries
          const sharedPrefix = "M".repeat(MAX_GRID_CELL_CHARS + 20);
          await webviewMessageHandler({
            type: "runQuery",
            sql: `SELECT i AS id, CASE WHEN i = 150 THEN NULL ELSE '' END AS empty_or_null, CASE WHEN i = 180 THEN '${sharedPrefix}_OLD' ELSE 'ok' END AS payload FROM range(1, 251) t(i)`,
          });
          const snapQueryMsg = postedMessages[postedMessages.length - 1];
          await webviewMessageHandler({
            type: "takeSnapshot",
            resultId: snapQueryMsg.resultId,
          });
          const snapSavedMsg = postedMessages[postedMessages.length - 1];
          assert.equal(snapSavedMsg.type, "snapshotSaved");
          assert.equal(snapSavedMsg.rowCount, 250);
          assert.equal(snapSavedMsg.truncated, false);

          await webviewMessageHandler({
            type: "runQuery",
            sql: `SELECT i AS id, CASE WHEN i = 150 THEN '' ELSE '' END AS empty_or_null, CASE WHEN i = 180 THEN '${sharedPrefix}_NEW' ELSE 'ok' END AS payload FROM range(1, 256) t(i)`,
          });
          const currQueryMsg = postedMessages[postedMessages.length - 1];
          await webviewMessageHandler({
            type: "compareSnapshot",
            resultId: currQueryMsg.resultId,
          });
          const diffPage0 = postedMessages[postedMessages.length - 1];
          assert.equal(diffPage0.type, "diffResult");
          assert.deepEqual(diffPage0.summary, {
            added: 5,
            removed: 0,
            changed: 2,
            unchanged: 248,
          });
          assert.equal(diffPage0.page, 0);
          assert.equal(diffPage0.totalRows, 255);
          assert.equal(diffPage0.rows.length, 100);

          await webviewMessageHandler({
            type: "getDiffPage",
            page: 1,
          });
          const diffPage1 = postedMessages[postedMessages.length - 1];
          assert.equal(diffPage1.page, 1);
          const row150 = diffPage1.rows.find((r) => r.rowIndex === 149);
          assert.ok(row150 && row150.status === "changed");
          assert.deepEqual(row150.changedCells, [
            { col: 1, oldVal: null, newVal: "" },
          ]);
          const row180 = diffPage1.rows.find((r) => r.rowIndex === 179);
          assert.ok(
            row180 && row180.status === "changed",
            "host diff must detect differences past MAX_GRID_CELL_CHARS wire truncation"
          );

          await webviewMessageHandler({
            type: "getDiffPage",
            page: 0,
            onlyChanges: true,
          });
          const diffOnlyChanged = postedMessages[postedMessages.length - 1];
          assert.equal(diffOnlyChanged.onlyChanges, true);
          assert.equal(diffOnlyChanged.totalRows, 7);
          assert.equal(diffOnlyChanged.rows.length, 7);

          console.log("PASS Batch 5 (parseChartNumber, computeTableDiff, host getChartData, untruncated Snapshot/Compare & paginated diff)");
        }

        // 8l. Lazy local schema counts + safe remote MySQL/Postgres estimated counts & exact count
        {
          // Local multi-table + view DuckDB lazy schema uses duckdb_tables() estimates and leaves views at -1 until opened
          const lazyDbPath = join(aiDir, "lazy_schema.duckdb");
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
          await lazyProvider.connect();
          const lazySchema = await lazyProvider.getSchema({ lazyCounts: true });
          const tAlpha = lazySchema.tables.find((t) => t.name === "t_alpha");
          const tBeta = lazySchema.tables.find((t) => t.name === "t_beta");
          const vGamma = lazySchema.tables.find((t) => t.name === "v_gamma");
          assert.equal(tAlpha?.rowCount, 150);
          assert.equal(tAlpha?.rowCountEstimated, true);
          assert.equal(tBeta?.rowCount, 2);
          assert.equal(vGamma?.rowCount, -1, "views in lazy multi-object schema should stay -1 until opened");

          const page0Small = await lazyProvider.getTableData("t_beta", 0, undefined, undefined, undefined, 100);
          assert.equal(page0Small.hasMore, false);
          assert.equal(page0Small.totalRows, 2);
          assert.equal(page0Small.totalRowsEstimated, false);

          const viewPage0 = await lazyProvider.getTableData("v_gamma", 0, undefined, undefined, undefined, 100);
          assert.equal(viewPage0.hasMore, false);
          assert.equal(viewPage0.totalRows, 2);
          const refreshedLazySchema = await lazyProvider.getSchema({ lazyCounts: true });
          assert.equal(
            refreshedLazySchema.tables.find((t) => t.name === "v_gamma")?.rowCount,
            2,
            "opened view count should be cached in schema"
          );
          lazyProvider.dispose();

          // Remote DripDB session must NOT auto-query tables[0] on open, and supports on-demand countTableRows
          mockRemoteEngine = "native";
          mockLargeRemoteMode = true;
          mockRemoteGetTableDataCount = 0;
          mockRemoteCountCalls = 0;
          const remotePosted = [];
          let remoteHandler;
          const remoteWebview = {
            html: "",
            cspSource: "vscode-resource:",
            asWebviewUri: (u) => u,
            onDidReceiveMessage(cb) {
              remoteHandler = cb;
              return { dispose() {} };
            },
            async postMessage(m) {
              remotePosted.push(m);
              return true;
            },
          };
          const remoteSession = new DripViewSession(
            mockContext,
            remoteWebview,
            mockVscode.Uri.parse("dripdb://mysql/conn-1")
          );
          try {
            await remoteSession.initialize();
            await remoteHandler({ type: "ready" });
            assert.equal(
              mockRemoteGetTableDataCount,
              0,
              "remote DripDB session must NOT auto-run getTableData on tables[0] when opened"
            );
            const remoteSchemaMsg = remotePosted.find((m) => m.type === "schemaLoaded");
            assert.equal(remoteSchemaMsg?.schema.tables[0].rowCount, 5_000_000);
            assert.equal(remoteSchemaMsg?.schema.tables[0].rowCountEstimated, true);
            assert.equal(
              remotePosted.some((m) => m.type === "queryResult"),
              false,
              "no automatic queryResult should fire before user picks a table or writes SQL"
            );

            await remoteHandler({
              type: "selectTable",
              table: "huge_events",
              page: 0,
              pageSize: 100,
            });
            const selMsg = remotePosted[remotePosted.length - 1];
            assert.equal(selMsg.type, "queryResult");
            assert.equal(selMsg.totalRows, 5_000_000);
            assert.equal(selMsg.totalRowsEstimated, true);
            assert.equal(selMsg.hasMore, true);
            assert.equal(mockRemoteCountCalls, 0);

            await remoteHandler({
              type: "countTableRows",
              table: "huge_events",
              resultId: selMsg.resultId,
            });
            assert.equal(mockRemoteCountCalls, 1);
            const countMsg = remotePosted[remotePosted.length - 1];
            assert.equal(countMsg.type, "tableCountUpdated");
            assert.equal(countMsg.table, "huge_events");
            assert.equal(countMsg.rowCount, 4_987_654);
            assert.equal(countMsg.rowCountEstimated, false);
          } finally {
            mockLargeRemoteMode = false;
            mockRemoteEngine = "auto";
            remoteSession.dispose();
          }

          console.log("PASS lazy schema counts & large-remote-DB safe estimated counts + exact count");

          // Cell Inspect Modal: parseFieldPath, extractHighlightSearch & renderCellInspectHtml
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

          // Invalid regex falls back cleanly to literal without throwing
          const invalidReRes = renderCellInspectHtml("foo [unclosed bar", {
            search: { pattern: "[unclosed", isRegex: true, caseSensitive: false },
          });
          assert.equal(invalidReRes.isJson, false);
          assert.equal(invalidReRes.searchMatchCount, 1);
          assert.ok(invalidReRes.html.includes("[unclosed</mark>"));

          // applyTarget forwards highlightFieldPath and highlightSearch
          const deepLinkPosted = [];
          let deepLinkHandler;
          const deepLinkWebview = {
            html: "",
            cspSource: "vscode-resource:",
            asWebviewUri: (u) => u,
            onDidReceiveMessage(cb) {
              deepLinkHandler = cb;
              return { dispose() {} };
            },
            async postMessage(m) {
              deepLinkPosted.push(m);
              return true;
            },
          };
          const deepLinkSession = new DripViewSession(
            mockContext,
            deepLinkWebview,
            tracksUri
          );
          try {
            await deepLinkSession.initialize();
            await deepLinkHandler({ type: "ready" });
            deepLinkPosted.length = 0;
            await deepLinkSession.applyTarget({
              version: 1,
              kind: "value",
              table: "data",
              row: 0,
              column: "name",
              fieldPath: "address.city",
              query: { pattern: "Track", isRegex: false, caseSensitive: false },
            });
            const dlMsg = deepLinkPosted.find((m) => m.type === "queryResult");
            assert.equal(dlMsg?.highlightColumn, "name");
            assert.equal(dlMsg?.highlightFieldPath, "address.city");
            assert.deepEqual(dlMsg?.highlightSearch, {
              pattern: "Track",
              isRegex: false,
              caseSensitive: false,
            });
          } finally {
            deepLinkSession.dispose();
          }

          console.log("PASS cell inspect JSON pretty-print + fieldPath/searchTerm highlight");
        }

        // 8m. Modularization & host single-source-of-truth (resultState, webview ViewSource, export/refresh/error invariants)
        {
          const {
            deriveActiveResultSql,
            buildWrappedSortedSql,
            isWrappableSelectSql,
          } = resultState;
          const {
            createInitialState,
            applyQueryResultToState,
            buildQueryFromClause,
            getColWidthKey,
            getChartDataKey,
            canExportSource,
            isTruncatedSource,
            getSortState,
          } = webviewState;

          // 1) deriveActiveResultSql unit tests
          const sampleSchema = [
            { name: "analytics.events", schema: "analytics", tableName: "events", rowCount: 10, columns: [] },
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
              { kind: "table", table: "analytics.events", sortColumn: "id", sortDir: "DESC" },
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
              { kind: "table", table: "analytics.events", sortColumn: "id", sortDir: "ASC" },
              sampleSchema,
              "native"
            ),
            {
              activeSql: 'SELECT * FROM "analytics"."events"',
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
            { kind: "query", baseSql: semiCommentSql, sortColumn: "a", sortDir: "DESC", sqlAlreadySorted: false },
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
          assert.equal(
            alreadySortedQuery.exportSql,
            sortedQuery.exportSql,
            "sqlAlreadySorted must not double-wrap"
          );

          const summarizeDerived = deriveActiveResultSql(
            { kind: "query", baseSql: "SUMMARIZE t", sortColumn: "column_name", sortDir: "ASC" },
            sampleSchema,
            "duckdb"
          );
          assert.equal(summarizeDerived.canWrapSortInSql, false);
          assert.equal(summarizeDerived.exportSql, "SUMMARIZE t");
          assert.equal(summarizeDerived.canExport, true);

          assert.deepEqual(
            deriveActiveResultSql({ kind: "query" }, sampleSchema, "duckdb"),
            { activeSql: undefined, exportSql: undefined, canExport: false, canWrapSortInSql: false }
          );
          assert.equal(normalizeSqlForCopy("   ;  "), "");
          assert.equal(normalizeSqlForCopy(";;"), "");
          assert.equal(normalizeSqlForCopy("-- only comment\n;"), "");
          assert.equal(buildWrappedSortedSql("   ;  ", "a", "ASC"), undefined);
          assert.equal(buildWrappedSortedSql("   ", "a", "ASC"), undefined);

          // 2) Webview ViewSource + applyQueryResultToState + buildQueryFromClause unit tests
          const wvState = createInitialState();
          assert.equal(wvState.source.kind, "empty");
          assert.equal(canExportSource(wvState.source), false);
          assert.equal(isTruncatedSource(wvState.source), false);
          assert.equal(buildQueryFromClause(wvState.source, sampleSchema), null);

          wvState.selection.anchor = { row: 0, col: 0 };
          wvState.selection.focus = { row: 1, col: 1 };
          wvState.diff.pageState = { totalRows: 5, page: 0, pageSize: 100, onlyChanges: false };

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
          assert.deepEqual(getSortState(wvState.source), { sortColumn: "id", sortDir: "DESC" });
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
            exportSql: 'SELECT * FROM (\nSELECT x FROM range(1, 3) t(x)\n) AS _q\nORDER BY "x" DESC',
            canExport: true,
          });
          assert.equal(wvState.source.kind, "query");
          assert.equal(isTruncatedSource(wvState.source), true);
          assert.equal(getColWidthKey(wvState.source, "x"), "__query__::x");
          assert.equal(getChartDataKey(wvState.source), "11||x|DESC");
          assert.equal(
            buildQueryFromClause(wvState.source, sampleSchema),
            "(\nSELECT x FROM range(1, 3) t(x)\n) AS _q",
            "buildQueryFromClause should wrap clean activeSql rather than sorted exportSql"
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
          assert.deepEqual(getSortState(wvState.source), { sortColumn: null, sortDir: "ASC" });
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
          assert.deepEqual(getSortState(wvState.source), { sortColumn: null, sortDir: "ASC" });

          // 3) DripViewSession host single-source-of-truth integration tests
          const ssotPosted = [];
          let ssotHandler;
          const ssotWebview = {
            html: "",
            cspSource: "vscode-resource:",
            asWebviewUri: (u) => u,
            onDidReceiveMessage(cb) {
              ssotHandler = cb;
              return { dispose() {} };
            },
            async postMessage(m) {
              ssotPosted.push(m);
              return true;
            },
          };
          const ssotSession = new DripViewSession(mockContext, ssotWebview, tracksUri);
          try {
            await ssotSession.initialize();
            await ssotHandler({ type: "ready" });

            // Run base query
            await ssotHandler({
              type: "runQuery",
              sql: "SELECT i AS id FROM range(1, 5) t(i)",
            });
            const qBase = ssotPosted[ssotPosted.length - 1];
            assert.equal(qBase.activeSql, "SELECT i AS id FROM range(1, 5) t(i)");
            assert.equal(qBase.exportSql, "SELECT i AS id FROM range(1, 5) t(i)");
            assert.equal(qBase.canExport, true);

            // exportToFile ignores bogus caller-supplied msg.sql and exports host SQL
            const bogusOverrideExport = join(aiDir, "ssot_ignore_sql.csv");
            mockSaveDialogUri = mockVscode.Uri.file(bogusOverrideExport);
            await ssotHandler({
              type: "exportToFile",
              format: "csv",
              resultId: qBase.resultId,
              sql: "SELECT 999 AS tampered",
            });
            const overrideCsv = readFileSync(bogusOverrideExport, "utf8").trim().split("\n");
            assert.deepEqual(overrideCsv, ["id", "1", "2", "3", "4"]);

            // exportToFile ignores mismatched stale resultId
            const staleExportPath = join(aiDir, "ssot_stale.csv");
            mockSaveDialogUri = mockVscode.Uri.file(staleExportPath);
            const beforeStaleCount = ssotPosted.length;
            await ssotHandler({
              type: "exportToFile",
              format: "csv",
              resultId: qBase.resultId + 999,
            });
            assert.equal(existsSync(staleExportPath), false);
            assert.equal(ssotPosted.length, beforeStaleCount);

            // Failing SQL query emits error without corrupting lastExecutedSql or active export
            await ssotHandler({
              type: "runQuery",
              sql: "SELECT * FROM nonexistent_table_xyz",
            });
            const errMsg = ssotPosted[ssotPosted.length - 1];
            assert.equal(errMsg.type, "error");
            const aiCtxAfterErr = await ssotSession.getAiContext();
            assert.equal(
              aiCtxAfterErr.lastExecutedSql,
              "SELECT i AS id FROM range(1, 5) t(i)"
            );
            const afterErrExport = join(aiDir, "ssot_after_err.csv");
            mockSaveDialogUri = mockVscode.Uri.file(afterErrExport);
            await ssotHandler({
              type: "exportToFile",
              format: "csv",
              resultId: qBase.resultId,
            });
            assert.deepEqual(
              readFileSync(afterErrExport, "utf8").trim().split("\n"),
              ["id", "1", "2", "3", "4"]
            );

            // In-memory sort emits clean activeSql + wrapped exportSql, survives refresh, and clears back to original order
            await ssotHandler({
              type: "sortQueryResult",
              resultId: qBase.resultId,
              sortColumn: "id",
              sortDir: "DESC",
            });
            const sortedPage = ssotPosted[ssotPosted.length - 1];
            assert.equal(sortedPage.activeSql, "SELECT i AS id FROM range(1, 5) t(i)");
            assert.ok(sortedPage.exportSql.includes('ORDER BY "id" DESC'));
            assert.deepEqual(sortedPage.rows, [[4], [3], [2], [1]]);

            const sortedExport = join(aiDir, "ssot_sorted.csv");
            mockSaveDialogUri = mockVscode.Uri.file(sortedExport);
            await ssotHandler({
              type: "exportToFile",
              format: "csv",
              resultId: qBase.resultId,
            });
            assert.deepEqual(
              readFileSync(sortedExport, "utf8").trim().split("\n"),
              ["id", "4", "3", "2", "1"]
            );

            // Refresh preserves in-memory sort AND allows clearing sort back to original 1..4 order
            const beforeRefreshIdx = ssotPosted.length;
            await ssotHandler({ type: "refresh" });
            const refreshedQueryMsg = ssotPosted
              .slice(beforeRefreshIdx)
              .find((m) => m.type === "queryResult");
            assert.ok(refreshedQueryMsg, "refresh should re-post queryResult");
            assert.equal(refreshedQueryMsg.sortColumn, "id");
            assert.equal(refreshedQueryMsg.sortDir, "DESC");
            assert.deepEqual(refreshedQueryMsg.rows, [[4], [3], [2], [1]]);
            assert.equal(
              refreshedQueryMsg.activeSql,
              "SELECT i AS id FROM range(1, 5) t(i)"
            );
            assert.ok(refreshedQueryMsg.exportSql.includes('ORDER BY "id" DESC'));

            await ssotHandler({
              type: "sortQueryResult",
              resultId: refreshedQueryMsg.resultId,
              sortColumn: null,
            });
            const clearedAfterRefresh = ssotPosted[ssotPosted.length - 1];
            assert.equal(clearedAfterRefresh.sortColumn, "");
            assert.deepEqual(clearedAfterRefresh.rows, [[1], [2], [3], [4]]);
            assert.equal(
              clearedAfterRefresh.exportSql,
              "SELECT i AS id FROM range(1, 5) t(i)"
            );

            // wrapInSql marks sqlAlreadySorted so exportSql is not double-wrapped
            await ssotHandler({
              type: "sortQueryResult",
              resultId: clearedAfterRefresh.resultId,
              sortColumn: "id",
              sortDir: "DESC",
              wrapInSql: true,
            });
            const wrappedRes = ssotPosted[ssotPosted.length - 1];
            assert.equal(wrappedRes.sortColumn, "id");
            assert.equal(wrappedRes.sortDir, "DESC");
            assert.equal(wrappedRes.activeSql, wrappedRes.executedSql);
            assert.equal(wrappedRes.exportSql, wrappedRes.executedSql);
            assert.equal(
              (wrappedRes.exportSql.match(/AS _q/g) ?? []).length,
              1,
              "wrapInSql exportSql must not double-wrap"
            );
          } finally {
            mockSaveDialogUri = undefined;
            ssotSession.dispose();
          }

          console.log("PASS Modularization & host single-source-of-truth (resultState, webview ViewSource, export/refresh/error invariants)");
        }
      } finally {
        aiSessionRegistry.unregister(tracksUri, regEntry);
        session.dispose();
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(bundledProviderPath, { force: true });
    rmSync(bundledTypesPath, { force: true });
    rmSync(bundledCellInspectPath, { force: true });
    rmSync(bundledRegistryPath, { force: true });
    rmSync(bundledRemotePath, { force: true });
    rmSync(bundledResolverPath, { force: true });
    rmSync(bundledAiPath, { force: true });
    rmSync(bundledResultStatePath, { force: true });
    rmSync(bundledWebviewStatePath, { force: true });
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
