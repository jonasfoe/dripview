import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import { generatePlaygroundSamples } from "../generate-playground-samples.mjs";
import { REPO_ROOT } from "./harness.mjs";

const require = createRequire(import.meta.url);
const PLAYGROUND_DIST = join(REPO_ROOT, "dist", "playground");

async function bundleNodeCjs(entryCode) {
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
    alias: {
      "@duckdb/duckdb-wasm/browser-blocking": join(
        REPO_ROOT,
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"
      ),
    },
  });
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", result.outputFiles[0].text);
  fn(require, mod, mod.exports);
  return mod.exports;
}

describe("DripView Web Playground build & isolation", () => {
  it("emits complete static site bundle and keeps .vscodeignore clean", (t) => {
    if (!existsSync(join(PLAYGROUND_DIST, "index.html"))) {
      t.skip("dist/playground not built yet (run npm run build:playground)");
      return;
    }

    const requiredFiles = [
      "index.html",
      ".nojekyll",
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
    const pgIdx = html.indexOf('./playground.js');
    const wvIdx = html.indexOf('./webview.js');
    assert.ok(pgIdx >= 0, "index.html must load ./playground.js");
    assert.ok(wvIdx > pgIdx, "./playground.js must load before ./webview.js");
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
  let webMods;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "dripview-pg-samples-"));
    await generatePlaygroundSamples(tempDir);

    webMods = await bundleNodeCjs(`
      export { DuckDBWasmProvider } from "./src/web/duckdbWasmProvider";
      export { WebSessionController } from "./src/web/webSession";
    `);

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

  after(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function openSampleInSession(fileName) {
    const bytes = new Uint8Array(readFileSync(join(tempDir, fileName)));
    const messages = [];
    const session = new webMods.WebSessionController({
      postToUi: (msg) => messages.push(msg),
      hostActions: {
        requestReload() {},
        requestAttachFile() {},
        saveExport() {},
        writeClipboard() {},
        saveHistory() {},
        notify() {},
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
    });
    return { session, messages };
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
});

describe("DripView Web Playground DOM & bridge", () => {
  it("installs bridge, switches samples, toggles theme, and shows notifications", async () => {
    const mainMod = await bundleNodeCjs(`
      export { initPlayground } from "./src/playground/main";
    `);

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
    const mainMod = await bundleNodeCjs(`
      export { initPlayground } from "./src/playground/main";
    `);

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
    const mainMod = await bundleNodeCjs(`
      export { initPlayground } from "./src/playground/main";
    `);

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
