import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import { REPO_ROOT } from "./harness.mjs";

let webMods;
let webviewBundleCode;

async function bundleCjs(entryCode) {
  const result = await esbuild.build({
    stdin: {
      contents: entryCode,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
  });
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", result.outputFiles[0].text);
  fn(() => ({}), mod, mod.exports);
  return mod.exports;
}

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
    async getTableData(table, page, sortCol, sortDir, _where, pageSize = 500, _isStale, filters) {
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
  before(async () => {
    webMods = await bundleCjs(`
      export { renderViewerDocumentHtml, getNonce } from "./src/viewerMarkup";
      export { formatBlob, quoteTableRef, safeJsonStringify, sanitizeValue } from "./src/duckdbFormatSpecs";
      export { formatPageAsCsv, formatPageAsJson, clampCopyRange } from "./src/shared/exportFormat";
      export { classifyWebFileFormat } from "./src/web/duckdbWasmProvider";
      export { WebSessionController } from "./src/web/webSession";
      export { WEB_SUPPORTED_EXTENSIONS, isWebHostToRuntimeMsg, bytesToBase64, base64ToBytes } from "./src/web/protocol";
    `);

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

  it("round-trips binary payloads with bytesToBase64/base64ToBytes across all byte values and >64 KiB buffers", () => {
    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) allBytes[i] = i;
    const rtSmall = webMods.base64ToBytes(webMods.bytesToBase64(allBytes));
    assert.deepEqual(rtSmall, allBytes);

    const large = new Uint8Array(80 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = (i * 31 + 7) & 0xff;
    const rtLarge = webMods.base64ToBytes(webMods.bytesToBase64(large));
    assert.equal(rtLarge.byteLength, large.byteLength);
    assert.deepEqual(rtLarge, large);
  });

  it("renders web viewer HTML with preScripts, body data attrs, and WASM CSP", () => {
    const html = webMods.renderViewerDocumentHtml({
      filePath: "gitlab://org/repo/data.parquet",
      displayLabel: "data.parquet",
      styleHref: "https://webview/style.css",
      scriptHref: "https://webview/webview.js",
      editorHref: "https://webview/editor.js",
      preScripts: ["https://webview/runtime.js"],
      bodyDataAttrs: {
        "wasm-url": "https://webview/duckdb-eh.wasm",
        "worker-url": "https://webview/duckdb-browser-eh.worker.js",
      },
      nonce: "abc123",
      csp: "default-src 'none'; script-src 'nonce-abc123' 'wasm-unsafe-eval'; worker-src blob:;",
      modKey: "Ctrl",
    });

    assert.match(html, /data-wasm-url="https:\/\/webview\/duckdb-eh\.wasm"/);
    assert.match(html, /data-worker-url="https:\/\/webview\/duckdb-browser-eh\.worker\.js"/);
    assert.match(html, /'wasm-unsafe-eval'/);
    assert.match(html, /worker-src blob:/);
    const runtimeIdx = html.indexOf("https://webview/runtime.js");
    const webviewIdx = html.indexOf("https://webview/webview.js");
    assert.ok(runtimeIdx > 0 && webviewIdx > runtimeIdx, "runtime.js must load before webview.js");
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
    assert.match(win.document.getElementById("table-list").textContent, /users/);
    assert.match(win.document.getElementById("data-grid").textContent, /Alice/);

    controller.dispose();
    win.happyDOM.close();
  });

  it("produces expected web build artifacts when build:web has run", () => {
    const webDir = join(REPO_ROOT, "dist", "web");
    if (!existsSync(webDir)) {
      return; // Skip when desktop build cleaned dist/web
    }
    for (const rel of [
      "dist/web/extension.js",
      "dist/web/runtime.js",
      "dist/web/wasm/duckdb-eh.wasm",
      "dist/web/wasm/duckdb-browser-eh.worker.js",
      "dist/webview.js",
      "dist/editor.js",
    ]) {
      assert.equal(existsSync(join(REPO_ROOT, rel)), true, `missing ${rel}`);
    }
    assert.equal(
      existsSync(join(REPO_ROOT, "dist/extension.js")),
      false,
      "web build should not leave desktop dist/extension.js behind"
    );
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts?.["package:web"], "node scripts/package-web.mjs");
    assert.equal(pkg.dependencies?.["@duckdb/duckdb-wasm"], undefined);
  });
});
