import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import {
  REPO_ROOT,
  createMockContext,
  loadTestEnv,
} from "./harness.mjs";

let env;
let webviewBundleCode;

async function waitFor(predicate, timeoutMs = 4000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function mountWebview(opts = {}) {
  const mockWv = {
    cspSource: "vscode-webview://smoke",
    asWebviewUri: (uri) => uri,
  };
  const html = env.exports.ai.getViewerHtml(
    mockWv,
    env.mockVscode.Uri.file(REPO_ROOT),
    opts.filePath ?? "/tmp/sample.csv",
    opts.displayLabel
  );

  const win = new Window({
    url: "https://dripview.local/",
    width: opts.width ?? 1280,
    height: opts.height ?? 800,
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
    },
  });

  win.document.write(html);
  win.document.close();

  // Keep editor on the lightweight plain textarea instead of loading dist/editor.js.
  const editorEl = win.document.getElementById("query-editor");
  editorEl?.removeAttribute("data-editor-src");

  if (typeof win.HTMLElement.prototype.scrollIntoView !== "function") {
    win.HTMLElement.prototype.scrollIntoView = () => {};
  }

  const clipboardWrites = [];
  if (!win.navigator.clipboard) {
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          clipboardWrites.push(String(text));
        },
        readText: async () => "",
      },
    });
  }

  const posted = [];
  const listeners = new Set();
  win.__DRIPVIEW_BRIDGE__ = {
    postMessage(msg) {
      const normalized = JSON.parse(JSON.stringify(msg));
      posted.push(normalized);
      opts.onPostMessage?.(normalized);
    },
    onMessage(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  const send = (msg) => {
    for (const cb of [...listeners]) {
      cb(msg);
    }
  };

  win.eval(webviewBundleCode);

  return {
    win,
    document: win.document,
    posted,
    clipboardWrites,
    send,
    close: () => win.happyDOM.close(),
  };
}

before(async () => {
  const [testEnv, buildRes] = await Promise.all([
    loadTestEnv(),
    esbuild.build({
      entryPoints: [join(REPO_ROOT, "src", "webview", "main.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "es2022",
    }),
  ]);
  env = testEnv;
  webviewBundleCode = buildRes.outputFiles[0].text;
});

after(() => {
  env?.dispose();
});

describe("DripView webview DOM smoke tests", () => {
  it("boots, renders schema tree & grid, and switches between Table and Chart views", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send, win } = view;

      // 1. Ready handshake
      assert.deepEqual(posted[0], { type: "ready" });

      // 2. Capabilities toggle Ask AI button
      send({ type: "capabilities", hasDripGrep: true, hasAiChat: true });
      assert.equal(document.getElementById("ask-ai-btn").style.display, "");

      // 3. Schema tree rendering, filtering, and expansion
      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "orders",
              rowCount: 42,
              columns: [
                { name: "order_id", type: "INTEGER" },
                { name: "customer", type: "VARCHAR" },
              ],
            },
            {
              name: "products",
              rowCount: 12,
              columns: [
                { name: "sku", type: "VARCHAR" },
                { name: "price", type: "DOUBLE" },
              ],
            },
          ],
        },
      });
      assert.equal(document.querySelectorAll(".tree-table").length, 2);

      // Expand first table columns
      document.querySelector(".tree-toggle").click();
      const colNames = Array.from(
        document.querySelectorAll(".tree-col-name")
      ).map((el) => el.textContent);
      assert.deepEqual(colNames, ["order_id", "customer"]);

      // Filter to matching column, then non-matching needle
      const filterInput = document.getElementById("schema-filter");
      filterInput.value = "price";
      filterInput.dispatchEvent(new win.Event("input", { bubbles: true }));
      assert.equal(document.querySelectorAll(".tree-table").length, 1);
      assert.equal(
        document.querySelector(".tree-table").getAttribute("data-table"),
        "products"
      );

      filterInput.value = "does_not_exist";
      filterInput.dispatchEvent(new win.Event("input", { bubbles: true }));
      assert.equal(document.querySelectorAll(".tree-table").length, 0);
      assert.equal(
        document.querySelector(".table-empty")?.textContent,
        "No matching tables or columns"
      );

      filterInput.value = "";
      filterInput.dispatchEvent(new win.Event("input", { bubbles: true }));
      assert.equal(document.querySelectorAll(".tree-table").length, 2);

      // 4. Query result renders grid & enables actions
      send({
        type: "queryResult",
        resultId: 1,
        table: "orders",
        page: 0,
        pageSize: 100,
        totalRows: 2,
        timeMs: 4,
        columns: [
          { name: "order_id", type: "INTEGER" },
          { name: "customer", type: "VARCHAR" },
          { name: "amount", type: "DOUBLE" },
        ],
        rows: [
          [1, "Alice", 25.5],
          [2, "Bob", 40.0],
        ],
        activeSql: 'SELECT * FROM "orders"',
        exportSql: 'SELECT * FROM "orders"',
        canExport: true,
      });

      assert.equal(document.getElementById("empty-state").style.display, "none");
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      assert.equal(document.querySelectorAll("#data-grid tbody tr").length, 2);
      assert.equal(document.getElementById("export-csv-btn").disabled, false);
      assert.equal(document.getElementById("export-parquet-btn").disabled, false);
      assert.equal(document.getElementById("export-json-btn").disabled, false);
      assert.notEqual(
        document.getElementById("view-toggle-left").style.display,
        "none"
      );

      // 5. Table <-> Chart view switching (all rows loaded -> renders SVG immediately)
      document.getElementById("chart-view-btn").click();
      assert.equal(document.getElementById("chart-panel").style.display, "flex");
      assert.equal(document.getElementById("grid-wrapper").style.display, "none");
      assert.equal(
        document.getElementById("chart-view-btn").classList.contains("active"),
        true
      );
      assert.ok(
        document.querySelector("#chart-canvas svg"),
        "expected inline SVG chart when all rows are already loaded"
      );

      document.getElementById("table-view-btn").click();
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      assert.equal(document.getElementById("chart-panel").style.display, "none");
      assert.equal(
        document.getElementById("table-view-btn").classList.contains("active"),
        true
      );

      // 6. Clicking second table posts selectTable
      const beforeSelect = posted.length;
      document.querySelectorAll(".tree-table")[1].click();
      const selectMsg = posted
        .slice(beforeSelect)
        .find((m) => m.type === "selectTable");
      assert.equal(selectMsg?.table, "products");
    } finally {
      await view.close();
    }
  });

  it("renders diff toolbar, schema chips, key-column popover, and sidebar diff badges", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send, win } = view;

      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            { name: "Album", rowCount: 2, columns: [{ name: "AlbumId", type: "INTEGER" }] },
            {
              name: "Artist",
              rowCount: 2,
              columns: [
                { name: "ArtistId", type: "INTEGER" },
                { name: "Name", type: "VARCHAR" },
              ],
            },
            { name: "NewPromo", rowCount: 3, columns: [{ name: "PromoId", type: "INTEGER" }] },
            {
              name: "git_base.Legacy",
              catalog: "git_base",
              tableName: "Legacy",
              rowCount: 1,
              columns: [{ name: "Code", type: "VARCHAR" }],
            },
          ],
        },
      });

      send({
        type: "diffResult",
        engine: "duckdb",
        snapshotLabel: "HEAD",
        currentLabel: "Working Tree",
        activeTable: "Artist",
        onlyChanges: true,
        page: 0,
        pageSize: 100,
        totalRows: 2,
        keyColumns: ["ArtistId"],
        autoKeyColumns: ["ArtistId"],
        sharedColumns: ["ArtistId", "Name"],
        schemaChanges: {
          added: ["tag"],
          removed: ["legacy_code"],
          typeChanged: [{ name: "rating", oldType: "INTEGER", newType: "DOUBLE" }],
        },
        tables: [
          { name: "Album", status: "both", changeCount: 0 },
          { name: "Artist", status: "both", changeCount: 2 },
          { name: "NewPromo", status: "added", changeCount: 3 },
          { name: "Legacy", status: "removed", changeCount: 1 },
        ],
        summary: { added: 1, removed: 0, changed: 1, unchanged: 1 },
        columns: [
          { name: "ArtistId", type: "INTEGER", status: "both" },
          { name: "Name", type: "VARCHAR", status: "both" },
          { name: "tag", type: "VARCHAR", status: "added" },
          { name: "legacy_code", type: "VARCHAR", status: "removed" },
          { name: "rating", type: "DOUBLE", oldType: "INTEGER", status: "type_changed" },
        ],
        rows: [
          {
            rowIndex: 0,
            status: "changed",
            cells: [1, "AC/DC (New)", "rock", null, 5.0],
            changedCells: [{ col: 1, oldVal: "AC/DC", newVal: "AC/DC (New)" }],
          },
          {
            rowIndex: 1,
            status: "added",
            cells: [2, "New Band", "indie", null, 4.5],
          },
        ],
      });

      // Diff view active & schema chips rendered
      assert.equal(document.getElementById("diff-panel").style.display, "flex");
      assert.equal(document.getElementById("grid-wrapper").style.display, "none");
      assert.equal(document.getElementById("diff-view-btn").style.display, "");
      assert.equal(
        document.getElementById("diff-view-btn").classList.contains("active"),
        true
      );
      assert.ok(document.querySelector(".diff-schema-chip-added"));
      assert.ok(document.querySelector(".diff-schema-chip-removed"));
      assert.ok(document.querySelector(".diff-schema-chip-changed"));
      assert.ok(document.querySelector("#diff-grid .diff-row-changed"));
      assert.ok(document.querySelector("#diff-grid .diff-cell-changed"));

      // Sidebar diff badges (none for unchanged Album)
      const badgeByTable = new Map(
        Array.from(document.querySelectorAll(".table-diff-badge")).map((el) => [
          el.dataset.diffTable,
          el,
        ])
      );
      assert.equal(badgeByTable.has("Album"), false);
      assert.equal(badgeByTable.get("Artist")?.textContent, "Δ2");
      assert.equal(badgeByTable.get("Artist")?.classList.contains("is-active"), true);
      assert.equal(badgeByTable.get("NewPromo")?.textContent, "+3");
      assert.equal(badgeByTable.get("Legacy")?.textContent, "-1");

      // Clicking +3 badge sends updateDiffOptions and does NOT trigger selectTable
      const beforeBadgeClick = posted.length;
      badgeByTable.get("NewPromo").click();
      const badgeMsgs = posted.slice(beforeBadgeClick);
      assert.equal(badgeMsgs.some((m) => m.type === "selectTable"), false);
      assert.deepEqual(
        badgeMsgs.find((m) => m.type === "updateDiffOptions"),
        { type: "updateDiffOptions", table: "NewPromo", onlyChanges: true }
      );

      // Uncheck Only changes
      const beforeOnlyChanges = posted.length;
      const onlyChangesCb = document.getElementById("diff-only-changes");
      onlyChangesCb.checked = false;
      onlyChangesCb.dispatchEvent(new win.Event("change", { bubbles: true }));
      const onlyChangesMsg = posted
        .slice(beforeOnlyChanges)
        .find((m) => m.type === "updateDiffOptions");
      assert.equal(onlyChangesMsg?.onlyChanges, false);
      assert.equal(onlyChangesMsg?.page, 0);

      // Switch table via select dropdown
      const beforeTableSelect = posted.length;
      const tableSelect = document.getElementById("diff-table-select");
      tableSelect.value = "NewPromo";
      tableSelect.dispatchEvent(new win.Event("change", { bubbles: true }));
      const tableSelectMsg = posted
        .slice(beforeTableSelect)
        .find((m) => m.type === "updateDiffOptions");
      assert.equal(tableSelectMsg?.table, "NewPromo");

      // Key picker popover -> Positional
      const beforePos = posted.length;
      document.getElementById("diff-key-btn").click();
      const pop1 = document.querySelector(".diff-key-popover");
      assert.ok(pop1);
      pop1.querySelector(".diff-key-pos-btn").click();
      assert.equal(document.querySelector(".diff-key-popover"), null);
      const posMsg = posted
        .slice(beforePos)
        .find((m) => m.type === "updateDiffOptions");
      assert.deepEqual(posMsg?.keyColumns, []);

      // Key picker popover -> composite keys
      const beforeComp = posted.length;
      document.getElementById("diff-key-btn").click();
      const pop2 = document.querySelector(".diff-key-popover");
      assert.ok(pop2);
      pop2
        .querySelectorAll('input[type="checkbox"]')
        .forEach((cb) => {
          cb.checked = true;
        });
      const applyBtn = Array.from(pop2.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Apply keys"
      );
      assert.ok(applyBtn);
      applyBtn.click();
      const compMsg = posted
        .slice(beforeComp)
        .find((m) => m.type === "updateDiffOptions");
      assert.deepEqual(compMsg?.keyColumns, ["ArtistId", "Name"]);

      // Clicking Table tab from a direct Git diff tab (source empty) selects first table
      const beforeTabSwitch = posted.length;
      document.getElementById("table-view-btn").click();
      const switchSelectMsg = posted
        .slice(beforeTabSwitch)
        .find((m) => m.type === "selectTable");
      assert.equal(switchSelectMsg?.table, "Album");
    } finally {
      await view.close();
    }
  });

  it("renders filter chips, mirrors SQL with reset button, and supports Ctrl+Z view undo", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send, win } = view;

      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "orders",
              rowCount: 2,
              columns: [
                { name: "id", type: "INTEGER" },
                { name: "region", type: "VARCHAR" },
              ],
            },
          ],
        },
      });

      const initialFilter = { id: "f1", column: "region", op: "eq", value: "EU" };
      send({
        type: "queryResult",
        resultId: 1,
        table: "orders",
        page: 0,
        pageSize: 100,
        totalRows: 1,
        timeMs: 2,
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "region", type: "VARCHAR" },
        ],
        rows: [[1, "EU"]],
        filters: [initialFilter],
        canExport: true,
      });

      assert.equal(document.getElementById("filter-bar").style.display, "flex");
      assert.equal(document.querySelectorAll(".filter-chip").length, 1);
      // Hidden while SQL editor cleanly mirrors the table filters
      assert.equal(
        document.getElementById("filter-edit-sql-btn").style.display,
        "none"
      );
      assert.equal(
        document.getElementById("editor-reset-btn").style.display,
        "flex"
      );
      const textarea = document.querySelector("#query-editor textarea");
      assert.ok(textarea?.value.includes("WHERE"), `expected WHERE in ${textarea?.value}`);

      // Clear filters -> pushes filtered snapshot onto undo history on next result
      const beforeClear = posted.length;
      document.getElementById("filter-clear-btn").click();
      const clearMsg = posted
        .slice(beforeClear)
        .find((m) => m.type === "selectTable");
      assert.deepEqual(clearMsg?.filters, []);

      send({
        type: "queryResult",
        resultId: 2,
        table: "orders",
        page: 0,
        pageSize: 100,
        totalRows: 2,
        timeMs: 2,
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "region", type: "VARCHAR" },
        ],
        rows: [
          [1, "EU"],
          [2, "US"],
        ],
        canExport: true,
      });

      // Ctrl+Z restores previous filtered snapshot
      const beforeUndo = posted.length;
      document.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const undoMsg = posted
        .slice(beforeUndo)
        .find((m) => m.type === "selectTable");
      assert.deepEqual(undoMsg?.filters, [initialFilter]);
    } finally {
      await view.close();
    }
  });

  it("handles gitContext button, Iceberg snapshot selector, column inspector + Escape, and narrow sidebar auto-collapse", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send, win } = view;

      // gitContext
      send({
        type: "gitContext",
        ref: "HEAD",
        displayRef: "HEAD",
        workingFilePath: "/tmp/sample.csv",
      });
      const gitBtn = document.getElementById("git-unified-diff-btn");
      assert.equal(gitBtn.style.display, "inline-flex");
      const beforeGit = posted.length;
      gitBtn.click();
      assert.ok(
        posted.slice(beforeGit).some((m) => m.type === "openUnifiedGitDiff")
      );

      // Iceberg snapshot selector
      send({
        type: "datasetState",
        datasetKind: "iceberg",
        badgeLabel: "Iceberg",
        badgeTooltip: "Apache Iceberg dataset",
        activeSnapshotId: "111111111111",
        snapshots: [
          { snapshotId: "111111111111", sequenceNumber: 1, timestampMs: 1700000000000 },
          { snapshotId: "222222222222", sequenceNumber: 2, timestampMs: 1700003600000 },
        ],
      });
      assert.equal(document.getElementById("dataset-badge").textContent, "Iceberg");
      const snapSelect = document.getElementById("snapshot-select");
      assert.equal(snapSelect.style.display, "inline-flex");
      assert.equal(snapSelect.options.length, 3); // Latest + 2 snapshots
      const beforeSnap = posted.length;
      snapSelect.value = "222222222222";
      snapSelect.dispatchEvent(new win.Event("change", { bubbles: true }));
      assert.deepEqual(
        posted.slice(beforeSnap).find((m) => m.type === "selectDatasetSnapshot"),
        { type: "selectDatasetSnapshot", snapshotId: "222222222222" }
      );

      // Column inspector open + render summary + Escape close
      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "metrics",
              rowCount: 10,
              columns: [{ name: "score", type: "DOUBLE" }],
            },
          ],
        },
      });
      send({
        type: "queryResult",
        resultId: 1,
        table: "metrics",
        page: 0,
        pageSize: 100,
        totalRows: 3,
        timeMs: 1,
        columns: [{ name: "score", type: "DOUBLE" }],
        rows: [[10], [20], [30]],
        canExport: true,
      });

      const inspectBtn = document.querySelector(".col-inspect-btn");
      assert.ok(inspectBtn, "expected .col-inspect-btn on column header");
      const beforeInspect = posted.length;
      inspectBtn.click();
      assert.equal(document.getElementById("column-inspector").style.display, "flex");
      assert.ok(
        posted
          .slice(beforeInspect)
          .some((m) => m.type === "getColumnSummary" && m.column === "score")
      );

      send({
        type: "columnSummary",
        resultId: 1,
        column: "score",
        summary: {
          column: "score",
          columnType: "DOUBLE",
          typeFamily: "number",
          scope: "table",
          totalRows: 3,
          nonNullCount: 3,
          nullCount: 0,
          distinctCount: 3,
          min: "10",
          max: "30",
          mean: 20,
          median: 20,
          histogramKind: "numeric",
          histogram: [
            { low: 10, high: 20, count: 1, lowLabel: "10", highLabel: "20" },
            { low: 20, high: 30, count: 2, lowLabel: "20", highLabel: "30" },
          ],
          topValues: [{ value: "20", count: 1, pct: 33.3 }],
        },
      });
      assert.equal(
        document.getElementById("inspector-col-name").textContent,
        "score"
      );
      assert.ok(document.querySelector("#inspector-body svg"));

      document.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
      assert.equal(document.getElementById("column-inspector").style.display, "none");
    } finally {
      await view.close();
    }

    // Narrow viewport auto-collapses sidebar and expand button re-opens it
    const narrow = mountWebview({ width: 520 });
    try {
      const { document } = narrow;
      assert.equal(document.getElementById("sidebar").style.display, "none");
      assert.equal(
        document.getElementById("sidebar-expand-btn").style.display,
        "flex"
      );
      document.getElementById("sidebar-expand-btn").click();
      assert.equal(document.getElementById("sidebar").style.display, "flex");
    } finally {
      await narrow.close();
    }
  });

  it("wires a live DripViewSession to the real webview DOM over HostBridge and sorts via DuckDB", async () => {
    const csvPath = join(env.workDir, "webview-roundtrip.csv");
    writeFileSync(
      csvPath,
      "id,name,score\n1,Alice,30\n2,Bob,10\n3,Cara,20\n",
      "utf8"
    );

    let view;
    let msgHandler = null;
    const wvAdapter = {
      html: "",
      cspSource: "vscode-webview://smoke",
      asWebviewUri: (uri) => uri,
      async postMessage(msg) {
        if (view) {
          view.send(msg);
        }
        return true;
      },
      onDidReceiveMessage(cb) {
        msgHandler = cb;
        return { dispose() {} };
      },
    };

    const session = new env.exports.ai.DripViewSession(
      createMockContext(env.mockVscode),
      wvAdapter,
      env.mockVscode.Uri.file(csvPath)
    );
    try {
      await session.initialize();
      view = mountWebview({
        filePath: csvPath,
        onPostMessage(msg) {
          if (msgHandler) {
            void Promise.resolve(msgHandler(msg));
          }
        },
      });

      const { document } = view;
      await waitFor(
        () => document.querySelectorAll("#data-grid tbody tr").length === 3,
        4000,
        "initial 3 DuckDB rows in DOM"
      );

      const initialNames = Array.from(
        document.querySelectorAll("#data-grid tbody tr")
      ).map((tr) => tr.querySelectorAll("td")[2]?.textContent);
      assert.deepEqual(initialNames, ["Alice", "Bob", "Cara"]);

      // Click sortable score header -> DuckDB ORDER BY score ASC
      const scoreHeader = Array.from(
        document.querySelectorAll("#data-grid thead th.col-sortable")
      ).find((th) => th.textContent?.includes("score"));
      assert.ok(scoreHeader, "expected sortable score header");
      scoreHeader.click();

      await waitFor(
        () => {
          const names = Array.from(
            document.querySelectorAll("#data-grid tbody tr")
          ).map((tr) => tr.querySelectorAll("td")[2]?.textContent);
          return names.join(",") === "Bob,Cara,Alice";
        },
        4000,
        "sorted rows (Bob, Cara, Alice) from DuckDB"
      );
    } finally {
      session.dispose();
      await view?.close();
    }
  });
  it("includes img-src data: CSP, renders grid image pills, and opens inline image preview for non-truncated blob cells", async () => {
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const dataUrl = `data:image/png;base64,${pngB64}`;
    const view = mountWebview();
    try {
      const { document, posted, send } = view;
      const cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      assert.ok(
        cspMeta?.getAttribute("content")?.includes("img-src data:"),
        "CSP must allow img-src data:"
      );

      send({
        type: "queryResult",
        resultId: 7,
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "image", type: "BLOB" },
        ],
        rows: [[1, "\\x89504e470d0a1a0a"]],
        imageCells: [
          {
            row: 0,
            col: 1,
            mime: "image/png",
            formatLabel: "PNG",
            byteLength: 70,
            width: 1,
            height: 1,
            path: "cat.png",
          },
        ],
        totalRows: 1,
        timeMs: 1,
        table: "vision",
      });

      const pill = document.querySelector('td[data-row="0"][data-col="1"] .cell-image-pill');
      assert.ok(pill, "expected .cell-image-pill in grid cell");
      assert.ok(pill.textContent.includes("PNG"));
      assert.ok(pill.textContent.includes("cat.png"));

      // Double-click non-truncated image cell -> must still request getCellValue
      const td = document.querySelector('td[data-row="0"][data-col="1"]');
      td.dispatchEvent(new view.win.MouseEvent("dblclick", { bubbles: true }));
      const req = posted.find((m) => m.type === "getCellValue" && m.row === 0 && m.col === 1);
      assert.ok(req, "expected getCellValue for non-truncated blob image cell");

      // Host replies with image preview
      send({
        type: "cellValue",
        resultId: 7,
        row: 0,
        col: 1,
        value: "\\x89504e470d0a1a0a",
        image: {
          dataUrl,
          mime: "image/png",
          formatLabel: "PNG",
          byteLength: 70,
          width: 1,
          height: 1,
          path: "cat.png",
        },
      });

      const imgEl = document.getElementById("cell-preview-img");
      assert.ok(imgEl, "expected <img> inside cell preview modal");
      assert.equal(imgEl.getAttribute("src"), dataUrl);
      assert.equal(document.getElementById("cell-preview-img-dims")?.textContent, "1 × 1 px");
      assert.equal(document.getElementById("cell-preview-download")?.style.display, "");
      assert.equal(document.getElementById("cell-preview-body")?.style.display, "none");

      // Download button routes through host saveImage message
      const postedBeforeSave = posted.length;
      document.getElementById("cell-preview-download").click();
      const saveMsg = posted.slice(postedBeforeSave).find((m) => m.type === "saveImage");
      assert.ok(saveMsg, "expected saveImage message to host");
      assert.equal(saveMsg.fileName, "cat.png");
      assert.equal(saveMsg.dataUrl, dataUrl);

      // Raw toggle reveals raw text
      const rawBtn = document.getElementById("cell-preview-raw-toggle");
      rawBtn.click();
      assert.equal(document.getElementById("cell-preview-body")?.style.display, "");
      assert.equal(rawBtn.textContent, "Hide raw");

      // Close clears image stage
      document.getElementById("cell-preview-close").click();
      assert.equal(document.getElementById("cell-preview-media")?.style.display, "none");
      assert.equal(document.getElementById("cell-preview-download")?.style.display, "none");
    } finally {
      await view.close();
    }
  });
});
