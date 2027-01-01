import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import {
  formatBlob,
  quoteTableRef,
  safeJsonStringify,
  sanitizeValue,
} from "../../src/duckdbFormatSpecs";
import {
  clampCopyRange,
  formatPageAsCsv,
  formatPageAsJson,
} from "../../src/shared/exportFormat";
import { getNonce, renderViewerDocumentHtml } from "../../src/viewerMarkup";
import {
  DuckDBWasmProvider,
  WEB_SUPPORTED_EXTENSIONS,
  classifyWebFileFormat,
} from "../../src/web/duckdbWasmProvider";
import { WebSessionController } from "../../src/web/webSession";
import { REPO_ROOT } from "./harness";

const require = createRequire(import.meta.url);

const webMods = {
  renderViewerDocumentHtml,
  getNonce,
  formatBlob,
  quoteTableRef,
  safeJsonStringify,
  sanitizeValue,
  formatPageAsCsv,
  formatPageAsJson,
  clampCopyRange,
  DuckDBWasmProvider,
  WEB_SUPPORTED_EXTENSIONS,
  classifyWebFileFormat,
  WebSessionController,
};
let webviewBundleCode;

function createMockWebProvider(opts = {}) {
  const rows = opts.rows ?? [
    [1, "Alice", 10.5],
    [2, "Bob", 20.0],
    [3, "Charlie", 30.25],
  ];
  const columns = opts.columns ?? [
    { name: "id", type: "BIGINT" },
    { name: "name", type: "VARCHAR" },
    { name: "score", type: "DOUBLE" },
  ];
  const schema = {
    tables: [
      {
        name: "users",
        catalog: "temp",
        schema: "main",
        tableName: "users",
        rowCount: rows.length,
        columns,
      },
    ],
  };

  return {
    sourceLabel: opts.fileName ?? "users.parquet",
    sourceTooltip: `${opts.fileName ?? "users.parquet"} (Mock WASM)`,
    engineKind: "duckdb",
    canAttachFiles: true,
    exportedCalls: [],
    attachedCalls: [],
    connectCalled: false,
    async connect() {
      this.connectCalled = true;
      if (opts.connectError) {
        throw new Error(opts.connectError);
      }
    },
    async reconnect() {},
    async getSchema() {
      return schema;
    },
    async getTableData(_table, page, sortCol, sortDir, _where, pageSize = 500, _isStale, filters) {
      let data = [...rows];
      if (filters && filters.length > 0) {
        for (const f of filters) {
          const ci = columns.findIndex((c) => c.name === f.column);
          if (ci >= 0 && f.op === "eq") {
            data = data.filter((r) => String(r[ci]) === String(f.value));
          }
        }
      }
      if (sortCol) {
        const ci = columns.findIndex((c) => c.name === sortCol);
        if (ci >= 0) {
          const mult = sortDir === "DESC" ? -1 : 1;
          data.sort((a, b) => (a[ci] < b[ci] ? -1 : a[ci] > b[ci] ? 1 : 0) * mult);
        }
      }
      const start = page * pageSize;
      return {
        columns,
        rows: data.slice(start, start + pageSize),
        totalRows: data.length,
        timeMs: 3,
      };
    },
    async describeTable() {
      return {
        columns: [
          { name: "column_name", type: "VARCHAR" },
          { name: "column_type", type: "VARCHAR" },
        ],
        rows: columns.map((c) => [c.name, c.type]),
        totalRows: columns.length,
        timeMs: 1,
      };
    },
    async countTableRows() {
      return rows.length;
    },
    async runQuery(sql) {
      if (opts.onRunQuery) return opts.onRunQuery(sql, { columns, rows });
      return {
        columns,
        rows: rows.slice(0, 2),
        totalRows: 2,
        timeMs: 2,
      };
    },
    interrupt() {},
    async attachFile() {
      throw new Error("not used");
    },
    async attachDatabase() {
      throw new Error("not used");
    },
    async attachRemoteDatabase() {
      throw new Error("not used");
    },
    async attachFileBuffer(fileName, alias, bytes) {
      this.attachedCalls.push({ fileName, alias, size: bytes.byteLength });
      schema.tables.push({
        name: alias,
        catalog: "temp",
        schema: "main",
        tableName: alias,
        rowCount: 1,
        columns: [{ name: "k", type: "VARCHAR" }],
      });
      return alias;
    },
    async exportQueryToBytes(sql, format) {
      this.exportedCalls.push({ sql, format });
      return new TextEncoder().encode("id,name\n1,Alice\n");
    },
    dispose() {},
  };
}

async function waitFor(predicate, timeoutMs = 4000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("web extension foundation", () => {
  beforeAll(async () => {
    const built = await esbuild.build({
      entryPoints: [join(REPO_ROOT, "src/webview/main.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "es2022",
    });
    webviewBundleCode = built.outputFiles[0].text;
  });

  it("renders web viewer HTML with initialLoading toggle and strict CSP support", () => {
    const htmlDefault = webMods.renderViewerDocumentHtml({
      filePath: "vfs://data.parquet",
      displayLabel: "data.parquet",
      styleHref: "https://webview/style.css",
      scriptHref: "https://webview/webview.js",
      editorHref: "https://webview/editor.js",
      nonce: "abc123",
      csp: "default-src 'none'; script-src 'nonce-abc123';",
      modKey: "Ctrl",
    });
    assert.match(htmlDefault, /id="loading" style="display:none"/);
    assert.match(htmlDefault, /id="loading-message" style="display:none"/);

    const htmlLoading = webMods.renderViewerDocumentHtml({
      filePath: "vfs://data.parquet",
      displayLabel: "data.parquet",
      styleHref: "https://webview/style.css",
      scriptHref: "https://webview/webview.js",
      editorHref: "https://webview/editor.js",
      preScripts: ["https://webview/pre.js"],
      bodyDataAttrs: { mode: "web" },
      nonce: "abc123",
      csp: "default-src 'none'; script-src 'nonce-abc123';",
      modKey: "Ctrl",
      initialLoading: true,
    });
    assert.match(htmlLoading, /id="loading" style="display:flex"/);
    assert.match(htmlLoading, /id="loading-message" style="display:none"/);
    assert.match(htmlLoading, /data-mode="web"/);
    const preIdx = htmlLoading.indexOf("https://webview/pre.js");
    const webviewIdx = htmlLoading.indexOf("https://webview/webview.js");
    assert.ok(preIdx > 0 && webviewIdx > preIdx, "preScripts must load before webview.js");

    const htmlLoadingMsg = webMods.renderViewerDocumentHtml({
      filePath: "vfs://data.parquet",
      displayLabel: "data.parquet",
      styleHref: "https://webview/style.css",
      scriptHref: "https://webview/webview.js",
      editorHref: "https://webview/editor.js",
      nonce: "abc123",
      csp: "default-src 'none'; script-src 'nonce-abc123';",
      modKey: "Ctrl",
      initialLoading: true,
      initialLoadingTitle: `Compiling <DuckDB> & "Wasm"…`,
      initialLoadingSubtitle: "One-time setup <local>.",
    });
    assert.match(htmlLoadingMsg, /id="loading-message" style="display:flex"/);
    assert.ok(
      htmlLoadingMsg.includes(
        `id="loading-title">Compiling &lt;DuckDB&gt; &amp; &quot;Wasm&quot;…</div>`
      ),
      "initialLoadingTitle must be HTML-escaped"
    );
    assert.ok(
      htmlLoadingMsg.includes(
        `id="loading-subtitle">One-time setup &lt;local&gt;.</div>`
      ),
      "initialLoadingSubtitle must be HTML-escaped"
    );

    const htmlCustom = webMods.renderViewerDocumentHtml({
      filePath: "vfs://data.parquet",
      displayLabel: "data.parquet",
      styleHref: "./style.css",
      scriptHref: "./webview.js",
      editorHref: "./editor.js",
      nonce: "abc123",
      csp: "default-src 'self';",
      modKey: "Ctrl",
      title: `DripView <Playground> & "Demo"`,
      headExtra: `  <meta name="x-test" content="ok">`,
      bodyPrefix: `  <header id="pg-hdr">Header</header>`,
    });
    assert.ok(
      htmlCustom.includes(`<title>DripView &lt;Playground&gt; &amp; &quot;Demo&quot;</title>`),
      "custom title must be HTML-escaped"
    );
    assert.ok(
      htmlCustom.indexOf(`<meta name="x-test" content="ok">`) > htmlCustom.indexOf(`./style.css`) &&
        htmlCustom.indexOf(`<meta name="x-test" content="ok">`) < htmlCustom.indexOf(`</head>`),
      "headExtra must render between style link and </head>"
    );
    assert.ok(
      htmlCustom.indexOf(`<header id="pg-hdr">Header</header>`) > htmlCustom.indexOf(`<body>`) &&
        htmlCustom.indexOf(`<header id="pg-hdr">Header</header>`) < htmlCustom.indexOf(`<div class="app">`),
      "bodyPrefix must render between <body> and .app"
    );
  });

  it("formats blobs without Node Buffer and keeps quoteTableRef pure", () => {
    const bytes = new Uint8Array([0x00, 0x0a, 0xfe, 0xff]);
    assert.equal(webMods.formatBlob(bytes), "\\x000afeff");

    const ref = webMods.quoteTableRef("users", [
      {
        name: "users",
        catalog: "temp",
        schema: "main",
        tableName: "users",
        rowCount: 1,
        columns: [],
      },
    ]);
    assert.equal(ref, '"temp"."main"."users"');

    const csv = webMods.formatPageAsCsv(
      [{ name: "id" }, { name: "note" }],
      [[1, 'hello, "world"']]
    );
    assert.equal(csv, 'id,note\n1,"hello, ""world"""');
  });

  it("classifies Web v1 supported vs unsupported formats accurately", () => {
    for (const file of [
      "a.parquet",
      "b.geoparquet",
      "c.csv",
      "d.tsv",
      "e.json",
      "f.jsonl",
      "g.ndjson",
      "h.duckdb",
      "i.ddb",
      "j.arrow",
      "k.arrows",
      "l.ipc",
      "m.feather",
    ]) {
      const res = webMods.classifyWebFileFormat(file);
      assert.equal(res.supported, true, `expected ${file} to be supported`);
    }

    for (const file of [
      "a.sqlite",
      "b.sqlite3",
      "c.xlsx",
      "d.vortex",
      "e.mzpeak",
      "f.tacozip",
      "g.zip",
      "h.csv.gz",
      "i.csv.zst",
    ]) {
      const res = webMods.classifyWebFileFormat(file);
      assert.equal(res.supported, false, `expected ${file} to be unsupported`);
      assert.match(res.reason, /DripView Desktop/);
    }

    const sqliteMagic = new TextEncoder().encode("SQLite format 3\0extra");
    const dbSqlite = webMods.classifyWebFileFormat("mystery.db", sqliteMagic);
    assert.equal(dbSqlite.supported, false);
    assert.match(dbSqlite.reason, /SQLite/);

    const dbDuck = webMods.classifyWebFileFormat("analytics.db", new Uint8Array(32));
    assert.equal(dbDuck.supported, true);
    assert.equal(dbDuck.kind, "duckdb");
  });

  it("isolates concurrent DuckDBWasmProvider tabs on one shared blocking DuckDB-Wasm instance", async () => {
    const duckdb = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const bundles = {
      mvp: {
        mainModule: join(distDir, "duckdb-mvp.wasm"),
        mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
      },
      eh: {
        mainModule: join(distDir, "duckdb-eh.wasm"),
        mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
      },
    };
    const sharedDb = await duckdb.createDuckDB(
      bundles,
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    let getCalls = 0;
    const getSharedDb = async () => {
      getCalls += 1;
      return sharedDb;
    };

    const csv1 = new TextEncoder().encode("id,name\n1,Alice\n2,Bob\n");
    const csv2 = new TextEncoder().encode("id,city\n10,Berlin\n");
    const extra = new TextEncoder().encode("id,role\n1,admin\n");

    const origCwd = process.cwd();
    const tmpDir = mkdtempSync(join(tmpdir(), "dripview-web-test-"));
    process.chdir(tmpDir);
    let p1;
    let p2;
    try {
      p1 = new webMods.DuckDBWasmProvider({
        fileName: "data.csv",
        filePath: "vfs://one/data.csv",
        bytes: csv1,
        getSharedDb,
      });
      p2 = new webMods.DuckDBWasmProvider({
        fileName: "data.csv",
        filePath: "vfs://two/data.csv",
        bytes: csv2,
        getSharedDb,
      });

      await p1.connect();
      await p2.connect();
      assert.equal(getCalls, 2);

      const s1 = await p1.getSchema();
      const s2 = await p2.getSchema();
      assert.equal(s1.tables[0].name, "data");
      assert.deepEqual(s1.tables[0].columns.map((c) => c.name), ["id", "name"]);
      assert.equal(s1.tables[0].rowCount, 2);
      assert.equal(s2.tables[0].name, "data");
      assert.deepEqual(s2.tables[0].columns.map((c) => c.name), ["id", "city"]);
      assert.equal(s2.tables[0].rowCount, 1);

      const d1 = await p1.getTableData("data", 0, "id", "DESC");
      assert.equal(d1.rows[0][1], "Bob");
      const d2 = await p2.getTableData("data", 0);
      assert.equal(d2.rows[0][1], "Berlin");

      // Attach & export on tab 1
      const alias = await p1.attachFileBuffer("roles.csv", "roles", extra);
      assert.equal(alias, "roles");
      const joined = await p1.runQuery(
        'SELECT d.name, r.role FROM "data" d JOIN "roles" r ON d.id = r.id'
      );
      assert.deepEqual(joined.rows, [["Alice", "admin"]]);

      const csvOut = await p1.exportQueryToBytes('SELECT id, name FROM "data" ORDER BY id', "csv");
      assert.match(new TextDecoder().decode(csvOut), /Alice/);

      // Disposing tab 1 must leave tab 2 healthy on the shared instance.
      p1.dispose();
      const stillAlive = await p2.runQuery('SELECT city FROM "data"');
      assert.deepEqual(stillAlive.rows, [["Berlin"]]);
    } finally {
      p1?.dispose();
      p2?.dispose();
      process.chdir(origCwd);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("WebSessionController drives schema, queries, filters, sort, snapshot diff, summary, attach, and export", async () => {
    const uiMsgs = [];
    const exports = [];
    const clipboard = [];
    const savedHistory = [];
    let mockProvider = null;

    const controller = new webMods.WebSessionController({
      postToUi: (m) => uiMsgs.push(m),
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: (format, defaultFileName, bytes) =>
          exports.push({ format, defaultFileName, size: bytes.byteLength }),
        writeClipboard: (text) => clipboard.push(text),
        saveHistory: (history) => savedHistory.push(history),
        notify: () => {},
      },
      createProvider: (init) => {
        mockProvider = createMockWebProvider({ fileName: init.fileName });
        return mockProvider;
      },
    });

    await controller.handleUiMessage({ type: "ready" });
    await controller.initFile({
      fileName: "users.parquet",
      filePath: "vfs://users.parquet",
      bytes: new Uint8Array([1, 2, 3]),
    });

    const caps = uiMsgs.find((m) => m.type === "capabilities");
    assert.equal(caps.hasDripGrep, false);
    assert.equal(caps.hasAiChat, false);

    const schemaMsg = uiMsgs.find((m) => m.type === "schemaLoaded");
    assert.equal(schemaMsg.schema.tables[0].name, "users");

    const initialResult = uiMsgs.find((m) => m.type === "queryResult");
    assert.equal(initialResult.rows.length, 3);
    assert.equal(initialResult.table, "users");

    // Filter
    await controller.handleUiMessage({
      type: "filterQueryResult",
      resultId: initialResult.resultId,
      filters: [{ id: "f1", column: "name", op: "eq", value: "Bob" }],
    });
    const filtered = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
    assert.equal(filtered.rows.length, 1);
    assert.equal(filtered.rows[0][1], "Bob");

    // Sort
    await controller.handleUiMessage({
      type: "sortQueryResult",
      resultId: filtered.resultId,
      sortColumn: "score",
      sortDir: "DESC",
    });

    // Run custom query + history
    await controller.handleUiMessage({
      type: "runQuery",
      sql: "SELECT * FROM users",
    });
    const custom = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
    assert.equal(custom.rows.length, 2);
    assert.equal(savedHistory.at(-1)[0], "SELECT * FROM users");

    // Column summary (in-memory on custom query result)
    await controller.handleUiMessage({
      type: "getColumnSummary",
      column: "score",
      resultId: custom.resultId,
    });
    const summaryMsg = uiMsgs.find((m) => m.type === "columnSummary");
    assert.equal(summaryMsg.column, "score");
    assert.ok(summaryMsg.summary);
    assert.equal(summaryMsg.summary.totalRows, 2);

    // Snapshot & compare
    await controller.handleUiMessage({ type: "takeSnapshot" });
    assert.ok(uiMsgs.some((m) => m.type === "snapshotSaved"));
    await controller.handleUiMessage({
      type: "compareSnapshot",
      onlyChanges: false,
    });
    const diffMsg = uiMsgs.find((m) => m.type === "diffResult");
    assert.equal(diffMsg.engine, "memory");
    assert.equal(diffMsg.summary.unchanged, 2);

    // Copy page as CSV
    await controller.handleUiMessage({ type: "copyPage", format: "csv" });
    assert.match(clipboard.at(-1), /^id,name,score\n1,Alice,10\.5/);

    // Attach second file
    await controller.attachFileData("extra.csv", new Uint8Array([97, 98, 99]));
    assert.equal(mockProvider.attachedCalls.length, 1);
    assert.equal(
      uiMsgs.filter((m) => m.type === "schemaLoaded").at(-1).schema.tables.length,
      2
    );

    // Export
    await controller.handleUiMessage({ type: "exportToFile", format: "parquet" });
    assert.equal(exports.length, 1);
    assert.equal(exports[0].format, "parquet");
    assert.equal(exports[0].defaultFileName, "users_export.parquet");

    controller.handleExportResult({ ok: true, path: "vfs://users_export.parquet" });
    assert.ok(uiMsgs.some((m) => m.type === "exportComplete"));

    controller.dispose();
  });

  it("mounts real dist/webview.js with WebSessionController in happy-dom", async () => {
    const html = webMods.renderViewerDocumentHtml({
      filePath: "vfs://users.parquet",
      displayLabel: "users.parquet",
      styleHref: "https://dripview.local/style.css",
      scriptHref: "https://dripview.local/webview.js",
      editorHref: "https://dripview.local/editor.js",
      nonce: "testnonce",
      csp: "default-src 'none';",
      modKey: "Ctrl",
      initialLoading: true,
    });

    const win = new Window({
      url: "https://dripview.local/",
      width: 1280,
      height: 800,
      settings: {
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
      },
    });
    win.document.write(html);
    win.document.close();
    win.document.getElementById("query-editor")?.removeAttribute("data-editor-src");
    if (typeof win.HTMLElement.prototype.scrollIntoView !== "function") {
      win.HTMLElement.prototype.scrollIntoView = () => {};
    }

    const uiListeners = new Set();
    const controller = new webMods.WebSessionController({
      postToUi: (msg) => {
        for (const cb of [...uiListeners]) cb(msg);
      },
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: () => {},
        writeClipboard: () => {},
        saveHistory: () => {},
        notify: () => {},
      },
      createProvider: (init) => createMockWebProvider({ fileName: init.fileName }),
    });

    win.__DRIPVIEW_BRIDGE__ = {
      postMessage(msg) {
        void controller.handleUiMessage(msg);
      },
      onMessage(cb) {
        uiListeners.add(cb);
        return () => uiListeners.delete(cb);
      },
    };

    win.eval(webviewBundleCode);

    await controller.initFile({
      fileName: "users.parquet",
      filePath: "vfs://users.parquet",
      bytes: new Uint8Array([1, 2, 3]),
    });

    await waitFor(
      () => win.document.querySelectorAll("#data-grid tbody tr").length === 3,
      4000,
      "3 grid rows rendered by webview.js via WebSessionController"
    );

    assert.equal(win.document.getElementById("ask-ai-btn").style.display, "none");
    assert.equal(win.document.getElementById("loading").style.display, "none");
    assert.equal(win.document.getElementById("loading-message").style.display, "none");
    assert.match(win.document.getElementById("table-list").textContent, /users/);
    assert.match(win.document.getElementById("data-grid").textContent, /Alice/);

    controller.dispose();
    win.happyDOM.close();
  });

  it("supports DuckDBWasmProvider scratchpad DDL schema refresh and auto-load on attach", async () => {
    const duckdb = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const bundles = {
      mvp: {
        mainModule: join(distDir, "duckdb-mvp.wasm"),
        mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
      },
      eh: {
        mainModule: join(distDir, "duckdb-eh.wasm"),
        mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
      },
    };
    const sharedDb = await duckdb.createDuckDB(
      bundles,
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    const messages = [];
    const session = new webMods.WebSessionController({
      postToUi: (msg) => messages.push(msg),
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: () => {},
        writeClipboard: () => {},
        saveHistory: () => {},
        notify: () => {},
      },
      createProvider: (init) =>
        new webMods.DuckDBWasmProvider({
          fileName: init.fileName,
          filePath: init.filePath,
          bytes: init.bytes,
          remoteUrl: init.remoteUrl,
          scratchpad: init.scratchpad,
          getSharedDb: async () => sharedDb,
        }),
    });
    try {
      await session.handleUiMessage({ type: "ready" });
      await session.initFile({
        fileName: "SQL Scratchpad",
        filePath: "dripview-scratchpad://session/1",
        scratchpad: true,
      });

      const initialSchema = messages.find((m) => m.type === "schemaLoaded");
      assert.ok(initialSchema, "initial schemaLoaded emitted");
      assert.equal(initialSchema.schema.tables.length, 0);

      messages.length = 0;
      await session.handleUiMessage({
        type: "runQuery",
        sql: "CREATE OR REPLACE TEMP TABLE pg_scratch_t AS SELECT 42 AS answer",
      });
      const afterDdl = messages.find((m) => m.type === "schemaLoaded");
      assert.ok(afterDdl, "schemaLoaded emitted after CREATE TEMP TABLE");
      assert.ok(
        afterDdl.schema.tables.some((t) => t.name === "pg_scratch_t"),
        "pg_scratch_t appears in scratchpad schema"
      );

      // Attach a CSV into a fresh scratchpad and verify it auto-loads as the active grid.
      const attachMessages = [];
      const freshSession = new webMods.WebSessionController({
        postToUi: (msg) => attachMessages.push(msg),
        hostActions: {
          requestReload: () => {},
          requestAttachFile: () => {},
          saveExport: () => {},
          writeClipboard: () => {},
          saveHistory: () => {},
          notify: () => {},
        },
        createProvider: (init) =>
          new webMods.DuckDBWasmProvider({
            fileName: init.fileName,
            filePath: init.filePath,
            bytes: init.bytes,
            scratchpad: init.scratchpad,
            getSharedDb: async () => sharedDb,
          }),
      });
      try {
        await freshSession.handleUiMessage({ type: "ready" });
        await freshSession.initFile({
          fileName: "SQL Scratchpad 2",
          filePath: "dripview-scratchpad://session/2",
          scratchpad: true,
        });
        attachMessages.length = 0;
        const csvBytes = new TextEncoder().encode("id,name\n1,alice\n2,bob\n");
        await freshSession.attachFileData("people.csv", csvBytes);
        const queryMsg = attachMessages.find((m) => m.type === "queryResult");
        assert.ok(queryMsg, "attaching into empty scratchpad auto-loads first table");
        assert.equal(queryMsg.rows.length, 2);
      } finally {
        freshSession.dispose();
      }
    } finally {
      session.dispose();
    }
  });

  it("produces expected web build artifacts when build:web has run", () => {
    const webDir = join(REPO_ROOT, "dist", "web");
    if (!existsSync(webDir)) {
      if (process.env.DRIPVIEW_REQUIRE_WEB_DIST === "1") {
        assert.fail(
          "dist/web is missing while DRIPVIEW_REQUIRE_WEB_DIST=1 (run npm run build:web)"
        );
      }
      return; // Skip when desktop build cleaned dist/web
    }
    for (const rel of [
      "dist/web/extension.js",
      "dist/web/wasm/duckdb-eh.wasm",
      "dist/webview.js",
      "dist/editor.js",
    ]) {
      assert.equal(existsSync(join(REPO_ROOT, rel)), true, `missing ${rel}`);
    }
    assert.equal(
      existsSync(join(REPO_ROOT, "dist/web/runtime.js")),
      false,
      "shared-host architecture must not emit dist/web/runtime.js"
    );
    assert.equal(
      existsSync(join(REPO_ROOT, "dist/web/wasm/duckdb-browser-eh.worker.js")),
      false,
      "shared-host architecture must not bundle duckdb-browser-eh.worker.js"
    );
    assert.equal(
      existsSync(join(REPO_ROOT, "dist/extension.js")),
      false,
      "web build should not leave desktop dist/extension.js behind"
    );
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts?.["package:web"], "node scripts/package-web.mjs");
    assert.equal(pkg.dependencies?.["@duckdb/duckdb-wasm"], undefined);
  });

  it("extracts PNG image cells from BLOB and STRUCT columns in DuckDB-Wasm and WebSessionController", async () => {
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const duckHex = Buffer.from(pngB64, "base64")
      .toString("hex")
      .replace(/(..)/g, "\\x$1");
    const tmpDir = mkdtempSync(join(tmpdir(), "dripview-web-img-"));
    const pqPath = join(tmpDir, "web_images.parquet");
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    await conn.run(
      `COPY (
         SELECT 1 AS id,
                '${duckHex}'::BLOB AS raw_img,
                {'bytes': '${duckHex}'::BLOB, 'path': 'wasm_cat.png'} AS hf_img
       ) TO '${pqPath.replace(/\\/g, "/")}' (FORMAT PARQUET)`
    );
    conn.closeSync();
    inst.closeSync();

    const duckdb = require("@duckdb/duckdb-wasm/blocking");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const sharedDb = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: join(distDir, "duckdb-mvp.wasm"),
          mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
        },
        eh: {
          mainModule: join(distDir, "duckdb-eh.wasm"),
          mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    const bytes = new Uint8Array(readFileSync(pqPath));
    const posted = [];
    const session = new webMods.WebSessionController({
      postToUi: (msg) => posted.push(msg),
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: () => {},
        writeClipboard: () => {},
        saveHistory: () => {},
        notify: () => {},
      },
      createProvider: (init) =>
        new webMods.DuckDBWasmProvider({
          fileName: init.fileName,
          filePath: init.filePath,
          bytes: init.bytes,
          getSharedDb: async () => sharedDb,
        }),
    });

    try {
      await session.initFile({ fileName: "web_images.parquet", filePath: "web_images.parquet", bytes });
      await session.handleUiMessage({ type: "ready" });
      const qr = posted.find((m) => m.type === "queryResult");
      assert.ok(qr?.imageCells?.length === 2, `expected 2 imageCells from DuckDB-Wasm, got ${JSON.stringify(qr?.imageCells)}`);
      const blobBadge = qr.imageCells.find((b) => b.col === 1);
      assert.equal(blobBadge?.mime, "image/png");

      await session.handleUiMessage({
        type: "getCellValue",
        resultId: qr.resultId,
        row: 0,
        col: 1,
      });
      const cvBlob = posted.filter((m) => m.type === "cellValue").at(-1);
      assert.equal(cvBlob?.image?.dataUrl, `data:image/png;base64,${pngB64}`);

      const structBadge = qr.imageCells.find((b) => b.col === 2);
      assert.equal(structBadge?.path, "wasm_cat.png");
      await session.handleUiMessage({
        type: "getCellValue",
        resultId: qr.resultId,
        row: 0,
        col: 2,
      });
      const cvStruct = posted.filter((m) => m.type === "cellValue").at(-1);
      assert.equal(cvStruct?.image?.dataUrl, `data:image/png;base64,${pngB64}`);
    } finally {
      session.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sets totalRowsEstimated on uncounted multi-page CSV and resolves exact count on single-page CSV", async () => {
    const duckdb = require("@duckdb/duckdb-wasm/blocking");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const sharedDb = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: join(distDir, "duckdb-mvp.wasm"),
          mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
        },
        eh: {
          mainModule: join(distDir, "duckdb-eh.wasm"),
          mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    // 15 rows -> pageSize 10 triggers hasMore=true, unknown total (-1) with totalRowsEstimated=true
    const csvLines = ["id,val", ...Array.from({ length: 15 }, (_, i) => `${i},${i * 2}`)];
    const bytes = new TextEncoder().encode(csvLines.join("\n"));
    const provider = new webMods.DuckDBWasmProvider({
      fileName: "items.csv",
      filePath: "items.csv",
      bytes,
      getSharedDb: async () => sharedDb,
    });
    try {
      await provider.connect();
      const schema = await provider.getSchema({ lazyCounts: true });
      const tbl = schema.tables[0].name;
      // Clear rowCountCache / schema rowCount to simulate lazy uncounted remote CSV
      schema.tables[0].rowCount = -1;
      schema.tables[0].rowCountEstimated = true;
      const p0 = await provider.getTableData(tbl, 0, undefined, undefined, undefined, 10);
      assert.equal(p0.hasMore, true);
      assert.equal(p0.rows.length, 10);
      if (p0.totalRows < 0) {
        assert.equal(p0.totalRowsEstimated, true);
      }
      // Last page discovers exact count
      const p1 = await provider.getTableData(tbl, 1, undefined, undefined, undefined, 10);
      assert.equal(p1.hasMore, false);
      assert.equal(p1.rows.length, 5);
      assert.equal(p1.totalRows, 15);
      assert.equal(p1.totalRowsEstimated, undefined);
    } finally {
      provider.dispose();
    }
  });

  it("executes DuckDB-Wasm getChartQuery (bar, line, histogram, scatter sampling) end-to-end", async () => {
    const duckdb = require("@duckdb/duckdb-wasm/blocking");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const sharedDb = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: join(distDir, "duckdb-mvp.wasm"),
          mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
        },
        eh: {
          mainModule: join(distDir, "duckdb-eh.wasm"),
          mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    const rows = ["cat,grp,dt,val,score"];
    for (let i = 0; i < 2100; i++) {
      const cat = `c${i % 4}`;
      const grp = `g${i % 8}`;
      const day = String((i % 28) + 1).padStart(2, "0");
      rows.push(`${cat},${grp},2026-03-${day},${i},${i * 2}`);
    }
    const bytes = new TextEncoder().encode(rows.join("\n"));
    const posted = [];
    const session = new webMods.WebSessionController({
      postToUi: (m) => posted.push(m),
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: () => {},
        writeClipboard: () => {},
        saveHistory: () => {},
        notify: () => {},
      },
      createProvider: (init) =>
        new webMods.DuckDBWasmProvider({
          fileName: init.fileName,
          filePath: init.filePath,
          bytes: init.bytes,
          getSharedDb: async () => sharedDb,
        }),
    });

    try {
      await session.initFile({ fileName: "charts.csv", filePath: "charts.csv", bytes });
      await session.handleUiMessage({ type: "ready" });
      const qr = posted.find((m) => m.type === "queryResult");
      assert.ok(qr);

      // Grouped bar
      await session.handleUiMessage({
        type: "getChartQuery",
        resultId: qr.resultId,
        requestKey: "w-bar",
        request: { chartType: "bar", xCol: "cat", yCol: "val", agg: "sum", groupCol: "grp", sort: "value_desc" },
      });
      const barRes = posted.at(-1);
      assert.equal(barRes.type, "chartResult");
      assert.equal(barRes.error, undefined);
      assert.equal(barRes.result.payload.kind, "category");
      assert.equal(barRes.result.payload.series.length, 7);

      // Date line
      await session.handleUiMessage({
        type: "getChartQuery",
        resultId: qr.resultId,
        requestKey: "w-line",
        request: { chartType: "line", xCol: "dt", yCol: "val", agg: "avg", dateGranularity: "auto" },
      });
      const lineRes = posted.at(-1);
      assert.equal(lineRes.type, "chartResult");
      assert.equal(lineRes.error, undefined);
      assert.equal(lineRes.result.payload.kind, "line");

      // Histogram
      await session.handleUiMessage({
        type: "getChartQuery",
        resultId: qr.resultId,
        requestKey: "w-hist",
        request: { chartType: "histogram", xCol: "val", agg: "none", bins: 10 },
      });
      const histRes = posted.at(-1);
      assert.equal(histRes.type, "chartResult");
      assert.equal(histRes.error, undefined);
      assert.equal(histRes.result.payload.kind, "histogram");
      assert.equal(histRes.result.payload.nonNullCount, 2100);

      // Scatter with reservoir sampling (>2000 rows)
      await session.handleUiMessage({
        type: "getChartQuery",
        resultId: qr.resultId,
        requestKey: "w-scatter",
        request: { chartType: "scatter", xCol: "val", yCol: "score", agg: "none" },
      });
      const scRes = posted.at(-1);
      assert.equal(scRes.type, "chartResult");
      assert.equal(scRes.error, undefined);
      assert.equal(scRes.result.payload.kind, "scatter");
      assert.equal(scRes.result.payload.totalPairs, 2100);
      assert.equal(scRes.result.payload.sampled, true);
      assert.equal(scRes.result.payload.series[0].points.length, 2000);
    } finally {
      session.dispose();
    }
  });

  it("WebSessionController emits sessionReset, preserves originalRows, supports applyToSql, fetches full snapshots, and wires promptCompareTable", async () => {
    const uiMsgs = [];
    const pickCalls = [];
    const getTableCalls = [];
    const runQueryCalls = [];
    const allRows = Array.from({ length: 15 }, (_, i) => [i + 1, `u${i + 1}`, (i + 1) * 10]);

    const controller = new webMods.WebSessionController({
      postToUi: (msg) => uiMsgs.push(msg),
      hostActions: {
        requestReload: () => {},
        requestAttachFile: () => {},
        saveExport: () => {},
        writeClipboard: () => {},
        saveHistory: () => {},
        notify: () => {},
        pickCompareTable: async (src, cands) => {
          pickCalls.push({ src, cands });
          return cands[0];
        },
      },
      createProvider: () => ({
        filePath: "vfs://t.csv",
        sourceLabel: "t.csv",
        sourceTooltip: "t.csv",
        engineKind: "duckdb",
        canAttachFiles: true,
        connect: async () => {},
        reconnect: async () => {},
        dispose: () => {},
        interrupt: () => {},
        getSchema: async () => ({
          tables: [
            { name: "t1", rowCount: 15, columns: [{ name: "id", type: "BIGINT" }, { name: "name", type: "VARCHAR" }, { name: "val", type: "BIGINT" }] },
            { name: "t2", rowCount: 15, columns: [{ name: "id", type: "BIGINT" }, { name: "name", type: "VARCHAR" }, { name: "val", type: "BIGINT" }] },
          ],
        }),
        getTableData: async (_t, page, _sc, _sd, _st, pageSize) => {
          getTableCalls.push({ page, pageSize });
          const start = page * pageSize;
          return {
            columns: [{ name: "id", type: "BIGINT" }, { name: "name", type: "VARCHAR" }, { name: "val", type: "BIGINT" }],
            rows: allRows.slice(start, start + pageSize),
            totalRows: 15,
            hasMore: start + pageSize < 15,
            timeMs: 1,
          };
        },
        runQuery: async (sql) => {
          runQueryCalls.push(sql);
          if (sql.includes("DESCRIBE")) {
            return { columns: [{ name: "column_name", type: "VARCHAR" }, { name: "column_type", type: "VARCHAR" }], rows: [["id", "BIGINT"], ["name", "VARCHAR"], ["val", "BIGINT"]], totalRows: 3, timeMs: 1 };
          }
          if (sql.includes("__dripview_diff_cache")) {
            return { columns: [{ name: "a", type: "BIGINT" }], rows: [[1, 0, 2, 3, true]], totalRows: 1, timeMs: 1 };
          }
          return {
            columns: [{ name: "id", type: "BIGINT" }, { name: "name", type: "VARCHAR" }, { name: "val", type: "BIGINT" }],
            rows: allRows.slice(0, 3),
            totalRows: 3,
            timeMs: 1,
          };
        },
        countTableRows: async () => 6,
        attachFileBuffer: async () => "x",
        exportQueryToBytes: async () => new Uint8Array(),
      }),
    });

    try {
      await controller.handleUiMessage({ type: "ready" });
      await controller.initFile({
        fileName: "t.csv",
        filePath: "vfs://t.csv",
        bytes: new Uint8Array([1]),
        defaultPageSize: 10,
      });
      assert.ok(uiMsgs.some((m) => m.type === "sessionReset"));

      // Snapshot on table fetches up to SNAPSHOT_MAX_ROWS (not just page 0)
      await controller.handleUiMessage({ type: "takeSnapshot" });
      const snapSaved = uiMsgs.find((m) => m.type === "snapshotSaved");
      assert.equal(snapSaved.rowCount, 15);
      assert.ok(getTableCalls.some((c) => c.pageSize === 10000));

      // Non-wrappable query keeps originalRows across filter & sort clear
      await controller.handleUiMessage({ type: "runQuery", sql: "SUMMARIZE t1" });
      const qRes = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
      await controller.handleUiMessage({
        type: "filterQueryResult",
        resultId: qRes.resultId,
        filters: [{ id: "f1", column: "name", op: "eq", value: "u2" }],
      });
      const filt1 = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
      assert.equal(filt1.rows.length, 1);
      await controller.handleUiMessage({
        type: "filterQueryResult",
        resultId: filt1.resultId,
        filters: [],
      });
      const cleared = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
      assert.equal(cleared.rows.length, 3);

      // Wrappable query applyToSql bakes filter into baseSql
      await controller.handleUiMessage({ type: "runQuery", sql: "SELECT * FROM t1" });
      const wRes = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
      await controller.handleUiMessage({
        type: "filterQueryResult",
        resultId: wRes.resultId,
        filters: [{ id: "f2", column: "id", op: "eq", value: "1" }],
        applyToSql: true,
      });
      const baked = uiMsgs.filter((m) => m.type === "queryResult").at(-1);
      assert.match(baked.executedSql ?? "", /WHERE/i);

      // promptCompareTable picks t2 and preserves duplicateKeys boolean from sumRow[4]
      await controller.handleUiMessage({ type: "promptCompareTable", table: "t1" });
      assert.equal(pickCalls.length, 1);
      const diffMsg = uiMsgs.filter((m) => m.type === "diffResult").at(-1);
      assert.equal(diffMsg.duplicateKeys, true);
    } finally {
      controller.dispose();
    }
  });

  it("avoids DESCRIBE per page, stops double-executing failing SELECTs, and cleans up scratchpad tables", async () => {
    const duckdb = require("@duckdb/duckdb-wasm/blocking");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const sharedDb = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: join(distDir, "duckdb-mvp.wasm"),
          mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
        },
        eh: {
          mainModule: join(distDir, "duckdb-eh.wasm"),
          mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    const { DuckDBWasmProvider } = webMods;
    const provider = new DuckDBWasmProvider({
      fileName: "scratch_cleanup.sql",
      filePath: "dripview-scratch://cleanup-test",
      scratchpad: true,
      getSharedDb: async () => sharedDb,
    });
    await provider.connect();

    await provider.runQuery(
      "CREATE TABLE memory.main.wave3_scratch_tmp AS SELECT 1 AS id, 'a' AS grp UNION ALL SELECT 2, 'b'"
    );
    await provider.getSchema({ lazyCounts: true });

    // Intercept conn.query to verify DESCRIBE is skipped on pagination & failing SELECT runs once
    const queries = [];
    const origConnQuery = provider.conn.query.bind(provider.conn);
    provider.conn.query = (sql) => {
      queries.push(String(sql));
      return origConnQuery(sql);
    };

    await provider.getTableData("wave3_scratch_tmp", 0, undefined, undefined, undefined, 10);
    assert.equal(
      queries.some((q) => /^\s*DESCRIBE\b/i.test(q)),
      false,
      `unexpected DESCRIBE on pagination: ${JSON.stringify(queries)}`
    );

    queries.length = 0;
    await assert.rejects(() => provider.runQuery("SELECT * FROM nonexistent_table_wave3"));
    assert.equal(
      queries.length,
      1,
      `failing SELECT should execute once, got: ${JSON.stringify(queries)}`
    );

    provider.conn.query = origConnQuery;
    provider.dispose();

    // Verify user-created table was dropped on dispose
    const checkConn = sharedDb.connect();
    try {
      const checkRes = checkConn.query(
        "SELECT table_name FROM information_schema.tables WHERE table_catalog = 'memory' AND table_schema = 'main' AND table_name = 'wave3_scratch_tmp'"
      );
      assert.equal(checkRes.toArray().length, 0);
    } finally {
      checkConn.close();
    }
  });

  it("detaches internal __db_* catalog when disposing a DuckDBWasmProvider opened on a .duckdb file", async () => {
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const tmpDir = mkdtempSync(join(tmpdir(), "dripview-web-detach-"));
    const dbFile = join(tmpDir, "detach_test.duckdb");
    let dbBytes;
    try {
      const inst = await DuckDBInstance.create(":memory:");
      const conn = await inst.connect();
      try {
        const escaped = dbFile.replace(/\\/g, "/").replace(/'/g, "''");
        await conn.run(`
          SET storage_compatibility_version = 'v1.0.0';
          ATTACH '${escaped}' AS d;
          CREATE TABLE d.customers (id INTEGER PRIMARY KEY, name VARCHAR);
          INSERT INTO d.customers VALUES (1, 'Acme');
          CHECKPOINT d;
          DETACH d;
        `);
      } finally {
        conn.closeSync();
        inst.closeSync();
      }
      dbBytes = new Uint8Array(readFileSync(dbFile));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    const duckdb = require("@duckdb/duckdb-wasm/blocking");
    const distDir = join(REPO_ROOT, "node_modules/@duckdb/duckdb-wasm/dist");
    const sharedDb = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: join(distDir, "duckdb-mvp.wasm"),
          mainWorker: join(distDir, "duckdb-node-mvp.worker.cjs"),
        },
        eh: {
          mainModule: join(distDir, "duckdb-eh.wasm"),
          mainWorker: join(distDir, "duckdb-node-eh.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});

    const { DuckDBWasmProvider } = webMods;
    const provider = new DuckDBWasmProvider({
      fileName: "detach_test.duckdb",
      filePath: "detach_test.duckdb",
      bytes: dbBytes,
      getSharedDb: async () => sharedDb,
    });
    await provider.connect();
    const schema = await provider.getSchema({ lazyCounts: true });
    assert.deepEqual(
      schema.tables.map((t) => t.name),
      ["customers"]
    );
    const catalogBefore = schema.tables[0].catalog;
    assert.ok(catalogBefore && catalogBefore.startsWith("__db_"));

    provider.dispose();

    const checkConn = sharedDb.connect();
    try {
      const dbRes = checkConn.query(
        "SELECT database_name FROM duckdb_databases()"
      );
      const dbNames = dbRes
        .toArray()
        .map((r) => String(r.toJSON().database_name ?? ""));
      assert.equal(
        dbNames.includes(catalogBefore),
        false,
        `expected ${catalogBefore} to be detached, got: ${JSON.stringify(dbNames)}`
      );
      assert.equal(
        dbNames.some((n) => n.startsWith("__db_")),
        false,
        `unexpected leaked __db_* catalog(s): ${JSON.stringify(dbNames)}`
      );
    } finally {
      checkConn.close();
    }
  });
});
