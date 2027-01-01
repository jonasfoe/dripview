import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { Window } from "happy-dom";
import { applyEarlyEmbedState } from "../../src/playground/embedInit";
import { initPlayground } from "../../src/playground/main";
import { parseEmbedDiagramFlag } from "../../src/playground/protocol";
import { DuckDBWasmProvider } from "../../src/web/duckdbWasmProvider";
import { WebSessionController } from "../../src/web/webSession";
import { generatePlaygroundSamples } from "../generate-playground-samples.mjs";
import { REPO_ROOT } from "./harness";

const require = createRequire(import.meta.url);
const PLAYGROUND_DIST = join(REPO_ROOT, "dist", "playground");
const webMods = { DuckDBWasmProvider, WebSessionController };
const mainMod = { initPlayground };
const embedMod = { applyEarlyEmbedState };

describe("DripView Web Playground build & isolation", () => {
  it("emits complete static site bundle and keeps .vscodeignore clean", (ctx) => {
    if (!existsSync(join(PLAYGROUND_DIST, "index.html"))) {
      if (process.env.DRIPVIEW_REQUIRE_PLAYGROUND_DIST === "1") {
        assert.fail(
          "dist/playground/index.html is missing while DRIPVIEW_REQUIRE_PLAYGROUND_DIST=1 (run npm run build:playground:prod)"
        );
      }
      ctx.skip("dist/playground not built yet (run npm run build:playground)");
      return;
    }

    const requiredFiles = [
      "index.html",
      ".nojekyll",
      "embed-init.js",
      "playground.js",
      "worker.js",
      "webview.js",
      "editor.js",
      "style.css",
      "playground.css",
      "icon.png",
      "og-preview.png",
      "wasm/duckdb-eh.wasm",
      "samples/sales_analytics.parquet",
      "samples/warehouse.duckdb",
      "samples/api_traces.csv",
    ];
    for (const rel of requiredFiles) {
      assert.equal(
        existsSync(join(PLAYGROUND_DIST, rel)),
        true,
        `Missing playground asset: ${rel}`
      );
    }

    const html = readFileSync(join(PLAYGROUND_DIST, "index.html"), "utf8");
    const initIdx = html.indexOf('./embed-init.js');
    const pgIdx = html.indexOf('./playground.js');
    const wvIdx = html.indexOf('./webview.js');
    assert.ok(initIdx >= 0, "index.html must load ./embed-init.js");
    assert.ok(pgIdx > initIdx, "./embed-init.js must load before ./playground.js");
    assert.ok(wvIdx > pgIdx, "./playground.js must load before ./webview.js");
    for (const asset of [
      "embed-init.js",
      "playground.js",
      "webview.js",
      "editor.js",
      "style.css",
      "playground.css",
    ]) {
      const escaped = asset.replace(".", "\\.");
      assert.match(
        html,
        new RegExp(`\\./${escaped}\\?v=[0-9a-f]{8}`),
        `index.html must cache-bust ${asset} with ?v=<8-char hex>`
      );
    }
    assert.match(
      html,
      /data-worker-src="\.\/worker\.js\?v=[0-9a-f]{8}"/,
      "index.html must include content-hashed data-worker-src"
    );
    assert.match(html, /'wasm-unsafe-eval'/);
    assert.match(html, /worker-src 'self'/);
    assert.match(html, /connect-src 'self' data: blob: https:/);
    assert.match(html, /Public Remote \(HTTP\)/);
    assert.match(html, /playground-url-modal/);
    assert.match(html, /playground-sample-select/);
    assert.match(html, /playground-drop-overlay/);
    assert.match(html, /id="loading-message" style="display:flex"/);
    assert.match(html, /Compiling DuckDB-Wasm…/);
    assert.match(html, /One-time browser setup/);

    const ignore = readFileSync(join(REPO_ROOT, ".vscodeignore"), "utf8");
    assert.match(ignore, /^dist\/playground\/\*\*$/m);
    assert.match(ignore, /^src\/playground\/\*\*$/m);
    assert.match(ignore, /^tsconfig\.playground\.json$/m);
  });
});

describe("DripView Web Playground samples in DuckDB-Wasm", () => {
  let tempDir;
  let sharedDb;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "dripview-pg-samples-"));
    await generatePlaygroundSamples(tempDir);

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
    sharedDb = await duckdb.createDuckDB(
      bundles,
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME
    );
    await sharedDb.instantiate();
    sharedDb.open({});
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function openSampleInSession(fileName, opts = {}) {
    const bytes = new Uint8Array(readFileSync(join(tempDir, fileName)));
    const messages = [];
    const opened = [];
    const errors = [];
    const session = new webMods.WebSessionController({
      postToUi: (msg) => messages.push(msg),
      hostActions: {
        requestReload() {},
        requestAttachFile() {},
        saveExport() {},
        writeClipboard() {},
        saveHistory() {},
        notify() {},
        onFileOpened(name, tables) {
          opened.push({ fileName: name, tables });
        },
        onFileError(message, name) {
          errors.push({ message, fileName: name });
        },
      },
      createProvider: (init) =>
        new webMods.DuckDBWasmProvider({
          fileName: init.fileName,
          filePath: init.filePath,
          bytes: init.bytes,
          getSharedDb: async () => sharedDb,
        }),
    });
    await session.handleUiMessage({ type: "ready" });
    await session.initFile({
      fileName,
      filePath: fileName,
      bytes,
      ...(opts.initialTable ? { initialTable: opts.initialTable } : {}),
    });
    return { session, messages, opened, errors };
  }

  it("loads sales_analytics.parquet (1,200 rows)", async () => {
    const { session, messages } = await openSampleInSession(
      "sales_analytics.parquet"
    );
    try {
      const schemaMsg = messages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "schemaLoaded emitted");
      assert.equal(schemaMsg.schema.tables.length, 1);
      assert.equal(schemaMsg.schema.tables[0].rowCount, 1200);
      const colNames = schemaMsg.schema.tables[0].columns.map((c) => c.name);
      assert.ok(colNames.includes("revenue"));
      assert.ok(colNames.includes("nps_score"));
      assert.ok(colNames.includes("tags"));
    } finally {
      session.dispose();
    }
  });

  it("loads warehouse.duckdb (3 tables) and executes cross-table JOIN", async () => {
    const { session, messages } = await openSampleInSession("warehouse.duckdb");
    try {
      const schemaMsg = messages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "schemaLoaded emitted");
      const tableNames = schemaMsg.schema.tables.map((t) => t.tableName).sort();
      assert.deepEqual(tableNames, ["customers", "orders", "products"]);

      const ordersTbl = schemaMsg.schema.tables.find((t) => t.tableName === "orders");
      const customersTbl = schemaMsg.schema.tables.find((t) => t.tableName === "customers");
      const ordersRef = ordersTbl.catalog
        ? `"${ordersTbl.catalog}"."${ordersTbl.schema}"."${ordersTbl.tableName}"`
        : `"${ordersTbl.tableName}"`;
      const customersRef = customersTbl.catalog
        ? `"${customersTbl.catalog}"."${customersTbl.schema}"."${customersTbl.tableName}"`
        : `"${customersTbl.tableName}"`;

      messages.length = 0;
      await session.handleUiMessage({
        type: "runQuery",
        sql: `SELECT c.segment, count(*) AS cnt
              FROM ${ordersRef} o
              JOIN ${customersRef} c ON o.customer_id = c.customer_id
              GROUP BY c.segment
              ORDER BY cnt DESC`,
      });
      const resMsg = messages.find((m) => m.type === "queryResult");
      assert.ok(resMsg, "queryResult emitted for JOIN");
      assert.equal(resMsg.rows.length, 3);
      const total = resMsg.rows.reduce((sum, row) => sum + Number(row[1]), 0);
      assert.equal(total, 500);
    } finally {
      session.dispose();
    }
  });

  it("loads api_traces.csv (250 rows)", async () => {
    const { session, messages } = await openSampleInSession("api_traces.csv");
    try {
      const schemaMsg = messages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "schemaLoaded emitted");
      assert.equal(schemaMsg.schema.tables.length, 1);
      assert.equal(schemaMsg.schema.tables[0].rowCount, -1);
      const colNames = schemaMsg.schema.tables[0].columns.map((c) => c.name);
      assert.ok(colNames.includes("trace_id"));
      assert.ok(colNames.includes("latency_ms"));
      assert.ok(colNames.includes("service"));
      assert.ok(colNames.includes("tier"));
      const resMsg = messages.find((m) => m.type === "queryResult");
      assert.ok(resMsg, "queryResult emitted for initial CSV load");
      assert.equal(resMsg.rows.length, 250);
    } finally {
      session.dispose();
    }
  });

  it("loads requested initialTable and fires onFileOpened / onFileError accurately", async () => {
    const { session, messages, opened, errors } = await openSampleInSession(
      "warehouse.duckdb",
      { initialTable: "products" }
    );
    try {
      assert.equal(errors.length, 0);
      assert.equal(opened.length, 1);
      assert.equal(opened[0].fileName, "warehouse.duckdb");
      assert.deepEqual([...opened[0].tables].sort(), [
        "customers",
        "orders",
        "products",
      ]);
      const resMsg = messages.find((m) => m.type === "queryResult");
      assert.ok(resMsg, "queryResult emitted for initialTable=products");
      assert.equal(resMsg.table, "products");
    } finally {
      session.dispose();
    }

    const badOpened = [];
    const badErrors = [];
    const badSession = new webMods.WebSessionController({
      postToUi() {},
      hostActions: {
        requestReload() {},
        requestAttachFile() {},
        saveExport() {},
        writeClipboard() {},
        saveHistory() {},
        notify() {},
        onFileOpened(name, tables) {
          badOpened.push({ fileName: name, tables });
        },
        onFileError(message, name) {
          badErrors.push({ message, fileName: name });
        },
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
      await badSession.handleUiMessage({ type: "ready" });
      await badSession.initFile({
        fileName: "broken.xlsx",
        filePath: "broken.xlsx",
        bytes: new Uint8Array([1, 2, 3]),
      });
      assert.equal(badOpened.length, 0, "unsupported file must not emit onFileOpened");
      assert.equal(badErrors.length, 1, "unsupported file must emit onFileError");
      assert.equal(badErrors[0].fileName, "broken.xlsx");
    } finally {
      badSession.dispose();
    }
  });
});

describe("DripView Web Playground DOM & bridge", () => {
  it("installs bridge, switches samples, toggles theme, and shows notifications", async () => {

    const win = new Window({
      url: "https://jonasfoe.github.io/dripview/?sample=warehouse",
    });
    win.document.write(`<!DOCTYPE html><html><head><title>DripView</title></head><body>
      <select id="playground-sample-select">
        <option value="sales">Sales</option>
        <option value="warehouse">Warehouse</option>
        <option value="traces">Traces</option>
      </select>
      <button id="playground-open-btn"></button>
      <input id="playground-open-input" type="file" />
      <input id="playground-attach-input" type="file" />
      <button id="playground-theme-btn"></button>
      <div id="playground-drop-overlay"></div>
      <div id="playground-toast"></div>
      <div id="loading-message" style="display:flex">
        <div id="loading-title">Compiling DuckDB-Wasm…</div>
        <div id="loading-subtitle">One-time browser setup…</div>
      </div>
      <div class="sidebar-footer"><span class="db-name"></span></div>
    </body></html>`);

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
      Blob: globalThis.Blob,
      URL: globalThis.URL,
    };
    globalThis.window = win;
    globalThis.document = win.document;
    Object.defineProperty(globalThis, "navigator", {
      value: win.navigator,
      configurable: true,
    });

    const sent = [];
    const listeners = new Set();
    const fakeWorker = {
      postMessage(msg) {
        sent.push(msg);
      },
      addEventListener(_type, cb) {
        listeners.add(cb);
      },
    };
    const fakeFetch = async (url) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      url,
    });

    try {
      const { bridge } = mainMod.initPlayground({
        worker: fakeWorker,
        fetchImpl: fakeFetch,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
      });
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(win.__DRIPVIEW_BRIDGE__, bridge);
      assert.equal(sent[0].kind, "initWasm");
      assert.equal(sent[1].kind, "openFile");
      assert.equal(sent[1].fileName, "warehouse.duckdb");

      // Theme toggle flips data-theme attribute
      const initialTheme = win.document.documentElement.dataset.theme;
      win.document.getElementById("playground-theme-btn").click();
      assert.notEqual(win.document.documentElement.dataset.theme, initialTheme);

      // Sample selector change loads new sample
      const select = win.document.getElementById("playground-sample-select");
      select.value = "traces";
      select.dispatchEvent(new win.Event("change"));
      await new Promise((r) => setTimeout(r, 20));
      const traceOpen = sent.find(
        (m) => m.kind === "openFile" && m.fileName === "api_traces.csv"
      );
      assert.ok(traceOpen, "selecting traces sends openFile for api_traces.csv");

      // Toast notification
      for (const cb of listeners) {
        cb({ data: { kind: "notify", level: "info", message: "Saved locally" } });
      }
      const toast = win.document.getElementById("playground-toast");
      assert.equal(toast.textContent, "Saved locally");
      assert.equal(toast.classList.contains("visible"), true);

      // wasmReady transitions initial boot message
      for (const cb of listeners) {
        cb({ data: { kind: "wasmReady" } });
      }
      assert.equal(
        win.document.getElementById("loading-title").textContent,
        "Loading dataset…"
      );
      assert.equal(
        win.document.getElementById("loading-subtitle").textContent,
        "DuckDB-Wasm ready — opening file…"
      );

      // Forward uiMessage to bridge subscriber
      const received = [];
      bridge.onMessage((msg) => received.push(msg));
      for (const cb of listeners) {
        cb({ data: { kind: "uiMessage", msg: { type: "copied", message: "ok" } } });
      }
      assert.deepEqual(received, [{ type: "copied", message: "ok" }]);
    } finally {
      globalThis.window = prevGlobals.window;
      globalThis.document = prevGlobals.document;
      if (prevGlobals.navigatorDesc) {
        Object.defineProperty(globalThis, "navigator", prevGlobals.navigatorDesc);
      }
      globalThis.Blob = prevGlobals.Blob;
      globalThis.URL = prevGlobals.URL;
      await win.happyDOM.close();
    }
  });

  it("boots directly into a remote dataset when ?url= is provided", async () => {

    const remoteUri = "hf://datasets/nyu-mll/glue/sst2/validation-00000-of-00001.parquet";
    const win = new Window({
      url: `https://jonasfoe.github.io/dripview/?url=${encodeURIComponent(remoteUri)}`,
    });
    win.document.write(`<!DOCTYPE html><html><head><title>DripView</title></head><body>
      <select id="playground-sample-select">
        <optgroup label="Built-in (Offline)">
          <option value="sample:sales">Sales</option>
        </optgroup>
        <optgroup label="Public Remote (HTTP)">
          <option value="remote:hf-sst2">GLUE SST-2</option>
        </optgroup>
      </select>
      <div id="playground-toast"></div>
      <div id="loading-message" style="display:flex">
        <div id="loading-title">Compiling DuckDB-Wasm…</div>
        <div id="loading-subtitle">One-time browser setup…</div>
      </div>
      <div class="sidebar-footer"><span class="db-name"></span></div>
    </body></html>`);

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    };
    globalThis.window = win;
    globalThis.document = win.document;
    Object.defineProperty(globalThis, "navigator", {
      value: win.navigator,
      configurable: true,
    });

    const sent = [];
    const fakeWorker = {
      postMessage(msg) {
        sent.push(msg);
      },
      addEventListener() {},
    };

    try {
      mainMod.initPlayground({
        worker: fakeWorker,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
        }),
      });
      assert.equal(sent[0].kind, "initWasm");
      assert.equal(sent[1].kind, "openRemoteUrl");
      assert.equal(sent[1].rawUri, remoteUri);
      assert.equal(
        win.document.getElementById("playground-sample-select").value,
        "remote:hf-sst2"
      );
    } finally {
      globalThis.window = prevGlobals.window;
      globalThis.document = prevGlobals.document;
      if (prevGlobals.navigatorDesc) {
        Object.defineProperty(globalThis, "navigator", prevGlobals.navigatorDesc);
      }
      await win.happyDOM.close();
    }
  });

  it("opens shared modal in attach mode on requestAttachFile and posts attachRemoteUrl", async () => {

    const win = new Window({ url: "https://jonasfoe.github.io/dripview/" });
    win.document.write(`<!DOCTYPE html><html><head><title>DripView</title></head><body>
      <div id="playground-url-modal" aria-hidden="true">
        <h2 id="playground-url-modal-title">Open Remote Dataset</h2>
        <div id="playground-attach-local-row" hidden>
          <button id="playground-attach-local-btn" type="button">Choose Local File…</button>
        </div>
        <form id="playground-url-form">
          <input id="playground-url-input" type="text" />
          <button id="playground-url-submit-btn" type="submit">Open</button>
        </form>
      </div>
      <div id="playground-toast"></div>
    </body></html>`);

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    };
    globalThis.window = win;
    globalThis.document = win.document;
    Object.defineProperty(globalThis, "navigator", {
      value: win.navigator,
      configurable: true,
    });

    const sent = [];
    const listeners = [];
    const fakeWorker = {
      postMessage(msg) {
        sent.push(msg);
      },
      addEventListener(type, cb) {
        if (type === "message") listeners.push(cb);
      },
    };

    try {
      mainMod.initPlayground({
        worker: fakeWorker,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
        }),
      });

      for (const cb of listeners) {
        cb({ data: { kind: "requestAttachFile" } });
      }
      const modal = win.document.getElementById("playground-url-modal");
      assert.equal(modal.classList.contains("open"), true);
      assert.equal(
        win.document.getElementById("playground-url-modal-title").textContent,
        "Attach Data Source"
      );
      assert.equal(
        win.document.getElementById("playground-url-submit-btn").textContent,
        "Attach"
      );
      assert.equal(
        win.document.getElementById("playground-attach-local-row").hidden,
        false
      );

      const attachUri = "https://example.com/extra.parquet";
      win.document.getElementById("playground-url-input").value = attachUri;
      win.document
        .getElementById("playground-url-form")
        .dispatchEvent(new win.Event("submit", { cancelable: true }));

      const attachMsg = sent.find((m) => m.kind === "attachRemoteUrl");
      assert.ok(attachMsg, "submitting in attach mode posts attachRemoteUrl");
      assert.equal(attachMsg.rawUri, attachUri);
      assert.equal(modal.classList.contains("open"), false);
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      globalThis.window = prevGlobals.window;
      globalThis.document = prevGlobals.document;
      if (prevGlobals.navigatorDesc) {
        Object.defineProperty(globalThis, "navigator", prevGlobals.navigatorDesc);
      }
      await win.happyDOM.close();
    }
  });
});

describe("DripView Web Playground embed modes & postMessage v1 bridge", () => {
  it("applyEarlyEmbedState configures classes, idle state, and theme without touching localStorage", async () => {

    const cases = [
      {
        url: "https://jonasfoe.github.io/dripview/?embed=table&theme=light",
        mode: "table",
        idle: true,
        theme: "light",
        prefersLight: false,
        noDiagram: true,
      },
      {
        url: "https://jonasfoe.github.io/dripview/?embed=table&diagram=1",
        mode: "table",
        idle: true,
        theme: "dark",
        prefersLight: false,
        noDiagram: false,
      },
      {
        url: "https://jonasfoe.github.io/dripview/?embed=browser&sample=warehouse",
        mode: "browser",
        idle: false,
        theme: "dark",
        prefersLight: false,
        noDiagram: false,
      },
      {
        url: "https://jonasfoe.github.io/dripview/?embed=browser&diagram=0",
        mode: "browser",
        idle: true,
        theme: "dark",
        prefersLight: false,
        noDiagram: true,
      },
      {
        url: "https://jonasfoe.github.io/dripview/?embed=full&url=https://example.com/data.parquet",
        mode: "full",
        idle: false,
        theme: "light",
        prefersLight: true,
        noDiagram: false,
      },
    ];

    assert.equal(parseEmbedDiagramFlag("1"), true);
    assert.equal(parseEmbedDiagramFlag("true"), true);
    assert.equal(parseEmbedDiagramFlag("on"), true);
    assert.equal(parseEmbedDiagramFlag("0"), false);
    assert.equal(parseEmbedDiagramFlag("false"), false);
    assert.equal(parseEmbedDiagramFlag("off"), false);
    assert.equal(parseEmbedDiagramFlag(null), null);
    assert.equal(parseEmbedDiagramFlag("maybe"), null);

    for (const tc of cases) {
      const win = new Window({ url: tc.url });
      win.matchMedia = () => ({ matches: tc.prefersLight });
      let storageTouched = false;
      Object.defineProperty(win, "localStorage", {
        get() {
          storageTouched = true;
          throw new Error("localStorage must not be touched in embed mode");
        },
        configurable: true,
      });

      try {
        const mode = embedMod.applyEarlyEmbedState(win, win.document);
        assert.equal(mode, tc.mode);
        assert.equal(storageTouched, false);
        assert.equal(win.document.documentElement.classList.contains("pg-embed"), true);
        assert.equal(
          win.document.documentElement.classList.contains(`pg-embed-${tc.mode}`),
          true
        );
        assert.equal(win.document.documentElement.dataset.embedMode, tc.mode);
        assert.equal(
          win.document.documentElement.classList.contains("pg-embed-idle"),
          tc.idle
        );
        assert.equal(
          win.document.documentElement.classList.contains("pg-no-diagram"),
          tc.noDiagram
        );
        assert.equal(win.document.documentElement.dataset.theme, tc.theme);
      } finally {
        await win.happyDOM.close();
      }
    }
  });

  function setupEmbedHarness(url) {
    const win = new Window({ url });
    win.document.write(`<!DOCTYPE html><html><head><title>DripView</title></head><body>
      <div class="sidebar" id="sidebar"></div>
      <div class="query-bar"><button id="sidebar-expand-btn" type="button"></button></div>
      <div class="workspace-bar" id="workspace-bar"></div>
      <div id="empty-state-title">Select a table or run a query</div>
      <div id="loading" style="display:flex">
        <div id="loading-message" style="display:flex">
          <div id="loading-title">Compiling DuckDB-Wasm…</div>
          <div id="loading-subtitle">One-time browser setup…</div>
        </div>
      </div>
      <div id="playground-drop-overlay"></div>
      <div id="playground-toast"></div>
      <div class="sidebar-footer"><span class="db-name"></span></div>
    </body></html>`);

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    };
    globalThis.window = win;
    globalThis.document = win.document;
    Object.defineProperty(globalThis, "navigator", {
      value: win.navigator,
      configurable: true,
    });

    const parentMsgs = [];
    const parentWindow = {
      postMessage(msg) {
        parentMsgs.push(msg);
      },
    };
    const workerMsgs = [];
    const workerListeners = new Set();
    const fakeWorker = {
      postMessage(msg) {
        workerMsgs.push(msg);
      },
      addEventListener(type, cb) {
        if (type === "message") workerListeners.add(cb);
      },
    };

    const emitFromWorker = (data) => {
      for (const cb of workerListeners) {
        cb({ data });
      }
    };
    const emitFromParent = (data, source = parentWindow) => {
      win.dispatchEvent(new win.MessageEvent("message", { data, source }));
    };
    const cleanup = async () => {
      globalThis.window = prevGlobals.window;
      globalThis.document = prevGlobals.document;
      if (prevGlobals.navigatorDesc) {
        Object.defineProperty(globalThis, "navigator", prevGlobals.navigatorDesc);
      }
      await win.happyDOM.close();
    };

    return {
      win,
      parentMsgs,
      parentWindow,
      workerMsgs,
      emitFromWorker,
      emitFromParent,
      cleanup,
    };
  }

  it("boots idle in ?embed=table&theme=light, skips storage/history, validates source, and coalesces queued files", async () => {

    const h = setupEmbedHarness(
      "https://jonasfoe.github.io/dripview/?embed=table&theme=light"
    );
    let storageTouched = false;
    let replaceStateCalled = false;
    Object.defineProperty(h.win, "localStorage", {
      get() {
        storageTouched = true;
        throw new Error("localStorage must not be touched");
      },
      configurable: true,
    });
    h.win.history.replaceState = () => {
      replaceStateCalled = true;
    };

    try {
      mainMod.initPlayground({
        worker: {
          postMessage: (m) => h.workerMsgs.push(m),
          addEventListener: (_t, cb) => {
            if (_t === "message") {
              const origEmit = h.emitFromWorker;
              h.emitFromWorker = (d) => {
                origEmit(d);
                cb({ data: d });
              };
            }
          },
        },
        parentWindow: h.parentWindow,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
      });

      assert.deepEqual(h.parentMsgs, [{ type: "dripview:ready", version: 1 }]);
      assert.equal(h.workerMsgs.length, 1);
      assert.equal(h.workerMsgs[0].kind, "initWasm");
      assert.equal(h.win.document.documentElement.classList.contains("pg-embed-idle"), true);
      assert.equal(h.win.document.documentElement.dataset.theme, "light");
      assert.equal(
        h.win.document.getElementById("empty-state-title").textContent,
        "Waiting for dataset…"
      );

      // Ignore message from wrong source
      h.emitFromParent(
        {
          type: "dripview:openFile",
          fileName: "spoof.csv",
          bytes: new Uint8Array([1, 2]),
        },
        {}
      );
      assert.equal(h.parentMsgs.length, 1);

      // Queue two files before wasmReady; only the latest should open
      h.emitFromParent({
        type: "dripview:openFile",
        fileName: "first.csv",
        bytes: new Uint8Array([1, 2, 3]),
      });
      const secondBuf = new Uint8Array([9, 8, 7, 6]).buffer;
      h.emitFromParent({
        type: "dripview:openFile",
        fileName: "warehouse.duckdb",
        bytes: secondBuf,
        table: "orders",
      });
      assert.equal(
        h.win.document.documentElement.classList.contains("pg-embed-idle"),
        false
      );
      assert.equal(h.workerMsgs.filter((m) => m.kind === "openFile").length, 0);

      // Trigger wasmReady -> emits dripview:wasmReady and dispatches latest queued file
      h.emitFromWorker({ kind: "wasmReady" });
      assert.deepEqual(h.parentMsgs[1], {
        type: "dripview:wasmReady",
        version: 1,
      });
      const openedWorkerMsgs = h.workerMsgs.filter((m) => m.kind === "openFile");
      assert.equal(openedWorkerMsgs.length, 1);
      assert.equal(openedWorkerMsgs[0].fileName, "warehouse.duckdb");
      assert.equal(openedWorkerMsgs[0].initialTable, "orders");
      assert.deepEqual(openedWorkerMsgs[0].history, []);
      assert.deepEqual(Array.from(openedWorkerMsgs[0].bytes), [9, 8, 7, 6]);

      // Worker fileOpened -> parent dripview:fileOpened
      h.emitFromWorker({
        kind: "fileOpened",
        fileName: "warehouse.duckdb",
        tables: ["customers", "orders", "products"],
      });
      assert.deepEqual(h.parentMsgs[2], {
        type: "dripview:fileOpened",
        version: 1,
        fileName: "warehouse.duckdb",
        tables: ["customers", "orders", "products"],
      });

      // Live openUrl on warm iframe + live theme switch + saveHistory ignored
      const remoteUrl = "https://example.com/metrics.parquet";
      h.emitFromParent({
        type: "dripview:openUrl",
        url: remoteUrl,
        table: "metrics",
      });
      const urlMsg = h.workerMsgs.find((m) => m.kind === "openRemoteUrl");
      assert.ok(urlMsg);
      assert.equal(urlMsg.rawUri, remoteUrl);
      assert.equal(urlMsg.initialTable, "metrics");
      assert.deepEqual(urlMsg.history, []);

      h.emitFromParent({ type: "dripview:theme", theme: "dark" });
      assert.equal(h.win.document.documentElement.dataset.theme, "dark");

      h.emitFromWorker({ kind: "saveHistory", history: ["SELECT 1"] });

      // Error forwarding (invalid openFile, invalid openUrl, worker fileError)
      h.emitFromParent({
        type: "dripview:openFile",
        fileName: "bad.csv",
        bytes: "not-bytes",
      });
      h.emitFromParent({
        type: "dripview:openUrl",
        url: "ftp://example.com/nope.parquet",
      });
      h.emitFromWorker({
        kind: "fileError",
        message: "Corrupt parquet",
        fileName: "bad.parquet",
      });
      const errorMsgs = h.parentMsgs.filter((m) => m.type === "dripview:error");
      assert.equal(errorMsgs.length, 3);
      assert.equal(errorMsgs[0].fileName, "bad.csv");
      assert.equal(errorMsgs[1].fileName, "ftp://example.com/nope.parquet");
      assert.deepEqual(errorMsgs[2], {
        type: "dripview:error",
        version: 1,
        message: "Corrupt parquet",
        fileName: "bad.parquet",
      });

      assert.equal(storageTouched, false);
      assert.equal(replaceStateCalled, false);
    } finally {
      await h.cleanup();
    }
  });

  it("reparents sidebar expand button and disables drag-and-drop in ?embed=browser, keeps drag-and-drop in ?embed=full", async () => {

    const browserH = setupEmbedHarness(
      "https://jonasfoe.github.io/dripview/?embed=browser"
    );
    try {
      mainMod.initPlayground({
        worker: { postMessage() {}, addEventListener() {} },
        parentWindow: browserH.parentWindow,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
      });
      const expandBtn = browserH.win.document.getElementById("sidebar-expand-btn");
      const wsBar = browserH.win.document.getElementById("workspace-bar");
      assert.equal(expandBtn.parentElement, wsBar);
      assert.equal(wsBar.firstElementChild, expandBtn);

      const ev = new browserH.win.Event("dragenter", { cancelable: true });
      ev.dataTransfer = { types: ["Files"] };
      browserH.win.dispatchEvent(ev);
      assert.equal(
        browserH.win.document
          .getElementById("playground-drop-overlay")
          .classList.contains("active"),
        false
      );
    } finally {
      await browserH.cleanup();
    }

    const fullH = setupEmbedHarness(
      "https://jonasfoe.github.io/dripview/?embed=full"
    );
    try {
      mainMod.initPlayground({
        worker: { postMessage() {}, addEventListener() {} },
        parentWindow: fullH.parentWindow,
        wasmUrl: "https://jonasfoe.github.io/dripview/wasm/duckdb-eh.wasm",
      });
      const ev = new fullH.win.Event("dragenter", { cancelable: true });
      ev.dataTransfer = { types: ["Files"] };
      fullH.win.dispatchEvent(ev);
      assert.equal(
        fullH.win.document
          .getElementById("playground-drop-overlay")
          .classList.contains("active"),
        true
      );
    } finally {
      await fullH.cleanup();
    }
  });
});
