import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import {
  REPO_ROOT,
  createMockContext,
  loadTestEnv,
} from "./harness";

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

beforeAll(async () => {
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

afterAll(() => {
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

      // 5. Table <-> Chart view switching (dispatches getChartQuery and renders SVG on chartResult)
      const beforeChartClick = posted.length;
      document.getElementById("chart-view-btn").click();
      assert.equal(document.getElementById("chart-panel").style.display, "flex");
      assert.equal(document.getElementById("grid-wrapper").style.display, "none");
      assert.equal(
        document.getElementById("chart-view-btn").classList.contains("active"),
        true
      );
      const chartReq = posted
        .slice(beforeChartClick)
        .find((m) => m.type === "getChartQuery");
      assert.ok(chartReq, "expected getChartQuery message when opening chart view");
      send({
        type: "chartResult",
        resultId: chartReq.resultId,
        requestKey: chartReq.requestKey,
        result: {
          request: chartReq.request,
          xLabel: "name",
          yLabel: "SUM(id)",
          payload: {
            kind: "category",
            horizontal: false,
            categories: ["alpha", "beta"],
            series: [{ name: "SUM(id)", values: [1, 2] }],
            totalCategories: 2,
            omittedCategories: 0,
          },
          sql: 'SELECT "name", SUM("id") FROM "orders" GROUP BY 1',
        },
      });
      assert.ok(
        document.querySelector("#chart-canvas svg"),
        "expected inline SVG chart after chartResult arrives"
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
      const catSeg = document.querySelector(".inspector-cat-bar button.inspector-cat-seg.sparkline-cat-c0[data-top-idx=\"0\"]");
      assert.ok(catSeg, "expected clickable categorical proportion bar segment");
      assert.ok(
        document.querySelector(".inspector-top-btn .inspector-top-swatch.sparkline-cat-c0"),
        "expected matching color swatch on top-value row"
      );
      const postedBeforeCatFilter = posted.length;
      catSeg.click();
      const catFilterMsg = posted
        .slice(postedBeforeCatFilter)
        .find((m) => m.type === "selectTable");
      assert.ok(catFilterMsg, "expected clicking proportion bar segment to trigger filter");
      assert.equal(catFilterMsg.filters?.[0]?.column, "score");
      assert.equal(catFilterMsg.filters?.[0]?.op, "eq");
      assert.equal(catFilterMsg.filters?.[0]?.value, "20");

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

  it("renders inline column-header sparklines, toggles visibility, and opens inspector on click without sorting", async () => {
    const view = mountWebview();
    try {
      const { document, win, posted, send } = view;
      send({
        type: "queryResult",
        resultId: 42,
        columns: [
          { name: "score", type: "DOUBLE" },
          { name: "status", type: "VARCHAR" },
        ],
        rows: [
          [10, "open"],
          [20, "closed"],
          [null, "open"],
        ],
        totalRows: 3,
        timeMs: 2,
        table: "items",
        page: 0,
        pageSize: 500,
      });

      await waitFor(
        () => document.querySelectorAll("#data-grid thead .col-sparkline").length === 2,
        2000,
        "sparkline placeholders in headers"
      );

      // Webview requests sparklines for the rendered result
      const reqMsg = posted.find((m) => m.type === "getColumnSparklines");
      assert.ok(reqMsg, "expected getColumnSparklines request");
      assert.equal(reqMsg.resultId, 42);

      // Host sends sparkline data
      send({
        type: "columnSparklines",
        resultId: 42,
        sparklines: [
          {
            column: "score",
            typeFamily: "number",
            scope: "table",
            totalRows: 3,
            nonNullCount: 2,
            nullCount: 1,
            distinctCount: 2,
            min: "10",
            max: "20",
            bins: [1, 0, 0, 0, 0, 0, 0, 0, 0, 1],
          },
          {
            column: "status",
            typeFamily: "text",
            scope: "table",
            totalRows: 3,
            nonNullCount: 3,
            nullCount: 0,
            distinctCount: 2,
            topValues: [
              { value: "open", count: 2, pct: 66.7 },
              { value: "closed", count: 1, pct: 33.3 },
            ],
          },
        ],
      });

      assert.ok(
        document.querySelector('th[data-col-idx="0"] .sparkline-svg'),
        "numeric column should render SVG histogram"
      );
      assert.ok(
        document.querySelector('th[data-col-idx="1"] .sparkline-cat-bar'),
        "low-cardinality text column should render stacked category bar"
      );

      // Alt+Click on sparkline selects full column instead of opening Column Inspector
      const sparkEl = document.querySelector('th[data-col-idx="0"] .col-sparkline');
      const postedBeforeAltClick = posted.length;
      sparkEl.dispatchEvent(
        new win.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          altKey: true,
        })
      );
      const afterAltClick = posted.slice(postedBeforeAltClick);
      assert.equal(
        afterAltClick.some((m) => m.type === "getColumnSummary"),
        false,
        "Alt+Click on sparkline must not open Column Inspector"
      );
      assert.equal(
        document.querySelectorAll('tbody td[data-col="0"].cell-selected').length,
        3,
        "Alt+Click on sparkline should select the full column"
      );

      // Clicking sparkline opens Column Inspector without triggering column sort
      const postedBeforeClick = posted.length;
      sparkEl.click();
      const afterClick = posted.slice(postedBeforeClick);
      assert.ok(
        afterClick.some((m) => m.type === "getColumnSummary" && m.column === "score"),
        "expected getColumnSummary when clicking sparkline"
      );
      assert.equal(
        afterClick.some((m) => m.type === "selectTable" || m.type === "sortQueryResult"),
        false,
        "clicking sparkline must not trigger sort"
      );

      // Toolbar dropdown menu hides and restores sparklines with no data reload
      const toggleBtn = document.getElementById("sparklines-btn");
      assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");
      assert.ok(
        toggleBtn.textContent?.includes("· 3"),
        `expected exact row count badge on button, got: ${toggleBtn.textContent}`
      );
      toggleBtn.click();
      const offItem = Array.from(document.querySelectorAll(".sparklines-menu .dropdown-item")).find(
        (el) => el.textContent?.includes("Off (Hide sparklines)")
      );
      assert.ok(offItem, "expected Off item in sparklines menu");
      offItem.click();
      assert.equal(toggleBtn.getAttribute("aria-pressed"), "false");
      assert.equal(
        document.querySelectorAll("#data-grid thead .col-sparkline").length,
        0
      );
      toggleBtn.click();
      const fullItem = Array.from(document.querySelectorAll(".sparklines-menu .dropdown-item")).find(
        (el) => el.textContent?.includes("Full table")
      );
      assert.ok(fullItem, "expected Full table item in sparklines menu");
      fullItem.click();
      assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");
      assert.equal(
        document.querySelectorAll("#data-grid thead .col-sparkline").length,
        2
      );

      // Fresh mount respects settingsUpdated columnSparklines: false
      const view2 = mountWebview();
      try {
        view2.send({
          type: "settingsUpdated",
          settings: {
            semanticTypeColoring: true,
            columnHoverHighlight: true,
            columnSparklines: false,
            maxAutoColumnWidth: 380,
          },
        });
        view2.send({
          type: "queryResult",
          resultId: 1,
          columns: [{ name: "x", type: "INTEGER" }],
          rows: [[1]],
          totalRows: 1,
          timeMs: 1,
          table: "t",
        });
        assert.equal(
          view2.document.querySelectorAll("#data-grid thead .col-sparkline").length,
          0
        );
        assert.equal(
          view2.posted.some((m) => m.type === "getColumnSparklines"),
          false
        );
      } finally {
        await view2.close();
      }
    } finally {
      await view.close();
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

  it("never shows -1 rows, auto-pauses sparklines on remote/native tables, and labels sampled scope", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send } = view;
      // Remote multi-page table with unknown row count (-1)
      send({
        type: "queryResult",
        resultId: 10,
        columns: [{ name: "label", type: "BIGINT" }],
        rows: Array.from({ length: 50 }, () => [0]),
        totalRows: -1,
        totalRowsEstimated: true,
        hasMore: true,
        sparklinesAutoPaused: "remote",
        timeMs: 12,
        table: "diamonds",
        page: 0,
        pageSize: 50,
      });

      const statusText = document.getElementById("status-bar")?.textContent ?? "";
      assert.equal(statusText.includes("-1 rows"), false, `status bar must never show -1 rows: ${statusText}`);
      assert.ok(statusText.includes("50+ rows"), `expected 50+ rows, got: ${statusText}`);
      assert.ok(document.getElementById("exact-count-btn"), "expected Exact count button");

      // Sparklines auto-paused on open -> no auto request, button shows paused & enabled
      assert.equal(document.querySelectorAll("#data-grid thead .col-sparkline").length, 0);
      assert.equal(posted.some((m) => m.type === "getColumnSparklines"), false);
      const btn = document.getElementById("sparklines-btn");
      assert.equal(btn.disabled, false);
      assert.equal(btn.getAttribute("aria-pressed"), "false");
      assert.ok(btn.textContent?.includes("paused"), `expected paused label, got: ${btn.textContent}`);

      // Receiving columnSummary while paused must NOT inject sparkline headers
      send({
        type: "columnSummary",
        resultId: 10,
        column: "label",
        summary: {
          column: "label",
          columnType: "BIGINT",
          typeFamily: "number",
          scope: "table",
          totalRows: 100,
          nonNullCount: 100,
          nullCount: 0,
          distinctCount: 2,
          min: "0",
          max: "1",
        },
      });
      assert.equal(document.querySelectorAll("#data-grid thead .col-sparkline").length, 0);

      // Open menu and pick Sampled (50K rows) -> sends allowRemoteScan: true, mode: "sampled"
      btn.click();
      const sampledItem = Array.from(document.querySelectorAll(".sparklines-menu .dropdown-item")).find(
        (el) => el.textContent?.includes("Sampled (50K rows)")
      );
      assert.ok(sampledItem, "expected Sampled (50K rows) menu item");
      sampledItem.click();
      const optInReq = posted.find((m) => m.type === "getColumnSparklines" && m.resultId === 10);
      assert.ok(optInReq, "expected opt-in getColumnSparklines");
      assert.equal(optInReq.allowRemoteScan, true);
      assert.equal(optInReq.mode, "sampled");

      // Sampled response transparently updates button label
      send({
        type: "columnSparklines",
        resultId: 10,
        sparklines: [
          {
            column: "label",
            typeFamily: "number",
            scope: "sampled",
            totalRows: 50000,
            nonNullCount: 50000,
            nullCount: 0,
            distinctCount: 2,
            min: "0",
            max: "1",
            bins: [25000, 0, 0, 0, 0, 0, 0, 0, 0, 25000],
          },
        ],
      });
      assert.ok(btn.textContent?.includes("50K sample"), `expected 50K sample label, got: ${btn.textContent}`);

      // Opening the column inspector / receiving columnSummary must NOT overwrite header sparklines
      const sparkEl = document.querySelector("#data-grid thead .col-sparkline");
      assert.ok(sparkEl, "expected rendered .col-sparkline");
      const sparkHtmlBefore = sparkEl.innerHTML;
      const sparkTitleBefore = sparkEl.getAttribute("title");
      send({
        type: "columnSummary",
        resultId: 10,
        column: "label",
        summary: {
          column: "label",
          columnType: "BIGINT",
          typeFamily: "number",
          scope: "table",
          totalRows: 1200,
          nonNullCount: 1100,
          nullCount: 100,
          distinctCount: 10,
          min: "0",
          max: "10",
          histogramKind: "numeric",
          histogram: [
            { low: 0, high: 5, count: 900, lowLabel: "0", highLabel: "5" },
            { low: 5, high: 10, count: 200, lowLabel: "5", highLabel: "10" },
          ],
        },
      });
      assert.equal(sparkEl.innerHTML, sparkHtmlBefore);
      assert.equal(sparkEl.getAttribute("title"), sparkTitleBefore);

      // Switch to Full table (exact) -> sends mode: "full", allowRemoteScan: true
      const postedBeforeFull = posted.length;
      btn.click();
      const fullExactItem = Array.from(document.querySelectorAll(".sparklines-menu .dropdown-item")).find(
        (el) => el.textContent?.includes("Full table (exact)")
      );
      assert.ok(fullExactItem, "expected Full table (exact) menu item");
      fullExactItem.click();
      const fullReq = posted.slice(postedBeforeFull).find((m) => m.type === "getColumnSparklines");
      assert.ok(fullReq, "expected full scan getColumnSparklines");
      assert.equal(fullReq.mode, "full");
      assert.equal(fullReq.allowRemoteScan, true);

      // Native auto-paused disables the toggle button
      send({
        type: "queryResult",
        resultId: 11,
        columns: [{ name: "id", type: "INT" }],
        rows: [[1]],
        totalRows: 1000,
        hasMore: true,
        sparklinesAutoPaused: "native",
        timeMs: 5,
        table: "users",
      });
      assert.equal(btn.disabled, true);
      assert.equal(btn.getAttribute("aria-pressed"), "false");
    } finally {
      await view.close();
    }
  });

  it("hides sparklines button on Chart/Diff views and syncs Table headers when switching back", async () => {
    const view = mountWebview();
    try {
      const { document, send } = view;
      send({
        type: "queryResult",
        resultId: 20,
        columns: [{ name: "score", type: "DOUBLE" }],
        rows: [[1], [2]],
        totalRows: 2,
        timeMs: 1,
        table: "scores",
      });

      const btn = document.getElementById("sparklines-btn");
      assert.equal(btn.style.display, "");
      assert.equal(document.querySelectorAll("#data-grid thead .col-sparkline").length, 1);

      // Hide button on Chart view
      document.getElementById("chart-view-btn").click();
      assert.equal(btn.style.display, "none");

      // Change setting while on Chart view (DOM table is not currently active)
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: false,
          maxAutoColumnWidth: 380,
        },
      });

      // Returning to Table restores button and immediately syncs sparkline header removal
      document.getElementById("table-view-btn").click();
      assert.equal(btn.style.display, "");
      assert.equal(document.querySelectorAll("#data-grid thead .col-sparkline").length, 0);

      // Re-enable sparklines while on Diff view, then switch back to Table -> renders immediately
      send({
        type: "diffResult",
        columns: [{ name: "score", type: "DOUBLE", changed: false }],
        rows: [],
        totalRows: 0,
        page: 0,
        pageSize: 500,
        summary: { added: 0, removed: 0, changed: 0, unchanged: 0 },
        snapshotLabel: "A",
        currentLabel: "B",
        snapshotTruncated: false,
        currentTruncated: false,
        onlyChanges: false,
      });
      assert.equal(btn.style.display, "none");

      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: true,
          maxAutoColumnWidth: 380,
        },
      });

      document.getElementById("table-view-btn").click();
      assert.equal(btn.style.display, "");
      assert.equal(document.querySelectorAll("#data-grid thead .col-sparkline").length, 1);
    } finally {
      await view.close();
    }
  });

  it("supports Ctrl+Shift+C copy with headers, row-number context menu, and Copy as submenu", async () => {
    const view = mountWebview();
    try {
      const { win, document, posted, send } = view;
      send({
        type: "queryResult",
        resultId: 30,
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "name", type: "VARCHAR" },
        ],
        rows: [
          [1, "Alice"],
          [2, "Bob"],
        ],
        totalRows: 2,
        timeMs: 1,
        table: "users",
      });

      const gridContainer = document.getElementById("grid-container");
      const rowNum0 = document.querySelector('td.row-num[data-row="0"]');
      assert.ok(rowNum0, "row-num cell should render");

      // Right-click on row number selects the full row and opens the row menu
      rowNum0.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 60,
        })
      );

      const rowMenu = document.querySelector(".context-menu");
      assert.ok(rowMenu, "row context menu should mount");
      const rowLabels = [...rowMenu.querySelectorAll(":scope > .dropdown-item .context-menu-label")].map(
        (el) => el.textContent
      );
      assert.deepEqual(rowLabels, ["Copy row with headers", "Copy row"]);

      const submenuTrigger = rowMenu.querySelector(".context-menu-submenu-trigger");
      assert.ok(submenuTrigger, "Copy row as submenu trigger should exist");
      assert.equal(
        submenuTrigger.querySelector(".context-menu-label")?.textContent,
        "Copy row as"
      );
      submenuTrigger.click();
      const submenu = rowMenu.querySelector(".context-menu-submenu");
      assert.ok(submenu?.classList.contains("open"), "submenu should open on click");

      const jsonBtn = [...submenu.querySelectorAll(".dropdown-item")].find(
        (b) => b.textContent === "JSON"
      );
      assert.ok(jsonBtn, "JSON submenu item should exist");
      jsonBtn.click();

      const jsonMsg = posted.findLast((m) => m.type === "copyRange");
      assert.deepEqual(jsonMsg, {
        type: "copyRange",
        resultId: 30,
        range: { minRow: 0, maxRow: 0, minCol: 0, maxCol: 1 },
        includeHeaders: true,
        format: "json",
      });

      // Ctrl+C copies without headers (no special case for full-row selection)
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "c",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const ctrlCMsg = posted.findLast((m) => m.type === "copyRange");
      assert.equal(ctrlCMsg.includeHeaders, false);
      assert.equal(ctrlCMsg.format, "tsv");

      // Ctrl+Shift+C copies with headers
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const ctrlShiftCMsg = posted.findLast((m) => m.type === "copyRange");
      assert.equal(ctrlShiftCMsg.includeHeaders, true);
      assert.equal(ctrlShiftCMsg.format, "tsv");

      // Right-clicking a cell inside the multi-cell selection shows Copy selection as submenu
      const cell00 = document.querySelector('td.cell-clickable[data-row="0"][data-col="0"]');
      cell00.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 60,
        })
      );
      const cellMenu = document.querySelector(".context-menu");
      assert.ok(
        cellMenu?.querySelector(".context-menu-submenu-trigger"),
        "multi-cell menu should include Copy selection as submenu"
      );

      // Click CSV (with headers) in the multi-cell submenu
      const csvBtn = [...cellMenu.querySelectorAll(".context-menu-submenu .dropdown-item")].find(
        (b) => b.textContent === "CSV (with headers)"
      );
      assert.ok(csvBtn, "CSV (with headers) item should exist");
      csvBtn.click();
      const csvMsg = posted.findLast((m) => m.type === "copyRange");
      assert.equal(csvMsg.format, "csv");
      assert.equal(csvMsg.includeHeaders, true);

      // Right-clicking an unselected single cell does not show the multi-cell submenu
      const cell11 = document.querySelector('td.cell-clickable[data-row="1"][data-col="1"]');
      cell11.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 90,
        })
      );
      const singleCellMenu = document.querySelector(".context-menu");
      assert.equal(
        singleCellMenu?.querySelector(".context-menu-submenu-trigger"),
        null,
        "single-cell menu should stay flat without submenu"
      );

      // Ctrl+Space selects the full column of the active cell (col 1 -> rows 0..1, col 1..1)
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: " ",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const colSelMsg = posted.findLast((m) => m.type === "copyRange");
      assert.deepEqual(colSelMsg.range, {
        minRow: 0,
        maxRow: 1,
        minCol: 1,
        maxCol: 1,
      });

      // Shift+Space selects the full row of the active cell (row 1 -> row 1..1, col 0..1)
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: " ",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "c",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const rowSelMsg = posted.findLast((m) => m.type === "copyRange");
      assert.deepEqual(rowSelMsg.range, {
        minRow: 1,
        maxRow: 1,
        minCol: 0,
        maxCol: 1,
      });

      // Alt+Click on column 0 header selects full column 0 without sorting
      const sortCountBefore = posted.filter((m) => m.type === "sortTable" || m.type === "sortQuery").length;
      const th0 = document.querySelector('th[data-col-idx="0"]');
      const th1 = document.querySelector('th[data-col-idx="1"]');
      assert.ok(th0 && th1, "column headers should render");
      th0.dispatchEvent(
        new win.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          altKey: true,
        })
      );
      assert.equal(
        posted.filter((m) => m.type === "sortTable" || m.type === "sortQuery").length,
        sortCountBefore,
        "Alt+Click should not trigger sorting"
      );

      // Shift+Alt+Click on column 1 extends selection to cols 0..1
      th1.dispatchEvent(
        new win.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          altKey: true,
          shiftKey: true,
        })
      );
      gridContainer.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "c",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      const altExtMsg = posted.findLast((m) => m.type === "copyRange");
      assert.deepEqual(altExtMsg.range, {
        minRow: 0,
        maxRow: 1,
        minCol: 0,
        maxCol: 1,
      });

      // Right-click column 0 header shows Select column (page) and Copy submenu
      th0.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 80,
          clientY: 20,
        })
      );
      const colMenu = document.querySelector(".context-menu");
      assert.ok(colMenu, "column header context menu should mount");
      const colSubTrigger = colMenu.querySelector(".context-menu-submenu-trigger");
      assert.equal(
        colSubTrigger?.querySelector(".context-menu-label")?.textContent,
        "Copy"
      );
      const colJsonBtn = [
        ...colMenu.querySelectorAll(".context-menu-submenu .dropdown-item"),
      ].find((b) => b.textContent === "As JSON (page)");
      assert.ok(colJsonBtn, "As JSON (page) item should exist in column Copy submenu");
      colJsonBtn.click();
      const colJsonMsg = posted.findLast((m) => m.type === "copyRange");
      assert.deepEqual(colJsonMsg, {
        type: "copyRange",
        resultId: 30,
        range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 0 },
        includeHeaders: true,
        format: "json",
      });
    } finally {
      await view.close();
    }
  });

  it("disables Chart button in native engine mode, switches chart types/controls, renders all payloads, Edit in SQL, and Save SVG", async () => {
    const view = await mountWebview();
    try {
      const { win, document, posted, send } = view;
      send({
        type: "queryResult",
        resultId: 40,
        columns: [
          { name: "region", type: "VARCHAR" },
          { name: "rev", type: "DOUBLE" },
          { name: "qty", type: "INTEGER" },
        ],
        rows: [["North", 100, 5]],
        totalRows: 1,
        timeMs: 1,
        table: "sales",
      });

      const chartBtn = document.getElementById("chart-view-btn");
      assert.equal(chartBtn.disabled, false);

      // Open Chart view and verify category bar, Edit in SQL, Save SVG
      chartBtn.click();
      let req = posted.findLast((m) => m.type === "getChartQuery");
      assert.ok(req);
      send({
        type: "chartResult",
        resultId: 40,
        requestKey: req.requestKey,
        result: {
          request: req.request,
          xLabel: "region",
          yLabel: "SUM(rev)",
          payload: {
            kind: "category",
            horizontal: false,
            categories: ["North", "South"],
            series: [
              { name: "A", values: [100, 80] },
              { name: "B", values: [40, 60] },
            ],
            totalCategories: 2,
            omittedCategories: 0,
          },
          sql: 'SELECT "region", SUM("rev") FROM "sales" GROUP BY 1',
          note: "Top 2",
        },
      });
      assert.ok(document.querySelector("#chart-canvas svg"));
      assert.ok(document.querySelector(".chart-legend"));
      assert.equal(document.querySelector(".chart-footer")?.textContent, "Top 2");

      // Save SVG posts saveImage with base64 SVG data URL
      document.getElementById("chart-export-svg-btn").click();
      const saveMsg = posted.findLast((m) => m.type === "saveImage");
      assert.ok(saveMsg);
      assert.match(saveMsg.fileName, /\.svg$/);
      assert.match(saveMsg.dataUrl, /^data:image\/svg\+xml;base64,/);

      // Switch to Histogram while X="region" (VARCHAR) -> preserves X and offers quick-fix
      const typeSel = document.getElementById("chart-type");
      const xSel = document.getElementById("chart-x-col");
      const beforeHistQueries = posted.filter((m) => m.type === "getChartQuery").length;
      typeSel.value = "histogram";
      typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      assert.equal(xSel.value, "region");
      assert.equal(document.getElementById("chart-y-group").style.display, "none");
      assert.equal(document.getElementById("chart-bins-group").style.display, "");
      assert.equal(
        posted.filter((m) => m.type === "getChartQuery").length,
        beforeHistQueries,
        "should not fire a failing DuckDB query for incompatible histogram X"
      );
      const histFixBtns = [...document.querySelectorAll(".chart-empty-actions button")];
      const useRevBtn = histFixBtns.find((b) => b.textContent === "Use rev");
      assert.ok(useRevBtn, "expected 'Use rev' quick-fix button for Histogram");
      assert.ok(
        histFixBtns.some((b) => b.textContent === "Bar (Count)"),
        "expected 'Bar (Count)' quick-fix button for Histogram"
      );

      // Clicking "Use rev" applies the suggested column and queries DuckDB
      useRevBtn.click();
      assert.equal(xSel.value, "rev");
      req = posted.findLast((m) => m.type === "getChartQuery");
      assert.equal(req.request.chartType, "histogram");
      assert.equal(req.request.xCol, "rev");
      send({
        type: "chartResult",
        resultId: 40,
        requestKey: req.requestKey,
        result: {
          request: req.request,
          xLabel: "rev",
          yLabel: "Count",
          payload: {
            kind: "histogram",
            axisKind: "numeric",
            bins: [{ low: 0, high: 100, count: 10, lowLabel: "0", highLabel: "100" }],
            nonNullCount: 10,
            nullCount: 0,
            minLabel: "0",
            maxLabel: "100",
          },
          sql: "SELECT 1",
        },
      });
      assert.ok(document.querySelector("#chart-canvas svg rect.chart-mark"));

      // Switch X back to "region", then switch to Scatter -> preserves X and offers quick-fix on empty result
      xSel.value = "region";
      xSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      typeSel.value = "scatter";
      typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      assert.equal(xSel.value, "region");
      assert.equal(document.getElementById("chart-y-group").style.display, "");
      assert.equal(document.getElementById("chart-bins-group").style.display, "none");
      assert.equal(document.getElementById("chart-agg-group").style.display, "none");
      req = posted.findLast((m) => m.type === "getChartQuery");
      assert.equal(req.request.chartType, "scatter");
      assert.equal(req.request.xCol, "region");
      send({
        type: "chartResult",
        resultId: 40,
        requestKey: req.requestKey,
        result: {
          request: req.request,
          xLabel: "region",
          yLabel: "rev",
          payload: {
            kind: "scatter",
            series: [],
            totalPairs: 0,
            sampled: false,
          },
          sql: "SELECT region, rev FROM sales",
          note: 'No numeric (X, Y) pairs in "region" & "rev"',
        },
      });
      const scatterFixBtn = [
        ...document.querySelectorAll(".chart-empty-actions button"),
      ].find((b) => b.textContent === "Use qty for X");
      assert.ok(scatterFixBtn, "expected 'Use qty for X' quick-fix button for Scatter");
      scatterFixBtn.click();
      assert.equal(xSel.value, "qty");
      req = posted.findLast((m) => m.type === "getChartQuery");
      assert.equal(req.request.xCol, "qty");
      send({
        type: "chartResult",
        resultId: 40,
        requestKey: req.requestKey,
        result: {
          request: req.request,
          xLabel: "qty",
          yLabel: "rev",
          payload: {
            kind: "scatter",
            series: [{ name: "rev", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }],
            totalPairs: 2,
            sampled: false,
          },
          sql: "SELECT qty, rev FROM sales",
        },
      });
      assert.ok(document.querySelector("#chart-canvas svg circle"));

      // Switch to Line -> shows Agg
      typeSel.value = "line";
      typeSel.dispatchEvent(new win.Event("change", { bubbles: true }));
      assert.equal(document.getElementById("chart-agg-group").style.display, "");
      req = posted.findLast((m) => m.type === "getChartQuery");
      assert.equal(req.request.chartType, "line");
      send({
        type: "chartResult",
        resultId: 40,
        requestKey: req.requestKey,
        result: {
          request: req.request,
          xLabel: "rev",
          yLabel: "AVG(qty)",
          payload: {
            kind: "line",
            xScale: "numeric",
            series: [{ name: "AVG(qty)", points: [{ x: 1, xLabel: "1", y: 2 }, { x: 2, xLabel: "2", y: 5 }] }],
            truncatedPoints: false,
          },
          sql: "SELECT rev, AVG(qty) FROM sales GROUP BY 1",
        },
      });
      assert.ok(document.querySelector("#chart-canvas svg polyline"));

      // Edit in SQL switches back to Table view and runs the chart SQL
      document.getElementById("chart-edit-sql-btn").click();
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      const runMsg = posted.findLast((m) => m.type === "runQuery");
      assert.equal(runMsg?.sql, "SELECT rev, AVG(qty) FROM sales GROUP BY 1");

      // Native engine mode disables Chart button and bounces back to Table if currently on Chart
      chartBtn.click();
      assert.equal(document.getElementById("chart-panel").style.display, "flex");
      send({
        type: "engineState",
        engineKind: "native",
        sqlDialect: "mysql",
        isRemote: true,
        remoteDialect: "mysql",
        canSwitchEngine: true,
        switchTarget: "duckdb",
      });
      assert.equal(chartBtn.disabled, true);
      assert.match(chartBtn.title, /DuckDB/);
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      assert.equal(document.getElementById("chart-panel").style.display, "none");

      // Clicking disabled button / trying to enter chart stays on table
      chartBtn.click();
      assert.equal(document.getElementById("chart-panel").style.display, "none");
    } finally {
      await view.close();
    }
  });

  it("skips ID-like columns when choosing default chart X and Y axes", async () => {
    const view = await mountWebview();
    try {
      const { document, posted, send } = view;
      send({
        type: "queryResult",
        resultId: 55,
        columns: [
          { name: "order_id", type: "INTEGER" },
          { name: "customer_id", type: "VARCHAR" },
          { name: "region", type: "VARCHAR" },
          { name: "revenue", type: "DOUBLE" },
        ],
        rows: [[1, "c1", "EMEA", 250.5]],
        totalRows: 1,
        timeMs: 1,
        table: "orders",
      });
      document.getElementById("chart-view-btn").click();
      const req = posted.findLast((m) => m.type === "getChartQuery");
      assert.equal(req?.request.xCol, "region");
      assert.equal(req?.request.yCol, "revenue");
    } finally {
      await view.close();
    }
  });

  it("auto-expands single data schema, renders colored type dots, and respects manual collapse", async () => {
    const view = await mountWebview();
    try {
      const { document, send } = view;
      const singleDataSchema = {
        tables: [
          {
            name: "data",
            rowCount: 18,
            columns: [
              { name: "PlaylistId", type: "BIGINT" },
              { name: "Name", type: "VARCHAR" },
              { name: "CreatedAt", type: "TIMESTAMP" },
            ],
          },
        ],
      };

      // Initial load auto-expands single "data" table and renders type dots
      send({ type: "schemaLoaded", schema: singleDataSchema });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map(
          (el) => el.textContent
        ),
        ["PlaylistId", "Name", "CreatedAt"]
      );
      const typeSpans = Array.from(document.querySelectorAll(".tree-col-type"));
      assert.ok(typeSpans[0].classList.contains("col-type-number"));
      assert.ok(typeSpans[0].querySelector(".col-type-dot"));
      assert.ok(typeSpans[1].classList.contains("col-type-text"));
      assert.ok(typeSpans[1].querySelector(".col-type-dot"));
      assert.ok(typeSpans[2].classList.contains("col-type-date"));
      assert.ok(typeSpans[2].querySelector(".col-type-dot"));

      // Disabling semanticTypeColoring hides dots in both grid and sidebar
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: false,
          columnHoverHighlight: true,
          columnSparklines: false,
          maxAutoColumnWidth: 380,
        },
      });
      assert.ok(
        document.getElementById("table-list").classList.contains("no-type-coloring")
      );

      // Manual collapse persists across schemaLoaded refresh
      document.querySelector(".tree-toggle").click();
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);
      send({ type: "schemaLoaded", schema: singleDataSchema });
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);

      // Switching to a different single-table schema (e.g. Playground temp.main view) auto-expands
      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "sales_analytics",
              catalog: "temp",
              schema: "main",
              tableName: "sales_analytics",
              rowCount: 1200,
              columns: [{ name: "order_id", type: "BIGINT" }],
            },
          ],
        },
      });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map(
          (el) => el.textContent
        ),
        ["order_id"]
      );

      // Multi-table schemas stay collapsed by default
      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "orders",
              rowCount: 10,
              columns: [{ name: "id", type: "INTEGER" }],
            },
            {
              name: "customers",
              rowCount: 5,
              columns: [{ name: "name", type: "VARCHAR" }],
            },
          ],
        },
      });
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);

      // Expand/collapse all toggle button cycles visible tables
      const toggleAllBtn = document.getElementById("schema-toggle-all-btn");
      assert.ok(toggleAllBtn);
      assert.equal(toggleAllBtn.style.display, "");
      assert.equal(toggleAllBtn.title, "Expand all tables");

      toggleAllBtn.click();
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map(
          (el) => el.textContent
        ),
        ["id", "name"]
      );
      assert.equal(toggleAllBtn.title, "Collapse all tables");

      toggleAllBtn.click();
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);
      assert.equal(toggleAllBtn.title, "Expand all tables");

      // If one table is expanded, toggle-all collapses all
      document.querySelector(".tree-toggle").click();
      assert.equal(document.querySelectorAll(".tree-col-name").length, 1);
      assert.equal(toggleAllBtn.title, "Collapse all tables");
      toggleAllBtn.click();
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);
      assert.equal(toggleAllBtn.title, "Expand all tables");

      // Hidden when schema is empty
      send({ type: "schemaLoaded", schema: { tables: [] } });
      assert.equal(toggleAllBtn.style.display, "none");
    } finally {
      await view.close();
    }
  });

  it("toggles Ask AI button via showAskAiButton setting and right-click hide menu", async () => {
    const view = await mountWebview();
    try {
      const { document, win, posted, send } = view;
      const askAiBtn = document.getElementById("ask-ai-btn");
      assert.ok(askAiBtn);

      // Hidden when host does not advertise AI chat, even if setting is true
      send({ type: "capabilities", hasDripGrep: false, hasAiChat: false });
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: true,
          showAskAiButton: true,
          maxAutoColumnWidth: 380,
        },
      });
      assert.equal(askAiBtn.style.display, "none");

      // Shown when AI chat is available and setting is true
      send({ type: "capabilities", hasDripGrep: false, hasAiChat: true });
      assert.equal(askAiBtn.style.display, "");

      // Hidden when setting is false, restored when true
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: true,
          showAskAiButton: false,
          maxAutoColumnWidth: 380,
        },
      });
      assert.equal(askAiBtn.style.display, "none");

      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: true,
          showAskAiButton: true,
          maxAutoColumnWidth: 380,
        },
      });
      assert.equal(askAiBtn.style.display, "");

      // Right-click opens context menu with "Hide Ask AI button"
      askAiBtn.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 20,
        })
      );
      const menuItem = Array.from(
        document.querySelectorAll(".context-menu .dropdown-item")
      ).find((el) => el.textContent?.includes("Hide Ask AI button"));
      assert.ok(menuItem);
      menuItem.click();

      assert.equal(askAiBtn.style.display, "none");
      assert.ok(posted.some((m) => m.type === "hideAskAiButton"));
    } finally {
      await view.close();
    }
  });

  it("shows estimated-column tooltip and clickable empty-column placeholder in schema sidebar", async () => {
    const view = await mountWebview();
    try {
      const { document, posted, send } = view;
      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "EstimatedSheet",
              rowCount: 10,
              rowCountEstimated: true,
              columns: [{ name: "amount", type: "DOUBLE" }],
              columnsEstimated: true,
            },
            {
              name: "UnloadedSheet",
              rowCount: 5,
              columns: [],
            },
            {
              name: "EmptySheet",
              rowCount: 0,
              columns: [],
            },
          ],
        },
      });

      document.getElementById("schema-toggle-all-btn").click();
      const estType = document.querySelector(".tree-col-type");
      assert.ok(estType);
      assert.match(estType.title, /Estimated from sheet XML/);

      const emptyRows = Array.from(
        document.querySelectorAll(".tree-column-empty")
      );
      assert.equal(emptyRows.length, 2);
      assert.equal(emptyRows[0].textContent, "Open table to load columns");
      assert.equal(emptyRows[1].textContent, "Empty table");

      emptyRows[0].click();
      assert.ok(
        posted.some(
          (m) => m.type === "selectTable" && m.table === "UnloadedSheet"
        )
      );
    } finally {
      await view.close();
    }
  });

  it("auto-expands active table with accordion behavior while preserving manual pins and collapses", async () => {
    const view = mountWebview();
    try {
      const { document, send } = view;
      const multiSchema = {
        tables: [
          { name: "orders", rowCount: 10, columns: [{ name: "order_id", type: "INTEGER" }] },
          { name: "customers", rowCount: 5, columns: [{ name: "customer_name", type: "VARCHAR" }] },
          { name: "products", rowCount: 3, columns: [{ name: "sku", type: "VARCHAR" }] },
        ],
      };

      send({ type: "schemaLoaded", schema: multiSchema });
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);

      // Opening `orders` auto-expands it
      send({
        type: "queryResult",
        resultId: 1,
        table: "orders",
        columns: [{ name: "order_id", type: "INTEGER" }],
        rows: [[1]],
        totalRows: 10,
        timeMs: 1,
      });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map((el) => el.textContent),
        ["order_id"]
      );

      // Switching to `customers` collapses auto-expanded `orders` and expands `customers`
      send({
        type: "queryResult",
        resultId: 2,
        table: "customers",
        columns: [{ name: "customer_name", type: "VARCHAR" }],
        rows: [["Alice"]],
        totalRows: 5,
        timeMs: 1,
      });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map((el) => el.textContent),
        ["customer_name"]
      );

      // Manually expanding `products` pins it even when switching back to `orders`
      document.querySelectorAll(".tree-toggle")[2].click();
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map((el) => el.textContent),
        ["customer_name", "sku"]
      );
      send({
        type: "queryResult",
        resultId: 3,
        table: "orders",
        columns: [{ name: "order_id", type: "INTEGER" }],
        rows: [[1]],
        totalRows: 10,
        timeMs: 1,
      });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map((el) => el.textContent),
        ["order_id", "sku"]
      );

      // Manually collapsing auto-expanded `orders` stays collapsed across schema refresh
      document.querySelectorAll(".tree-toggle")[0].click();
      send({ type: "schemaLoaded", schema: multiSchema });
      assert.deepEqual(
        Array.from(document.querySelectorAll(".tree-col-name")).map((el) => el.textContent),
        ["sku"]
      );

      // sessionReset clears expanded state & filter input
      const filterInput = document.getElementById("schema-filter-input");
      if (filterInput) filterInput.value = "ord";
      send({ type: "sessionReset" });
      assert.equal(filterInput?.value ?? "", "");
      send({ type: "schemaLoaded", schema: multiSchema });
      assert.equal(document.querySelectorAll(".tree-col-name").length, 0);
    } finally {
      await view.close();
    }
  });

  it("ignores stale chart results after cache hit and guards rapid undo and sparkline scroll requestGen", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send } = view;
      send({
        type: "queryResult",
        resultId: 20,
        table: "metrics",
        columns: [
          { name: "cat", type: "VARCHAR" },
          { name: "val", type: "DOUBLE" },
        ],
        rows: [
          ["A", 10],
          ["B", 20],
        ],
        totalRows: 2,
        timeMs: 1,
      });

      // Stale chart result with pendingRequestKey === null must be ignored
      document.getElementById("chart-view-btn").click();
      const chartReq = posted.filter((m) => m.type === "getChartQuery").at(-1);
      assert.ok(chartReq);
      send({
        type: "chartResult",
        resultId: 20,
        requestKey: chartReq.requestKey,
        result: {
          request: chartReq.request,
          xLabel: "val",
          yLabel: "Count",
          payload: {
            kind: "histogram",
            axisKind: "numeric",
            bins: [{ low: 0, high: 20, count: 2, lowLabel: "0", highLabel: "20" }],
            nonNullCount: 2,
            nullCount: 0,
            minLabel: "10",
            maxLabel: "20",
          },
          sql: "SELECT 1",
        },
      });
      send({
        type: "chartResult",
        resultId: 20,
        requestKey: "stale-key-999",
        error: "SHOULD BE IGNORED",
      });
      assert.equal(
        document.getElementById("chart-panel")?.textContent?.includes("SHOULD BE IGNORED"),
        false
      );

      // Sparkline message with mismatched requestGen must be ignored
      document.getElementById("table-view-btn").click();
      const sparkReq = posted.filter((m) => m.type === "getColumnSparklines").at(-1);
      assert.ok(sparkReq);
      assert.equal(typeof sparkReq.requestGen, "number");
      send({
        type: "columnSparklines",
        resultId: 20,
        requestGen: sparkReq.requestGen + 99,
        sparklines: [
          {
            column: "val",
            scope: "table",
            totalRows: 999999,
            nonNullCount: 999999,
            nullCount: 0,
            distinctCount: 5,
            distinctEstimated: false,
            kind: "numeric",
            bins: [1, 2, 3],
          },
        ],
      });
      const sparkBtn = document.getElementById("sparklines-btn");
      assert.equal(sparkBtn?.textContent?.includes("1M"), false);
    } finally {
      await view.close();
    }
  });

  it("disables Last page for unknown totals, closes inspector & cleans up diff popover listeners, and exports SVG legends without CSS vars", async () => {
    const view = mountWebview();
    try {
      const { document, posted, send } = view;

      // 1. Unknown total row count disables #last-btn
      send({
        type: "queryResult",
        resultId: 30,
        table: "stream_items",
        columns: [
          { name: "cat", type: "VARCHAR" },
          { name: "val", type: "DOUBLE" },
        ],
        rows: Array.from({ length: 10 }, (_, i) => [i % 2 === 0 ? "A" : "B", i + 1]),
        totalRows: -1,
        hasMore: true,
        timeMs: 1,
      });
      const lastBtn = document.getElementById("last-btn");
      assert.ok(lastBtn);
      assert.equal(lastBtn.disabled, true);
      assert.equal(lastBtn.title, "Run Exact count to jump to the last page");

      // 2. Diff transition hides open inspector & cleans up key popover listeners
      const inspectBtn = document.querySelector(".col-inspect-btn");
      assert.ok(inspectBtn);
      inspectBtn.click();
      const drawer = document.getElementById("column-inspector");
      assert.ok(drawer);
      assert.notEqual(drawer.style.display, "none");

      const diffPayload = {
        type: "diffResult",
        snapshotLabel: "v1",
        currentLabel: "v2",
        columns: [
          { name: "id", type: "BIGINT" },
          { name: "val", type: "DOUBLE" },
        ],
        sharedColumns: ["id", "val"],
        keyColumns: ["id"],
        autoKeyColumns: ["id"],
        rows: [{ status: "changed", rowIndex: 0, cells: [1, 20], changedCells: [{ col: 1, oldVal: 10, newVal: 20 }] }],
        summary: { added: 0, removed: 0, changed: 1, unchanged: 0 },
        page: 0,
        pageSize: 100,
        totalRows: 1,
        onlyChanges: false,
      };
      send(diffPayload);
      assert.equal(drawer.style.display, "none");

      const origAdd = document.addEventListener.bind(document);
      const origRemove = document.removeEventListener.bind(document);
      let addedClicks = 0;
      let removedClicks = 0;
      document.addEventListener = (type, listener, opts) => {
        if (type === "click") addedClicks++;
        return origAdd(type, listener, opts);
      };
      document.removeEventListener = (type, listener, opts) => {
        if (type === "click") removedClicks++;
        return origRemove(type, listener, opts);
      };
      try {
        const keyBtn = document.getElementById("diff-key-btn");
        assert.ok(keyBtn);
        keyBtn.click();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(addedClicks, 1);
        send(diffPayload);
        assert.equal(removedClicks, 1);
        assert.equal(document.querySelector(".diff-key-popover"), null);

        // Also test closing before the setTimeout(0) registers listener
        keyBtn.click();
        send(diffPayload);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(addedClicks, 1);
      } finally {
        document.addEventListener = origAdd;
        document.removeEventListener = origRemove;
      }

      // Leaving diff via queryResult restores table sparkline state & inspector visibility
      send({
        type: "queryResult",
        resultId: 31,
        table: "stream_items",
        columns: [
          { name: "cat", type: "VARCHAR" },
          { name: "val", type: "DOUBLE" },
        ],
        rows: [
          ["A", 10],
          ["B", 20],
        ],
        totalRows: 2,
        timeMs: 1,
      });
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      assert.notEqual(drawer.style.display, "none");

      // 3. Exported grouped chart SVG includes legend labels and resolves var(--vscode-font-family)
      document.getElementById("chart-view-btn").click();
      const chartReq = posted.filter((m) => m.type === "getChartQuery").at(-1);
      assert.ok(chartReq);
      send({
        type: "chartResult",
        resultId: 31,
        requestKey: chartReq.requestKey,
        result: {
          request: chartReq.request,
          xLabel: "cat",
          yLabel: "val",
          payload: {
            kind: "category",
            horizontal: false,
            categories: ["A", "B"],
            series: [
              { name: "North", values: [10, 20] },
              { name: "South", values: [15, 5] },
            ],
          },
          sql: "SELECT 1",
        },
      });
      const exportBtn = document.getElementById("chart-export-svg-btn");
      assert.ok(exportBtn);
      assert.equal(exportBtn.disabled, false);
      exportBtn.click();
      const saveMsg = posted.filter((m) => m.type === "saveImage").at(-1);
      assert.ok(saveMsg);
      const b64 = saveMsg.dataUrl.split(",")[1];
      const svgText = Buffer.from(b64, "base64").toString("utf8");
      assert.match(svgText, /chart-export-legend/);
      assert.match(svgText, />North</);
      assert.match(svgText, />South</);
      assert.equal(svgText.includes("var(--vscode-font-family"), false);
      assert.equal(svgText.includes("var("), false);
    } finally {
      await view.close();
    }
  });

  it("diagram tab fetches schema metadata, renders comments on hover, toggles keys/inferred, and runs JOIN on edge click", async () => {
    const view = await mountWebview();
    const { document, posted, send, win } = view;
    try {
      const diagramBtn = document.getElementById("diagram-view-btn");
      assert.ok(diagramBtn);
      assert.equal(diagramBtn.style.display, "none");

      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "customers",
              tableName: "customers",
              rowCount: 10,
              columns: [
                { name: "customer_id", type: "BIGINT" },
                { name: "email", type: "VARCHAR" },
              ],
            },
            {
              name: "orders",
              tableName: "orders",
              rowCount: 25,
              columns: [
                { name: "order_id", type: "BIGINT" },
                { name: "customer_id", type: "BIGINT" },
                { name: "coupon_id", type: "BIGINT" },
              ],
            },
          ],
        },
      });
      assert.notEqual(diagramBtn.style.display, "none");

      diagramBtn.click();
      assert.equal(document.getElementById("diagram-panel").style.display, "flex");
      assert.ok(posted.some((m) => m.type === "getDiagramSchema"));

      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 1,
          tables: [
            {
              id: "customers",
              name: "customers",
              tableName: "customers",
              kind: "table",
              rowCount: 10,
              comment: "Customer accounts directory",
              columns: [
                { name: "customer_id", type: "BIGINT", isPrimaryKey: true, nullable: false },
                { name: "email", type: "VARCHAR", isUnique: true, comment: "Primary contact email" },
              ],
            },
            {
              id: "orders",
              name: "orders",
              tableName: "orders",
              kind: "table",
              rowCount: 25,
              columns: [
                { name: "order_id", type: "BIGINT", isPrimaryKey: true, nullable: false },
                { name: "customer_id", type: "BIGINT", isForeignKey: true, nullable: false, comment: "Buyer FK" },
                { name: "notes", type: "VARCHAR" },
              ],
            },
          ],
          relations: [
            {
              id: "fk_1",
              fromTable: "orders",
              fromColumns: ["customer_id"],
              toTable: "customers",
              toColumns: ["customer_id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
            {
              id: "inf_1",
              fromTable: "orders",
              fromColumns: ["notes"],
              toTable: "customers",
              toColumns: ["email"],
              source: "inferred",
              cardinality: "many-to-one",
            },
          ],
        },
      });

      // Allow async fallback layout task to flush
      await new Promise((r) => setTimeout(r, 20));

      const nodes = document.querySelectorAll(".diagram-node");
      assert.equal(nodes.length, 2);
      assert.equal(document.querySelectorAll(".diagram-key-badge.is-pk").length, 2);
      assert.equal(document.querySelectorAll(".diagram-key-badge.is-fk").length, 1);
      assert.equal(document.querySelectorAll(".diagram-comment-icon").length, 3);
      assert.equal(document.querySelectorAll(".diagram-edge").length, 1);

      // Semantic type dots sit flush at the very right of .diagram-col-right and honor semanticTypeColoring
      const idRight = document.querySelector(
        '.diagram-col-row[data-col-key="customers\0customer_id"] .diagram-col-right'
      );
      assert.ok(idRight?.classList.contains("col-type-number"));
      assert.ok(idRight?.lastElementChild?.classList.contains("col-type-dot"));
      const emailRight = document.querySelector(
        '.diagram-col-row[data-col-key="customers\0email"] .diagram-col-right'
      );
      assert.ok(emailRight?.classList.contains("col-type-text"));
      assert.ok(emailRight?.lastElementChild?.classList.contains("col-type-dot"));
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: false,
          columnHoverHighlight: true,
          columnSparklines: true,
          showAskAiButton: true,
          maxAutoColumnWidth: 380,
        },
      });
      assert.equal(
        document.getElementById("diagram-panel").classList.contains("no-type-coloring"),
        true
      );
      send({
        type: "settingsUpdated",
        settings: {
          semanticTypeColoring: true,
          columnHoverHighlight: true,
          columnSparklines: true,
          showAskAiButton: true,
          maxAutoColumnWidth: 380,
        },
      });
      assert.equal(
        document.getElementById("diagram-panel").classList.contains("no-type-coloring"),
        false
      );

      // Hover table header shows SQL comment in tooltip
      const custHeader = document.querySelector('.diagram-node[data-table="customers"] .diagram-node-header');
      assert.ok(custHeader);
      custHeader.dispatchEvent(new win.Event("pointerenter"));
      const tt = document.getElementById("diagram-tooltip");
      assert.equal(tt.style.display, "block");
      assert.match(tt.textContent, /Customer accounts directory/);

      // Hover column row shows column SQL comment
      const emailRow = document.querySelector('.diagram-col-row[data-col-key="customers\0email"]');
      assert.ok(emailRow);
      emailRow.dispatchEvent(new win.Event("pointerenter"));
      assert.match(tt.textContent, /Primary contact email/);
      emailRow.dispatchEvent(new win.Event("pointerleave"));

      // Toggle Inferred shows dashed inferred edge
      document.getElementById("diagram-inferred-btn").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(document.querySelectorAll(".diagram-edge").length, 2);
      assert.equal(document.querySelectorAll(".diagram-edge-inferred").length, 1);

      // Toggle Keys only: inferred link keeps `notes` visible while Inferred is ON
      document.getElementById("diagram-keys-only-btn").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(document.querySelectorAll(".diagram-edge").length, 2);

      // Turning Inferred OFF hides the non-key `notes` column with "+1 more column"
      document.getElementById("diagram-inferred-btn").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(document.querySelectorAll(".diagram-edge").length, 1);
      assert.match(
        document.querySelector('.diagram-node[data-table="orders"]')?.textContent ?? "",
        /\+1 more column/
      );

      // Clicking explicit FK edge switches to Table view and runs JOIN SQL
      const fkEdge = document.querySelector('.diagram-edge[data-edge-id="fk_1"]');
      assert.ok(fkEdge);
      fkEdge.dispatchEvent(new win.Event("click", { bubbles: true }));
      const joinMsg = posted.filter((m) => m.type === "runQuery").at(-1);
      assert.ok(joinMsg);
      assert.match(joinMsg.sql, /JOIN "customers" AS b/);
      assert.match(joinMsg.sql, /a\."customer_id" = b\."customer_id"/);

      // Switching back to Diagram view: sidebar table & column clicks highlight in diagram instead of switching to Table
      diagramBtn.click();
      assert.equal(document.getElementById("diagram-panel").style.display, "flex");
      const beforeFocusSelects = posted.filter((m) => m.type === "selectTable").length;

      const ordersSidebarRow = document.querySelector('.tree-table[data-table="orders"]');
      assert.ok(ordersSidebarRow);
      ordersSidebarRow.click();
      assert.equal(document.getElementById("diagram-panel").style.display, "flex");
      assert.equal(posted.filter((m) => m.type === "selectTable").length, beforeFocusSelects);
      assert.equal(ordersSidebarRow.classList.contains("active"), true);
      assert.equal(
        document.querySelector('.diagram-node[data-table="orders"]')?.classList.contains("is-selected"),
        true
      );
      assert.equal(
        document.querySelector('.diagram-edge[data-edge-id="fk_1"]')?.classList.contains("is-highlighted"),
        true
      );

      // Expand orders in sidebar and click its customer_id column
      const ordersToggle = ordersSidebarRow.querySelector(".tree-toggle");
      if (ordersToggle) ordersToggle.click();
      const ordersGroup = document
        .querySelector('.tree-table[data-table="orders"]')
        ?.parentElement;
      const fkSidebarCol = Array.from(
        ordersGroup?.querySelectorAll(".tree-column") ?? []
      ).find(
        (el) => el.querySelector(".tree-col-name")?.textContent === "customer_id"
      );
      assert.ok(fkSidebarCol);
      fkSidebarCol.click();
      assert.equal(document.getElementById("diagram-panel").style.display, "flex");
      assert.equal(posted.filter((m) => m.type === "selectTable").length, beforeFocusSelects);
      assert.equal(
        document.querySelector('.diagram-col-row[data-col-key="orders\0customer_id"]')?.classList.contains("is-highlighted"),
        true
      );
      assert.equal(
        document.querySelector('.diagram-edge[data-edge-id="fk_1"]')?.classList.contains("is-highlighted"),
        true
      );

      // Sending sessionReset while in Diagram view clears schema and must NOT fire a stale selectTable
      const beforeResetSelects = posted.filter((m) => m.type === "selectTable").length;
      send({ type: "sessionReset" });
      assert.equal(document.getElementById("diagram-panel").style.display, "none");
      assert.equal(document.getElementById("grid-wrapper").style.display, "flex");
      assert.equal(diagramBtn.style.display, "none");
      assert.equal(document.querySelectorAll(".tree-table").length, 0);
      assert.equal(
        posted.filter((m) => m.type === "selectTable").length,
        beforeResetSelects
      );
    } finally {
      await view.close();
    }
  });

  it("disables Snapshot and Compare buttons outside Table view", async () => {
    const view = mountWebview();
    const { document, send } = view;
    try {
      const snapshotBtn = document.getElementById("snapshot-btn");
      const compareBtn = document.getElementById("compare-btn");
      const tableBtn = document.getElementById("table-view-btn");
      const chartBtn = document.getElementById("chart-view-btn");
      const diagramBtn = document.getElementById("diagram-view-btn");

      send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "items",
              tableName: "items",
              rowCount: 2,
              columns: [
                { name: "id", type: "INTEGER" },
                { name: "val", type: "DOUBLE" },
              ],
            },
          ],
        },
      });
      send({
        type: "queryResult",
        resultId: 1,
        table: "items",
        columns: [
          { name: "id", type: "INTEGER" },
          { name: "val", type: "DOUBLE" },
        ],
        rows: [
          [1, 10],
          [2, 20],
        ],
        totalRows: 2,
        timeMs: 1,
      });
      send({
        type: "snapshotSaved",
        rowCount: 2,
        colCount: 2,
        label: "items",
        truncated: false,
      });

      assert.equal(snapshotBtn.disabled, false);
      assert.equal(compareBtn.disabled, false);

      chartBtn.click();
      assert.equal(snapshotBtn.disabled, true);
      assert.equal(compareBtn.disabled, true);

      diagramBtn.click();
      assert.equal(snapshotBtn.disabled, true);
      assert.equal(compareBtn.disabled, true);

      tableBtn.click();
      assert.equal(snapshotBtn.disabled, false);
      assert.equal(compareBtn.disabled, false);

      send({
        type: "diffResult",
        columns: [{ name: "id", type: "INTEGER", changed: false }],
        rows: [],
        totalRows: 0,
        page: 0,
        pageSize: 500,
        summary: { added: 0, removed: 0, changed: 0, unchanged: 0 },
        snapshotLabel: "s1",
        currentLabel: "s2",
        snapshotTruncated: false,
        currentTruncated: false,
        onlyChanges: false,
      });
      assert.equal(snapshotBtn.disabled, true);
      assert.equal(compareBtn.disabled, true);

      tableBtn.click();
      assert.equal(snapshotBtn.disabled, false);
      assert.equal(compareBtn.disabled, false);
    } finally {
      await view.close();
    }
  });

  it("hides views by default on large schemas with a Views toggle and respects pg-no-diagram embed flag", async () => {
    const view = mountWebview();
    const { document, send } = view;
    try {
      const diagramBtn = document.getElementById("diagram-view-btn");
      const viewsBtn = document.getElementById("diagram-views-btn");
      const tables = Array.from({ length: 10 }, (_, i) => ({
        id: `t${i}`,
        name: `t${i}`,
        tableName: `t${i}`,
        kind: "table",
        rowCount: 5,
        columns: [{ name: "id", type: "INTEGER", isPrimaryKey: true }],
      }));
      const views = [
        {
          id: "v_summary",
          name: "v_summary",
          tableName: "v_summary",
          kind: "view",
          rowCount: -1,
          columns: [{ name: "id", type: "INTEGER" }],
        },
        {
          id: "v_detail",
          name: "v_detail",
          tableName: "v_detail",
          kind: "view",
          rowCount: -1,
          columns: [{ name: "id", type: "INTEGER" }],
        },
      ];

      send({
        type: "schemaLoaded",
        schema: { tables: [...tables, ...views] },
      });
      diagramBtn.click();
      send({
        type: "diagramSchema",
        diagram: {
          tables: [...tables, ...views],
          relations: [],
          hasExplicitForeignKeys: false,
          inferredCount: 0,
        },
      });
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(viewsBtn.style.display, "");
      assert.equal(viewsBtn.textContent, "Views (2)");
      assert.equal(viewsBtn.getAttribute("aria-pressed"), "false");
      assert.equal(document.querySelectorAll(".diagram-node").length, 10);

      viewsBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(viewsBtn.getAttribute("aria-pressed"), "true");
      assert.equal(document.querySelectorAll(".diagram-node").length, 12);
    } finally {
      await view.close();
    }

    const view2 = mountWebview();
    try {
      view2.document.documentElement.classList.add("pg-no-diagram");
      view2.send({
        type: "schemaLoaded",
        schema: {
          tables: [
            {
              name: "items",
              tableName: "items",
              rowCount: 2,
              columns: [{ name: "id", type: "INTEGER" }],
            },
          ],
        },
      });
      const diagBtn = view2.document.getElementById("diagram-view-btn");
      assert.equal(diagBtn.style.display, "none");
      diagBtn.click();
      assert.equal(
        view2.posted.some((m) => m.type === "getDiagramSchema"),
        false
      );
    } finally {
      await view2.close();
    }
  });

  it("renders ELK junction dots for merged FK trunks and opens a member JOIN menu on click", async () => {
    const view = mountWebview();
    const { document, posted, send, win } = view;
    try {
      const diagramPanel = document.getElementById("diagram-panel");
      diagramPanel.setAttribute("data-diagram-src", "mock://elk");
      win.__dripviewLayoutDiagram = async () => ({
        id: "root",
        children: [
          { id: "a", x: 0, y: 0, width: 220, height: 62 },
          { id: "b", x: 0, y: 120, width: 220, height: 62 },
          { id: "t", x: 320, y: 60, width: 220, height: 62 },
        ],
        edges: [
          {
            id: "fk_a",
            sources: ["a"],
            targets: ["t"],
            sections: [
              {
                id: "s1",
                startPoint: { x: 220, y: 44 },
                bendPoints: [
                  { x: 260, y: 44 },
                  { x: 260, y: 104 },
                ],
                endPoint: { x: 320, y: 104 },
              },
            ],
            junctionPoints: [{ x: 260, y: 104 }],
          },
          {
            id: "fk_b",
            sources: ["b"],
            targets: ["t"],
            sections: [
              {
                id: "s2",
                startPoint: { x: 220, y: 164 },
                bendPoints: [
                  { x: 260, y: 164 },
                  { x: 260, y: 104 },
                ],
                endPoint: { x: 320, y: 104 },
              },
            ],
          },
        ],
      });

      const mkTable = (name, col) => ({
        id: name,
        name,
        tableName: name,
        kind: "table",
        rowCount: 1,
        columns: [{ name: col, type: "INTEGER" }],
      });
      const schemaTables = [mkTable("a", "t_id"), mkTable("b", "t_id"), mkTable("t", "id")];
      send({ type: "schemaLoaded", schema: { tables: schemaTables } });
      document.getElementById("diagram-view-btn").click();
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 0,
          tables: schemaTables,
          relations: [
            {
              id: "fk_a",
              fromTable: "a",
              fromColumns: ["t_id"],
              toTable: "t",
              toColumns: ["id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
            {
              id: "fk_b",
              fromTable: "b",
              fromColumns: ["t_id"],
              toTable: "t",
              toColumns: ["id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      const jEl = document.querySelector(".diagram-junction");
      assert.ok(jEl, "expected junction dot to render");
      jEl.dispatchEvent(new win.Event("pointerenter"));
      assert.equal(
        document.querySelector('.diagram-edge[data-edge-id="fk_a"]')?.classList.contains("is-highlighted"),
        true
      );
      assert.equal(
        document.querySelector('.diagram-edge[data-edge-id="fk_b"]')?.classList.contains("is-highlighted"),
        true
      );
      const ttText = document.getElementById("diagram-tooltip").textContent ?? "";
      assert.match(ttText, /2 overlapping links/);
      assert.match(ttText, /a → t/);
      assert.match(ttText, /b → t/);

      // pointerdown on an edge or junction must NOT start canvas pan drag
      const edgeA = document.querySelector('.diagram-edge[data-edge-id="fk_a"]');
      assert.ok(edgeA);
      edgeA.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      assert.equal(
        document.getElementById("diagram-viewport").classList.contains("is-panning"),
        false
      );
      jEl.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      assert.equal(
        document.getElementById("diagram-viewport").classList.contains("is-panning"),
        false
      );

      // pointermove with unchanged hit set must NOT detach/re-insert the edge DOM node
      edgeA.dispatchEvent(new win.MouseEvent("pointerenter", { clientX: 230, clientY: 44 }));
      const origInsertBefore = document.getElementById("diagram-edges-svg").insertBefore;
      let moveReinserts = 0;
      document.getElementById("diagram-edges-svg").insertBefore = function (...args) {
        moveReinserts++;
        return origInsertBefore.apply(this, args);
      };
      try {
        edgeA.dispatchEvent(new win.MouseEvent("pointermove", { clientX: 231, clientY: 44 }));
      } finally {
        document.getElementById("diagram-edges-svg").insertBefore = origInsertBefore;
      }
      assert.equal(moveReinserts, 0);
      edgeA.dispatchEvent(new win.MouseEvent("pointerleave"));

      jEl.dispatchEvent(new win.Event("click", { bubbles: true }));
      const menuItems = Array.from(
        document.querySelectorAll(".context-menu .dropdown-item")
      );
      assert.equal(menuItems.length, 2);
      assert.match(menuItems[0].textContent ?? "", /JOIN a → t/);
      assert.match(menuItems[1].textContent ?? "", /JOIN b → t/);

      menuItems[1].click();
      const joinMsg = posted.filter((m) => m.type === "runQuery").at(-1);
      assert.ok(joinMsg);
      assert.match(joinMsg.sql, /FROM "b" AS a/);
      assert.match(joinMsg.sql, /JOIN "t" AS b/);
    } finally {
      await view.close();
    }
  });

  it("reveals hidden views when clicked in sidebar, maps composite FK tooltip columns, and suppresses click after card drag", async () => {
    const view = mountWebview();
    const { document, send, win } = view;
    try {
      const tables = Array.from({ length: 10 }, (_, i) => ({
        id: `t${i}`,
        name: `t${i}`,
        tableName: `t${i}`,
        kind: "table",
        rowCount: 5,
        columns:
          i === 0
            ? [
                { name: "tenant_id", type: "INTEGER", isPrimaryKey: true },
                { name: "item_code", type: "VARCHAR", isPrimaryKey: true },
              ]
            : i === 1
              ? [
                  { name: "tenant_id", type: "INTEGER", isForeignKey: true },
                  { name: "code_ref", type: "VARCHAR", isForeignKey: true },
                ]
              : [{ name: "id", type: "INTEGER", isPrimaryKey: true }],
      }));
      const hiddenView = {
        id: "v_report",
        name: "v_report",
        tableName: "v_report",
        kind: "view",
        rowCount: -1,
        columns: [{ name: "id", type: "INTEGER" }],
      };

      send({
        type: "schemaLoaded",
        schema: { tables: [...tables, hiddenView] },
      });
      document.getElementById("diagram-view-btn").click();
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 0,
          tables: [...tables, hiddenView],
          relations: [
            {
              id: "fk_comp",
              fromTable: "t1",
              fromColumns: ["tenant_id", "code_ref"],
              toTable: "t0",
              toColumns: ["tenant_id", "item_code"],
              source: "explicit",
              cardinality: "many-to-one",
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      // 1. Composite FK second column tooltip maps to second target column (`item_code`), not `[0]`
      const compColRow = document.querySelector(
        '.diagram-col-row[data-col-key="t1\0code_ref"]'
      );
      assert.ok(compColRow);
      compColRow.dispatchEvent(new win.Event("pointerenter"));
      assert.match(
        document.getElementById("diagram-tooltip").textContent ?? "",
        /→ t0\.item_code/
      );
      compColRow.dispatchEvent(new win.Event("pointerleave"));

      // 2. Dragging a card (> 3px) suppresses the subsequent click so selection does not toggle
      const card = document.querySelector('.diagram-node[data-table="t0"]');
      const header = card?.querySelector(".diagram-node-header");
      assert.ok(card && header);
      header.dispatchEvent(
        new win.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 })
      );
      win.dispatchEvent(
        new win.MouseEvent("pointermove", { bubbles: true, clientX: 30, clientY: 30 })
      );
      win.dispatchEvent(new win.MouseEvent("pointerup", { bubbles: true }));
      card.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      assert.equal(card.classList.contains("is-selected"), false);
      await new Promise((r) => setTimeout(r, 10));

      // 3. Clicking hidden view in sidebar automatically enables Views and selects it
      assert.equal(document.querySelector('.diagram-node[data-table="v_report"]'), null);
      const viewSidebarRow = document.querySelector('.tree-table[data-table="v_report"]');
      assert.ok(viewSidebarRow);
      viewSidebarRow.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        document.getElementById("diagram-views-btn").getAttribute("aria-pressed"),
        "true"
      );
      assert.equal(
        document
          .querySelector('.diagram-node[data-table="v_report"]')
          ?.classList.contains("is-selected"),
        true
      );
    } finally {
      await view.close();
    }
  });

  it("previews linked edges and soft-highlighted PK/FK columns on table header hover without dimming", async () => {
    const view = mountWebview();
    const { document, send, win } = view;
    try {
      const tables = [
        {
          id: "customers",
          name: "customers",
          tableName: "customers",
          kind: "table",
          rowCount: 10,
          columns: [
            { name: "customer_id", type: "INTEGER", isPrimaryKey: true },
            { name: "name", type: "VARCHAR" },
          ],
        },
        {
          id: "orders",
          name: "orders",
          tableName: "orders",
          kind: "table",
          rowCount: 20,
          columns: [
            { name: "order_id", type: "INTEGER", isPrimaryKey: true },
            { name: "customer_id", type: "INTEGER", isForeignKey: true },
          ],
        },
        {
          id: "audit_log",
          name: "audit_log",
          tableName: "audit_log",
          kind: "table",
          rowCount: 5,
          columns: [{ name: "log_id", type: "INTEGER", isPrimaryKey: true }],
        },
        {
          id: "notes",
          name: "notes",
          tableName: "notes",
          kind: "table",
          rowCount: 2,
          columns: [
            { name: "note_id", type: "INTEGER", isPrimaryKey: true },
            { name: "log_id", type: "INTEGER", isForeignKey: true },
          ],
        },
      ];
      send({ type: "schemaLoaded", schema: { tables } });
      document.getElementById("diagram-view-btn").click();
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 0,
          tables,
          relations: [
            {
              id: "fk_orders_customers",
              fromTable: "orders",
              fromColumns: ["customer_id"],
              toTable: "customers",
              toColumns: ["customer_id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
            {
              id: "fk_notes_audit",
              fromTable: "notes",
              fromColumns: ["log_id"],
              toTable: "audit_log",
              toColumns: ["log_id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      const customersCard = document.querySelector('.diagram-node[data-table="customers"]');
      const customersHeader = customersCard.querySelector(".diagram-node-header");
      const ordersCard = document.querySelector('.diagram-node[data-table="orders"]');
      const auditCard = document.querySelector('.diagram-node[data-table="audit_log"]');
      const fkEdge = document.querySelector('.diagram-edge[data-edge-id="fk_orders_customers"]');
      const otherEdge = document.querySelector('.diagram-edge[data-edge-id="fk_notes_audit"]');
      const custPkRow = document.querySelector('.diagram-col-row[data-col-key="customers\0customer_id"]');
      const ordFkRow = document.querySelector('.diagram-col-row[data-col-key="orders\0customer_id"]');
      const custNameRow = document.querySelector('.diagram-col-row[data-col-key="customers\0name"]');

      // Hovering header previews all connected edges, neighbor borders, and soft PK/FK tint without dimming
      customersHeader.dispatchEvent(new win.MouseEvent("pointerenter", { clientX: 10, clientY: 10 }));
      assert.equal(customersCard.classList.contains("is-highlighted"), true);
      assert.equal(ordersCard.classList.contains("is-highlighted"), true);
      assert.equal(fkEdge.classList.contains("is-highlighted"), true);
      assert.equal(custPkRow.classList.contains("is-highlighted-soft"), true);
      assert.equal(custPkRow.classList.contains("is-highlighted"), false);
      assert.equal(ordFkRow.classList.contains("is-highlighted-soft"), true);
      assert.equal(ordFkRow.classList.contains("is-highlighted"), false);
      assert.equal(custNameRow.classList.contains("is-highlighted-soft"), false);
      assert.equal(auditCard.classList.contains("is-dimmed"), false);
      assert.equal(otherEdge.classList.contains("is-dimmed"), false);

      // Leaving header clears preview highlights
      customersHeader.dispatchEvent(new win.MouseEvent("pointerleave"));
      assert.equal(customersCard.classList.contains("is-highlighted"), false);
      assert.equal(ordersCard.classList.contains("is-highlighted"), false);
      assert.equal(fkEdge.classList.contains("is-highlighted"), false);
      assert.equal(custPkRow.classList.contains("is-highlighted-soft"), false);
      assert.equal(ordFkRow.classList.contains("is-highlighted-soft"), false);

      // Clicking table pins selection, dims unrelated nodes/edges, and soft-highlights linked PK/FK columns
      customersCard.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      assert.equal(customersCard.classList.contains("is-selected"), true);
      assert.equal(auditCard.classList.contains("is-dimmed"), true);
      assert.equal(otherEdge.classList.contains("is-dimmed"), true);
      assert.equal(fkEdge.classList.contains("is-highlighted"), true);
      assert.equal(custPkRow.classList.contains("is-highlighted-soft"), true);
      assert.equal(ordFkRow.classList.contains("is-highlighted-soft"), true);
    } finally {
      await view.close();
    }
  });

  it("expands/collapses wide tables, filters by schema, isolates 1-hop neighborhood, and cycles/clears filter matches", async () => {
    const view = mountWebview();
    const { document, send, win } = view;
    try {
      const wideCols = Array.from({ length: 22 }, (_, i) => ({
        name: i === 0 ? "id" : `field_${i}`,
        type: i === 0 ? "INTEGER" : "VARCHAR",
        ...(i === 0 ? { isPrimaryKey: true } : {}),
      }));
      const tables = [
        {
          id: "sales.customers",
          name: "sales.customers",
          schema: "sales",
          tableName: "customers",
          kind: "table",
          rowCount: 10,
          columns: wideCols,
        },
        {
          id: "sales.orders",
          name: "sales.orders",
          schema: "sales",
          tableName: "orders",
          kind: "table",
          rowCount: 20,
          columns: [
            { name: "id", type: "INTEGER", isPrimaryKey: true },
            { name: "customer_id", type: "INTEGER", isForeignKey: true },
          ],
        },
        {
          id: "hr.employees",
          name: "hr.employees",
          schema: "hr",
          tableName: "employees",
          kind: "table",
          rowCount: 5,
          columns: [{ name: "id", type: "INTEGER", isPrimaryKey: true }],
        },
      ];
      send({ type: "schemaLoaded", schema: { tables } });
      document.getElementById("diagram-view-btn").click();
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 0,
          tables,
          relations: [
            {
              id: "fk_ord_cust",
              fromTable: "sales.orders",
              fromColumns: ["customer_id"],
              toTable: "sales.customers",
              toColumns: ["id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      // 1. Wide table capped at 16 visible columns with clickable expander footer
      const custCard = () => document.querySelector('.diagram-node[data-table="sales.customers"]');
      assert.equal(custCard().querySelectorAll(".diagram-col-row").length, 16);
      const expandBtn = custCard().querySelector("button.diagram-node-footer");
      assert.ok(expandBtn);
      assert.match(expandBtn.textContent ?? "", /\+6 more columns/);
      expandBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(custCard().querySelectorAll(".diagram-col-row").length, 22);
      const collapseBtn = custCard().querySelector("button.diagram-node-footer");
      assert.match(collapseBtn.textContent ?? "", /Show fewer columns/);
      collapseBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(custCard().querySelectorAll(".diagram-col-row").length, 16);

      // 2. Multi-schema dropdown appears and filters tables
      const schemaGroup = document.getElementById("diagram-schema-group");
      const schemaSelect = document.getElementById("diagram-schema-filter");
      assert.equal(schemaGroup.style.display, "");
      schemaSelect.value = "hr";
      schemaSelect.dispatchEvent(new win.Event("change"));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(document.querySelectorAll(".diagram-node").length, 1);
      assert.ok(document.querySelector('.diagram-node[data-table="hr.employees"]'));

      // Reset back to all schemas
      schemaSelect.value = "";
      schemaSelect.dispatchEvent(new win.Event("change"));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(document.querySelectorAll(".diagram-node").length, 3);

      // 3. Filter Enter cycles matches and Escape clears
      const filterInput = document.getElementById("diagram-filter");
      filterInput.value = "sales.";
      filterInput.dispatchEvent(new win.Event("input"));
      filterInput.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }));
      assert.equal(
        document.querySelector('.diagram-node[data-table="sales.customers"]').classList.contains("is-selected"),
        true
      );
      filterInput.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }));
      assert.equal(
        document.querySelector('.diagram-node[data-table="sales.orders"]').classList.contains("is-selected"),
        true
      );
      filterInput.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
      assert.equal(filterInput.value, "");

      // 4. Isolate button isolates selected table + 1-hop neighbors and exits on second click
      const isolateBtn = document.getElementById("diagram-isolate-btn");
      assert.equal(isolateBtn.style.display, "");
      isolateBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(isolateBtn.getAttribute("aria-pressed"), "true");
      assert.equal(document.querySelectorAll(".diagram-node").length, 2);
      assert.equal(document.querySelector('.diagram-node[data-table="hr.employees"]'), null);
      isolateBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(isolateBtn.getAttribute("aria-pressed"), "false");
      assert.equal(document.querySelectorAll(".diagram-node").length, 3);
    } finally {
      await view.close();
    }
  });

  it("preserves Diagram view on preserveView queryResult and recovers from stale loading / off-tab schema updates", async () => {
    const view = mountWebview();
    const { document, posted, send } = view;
    try {
      const tables = [
        {
          id: "users",
          name: "users",
          tableName: "users",
          kind: "table",
          rowCount: 10,
          columns: [{ name: "id", type: "INTEGER", isPrimaryKey: true }],
        },
        {
          id: "posts",
          name: "posts",
          tableName: "posts",
          kind: "table",
          rowCount: 20,
          columns: [
            { name: "id", type: "INTEGER", isPrimaryKey: true },
            { name: "user_id", type: "INTEGER", isForeignKey: true },
          ],
        },
      ];

      send({ type: "schemaLoaded", schema: { tables } });
      document.getElementById("diagram-view-btn").click();
      const firstReqCount = posted.filter((m) => m.type === "getDiagramSchema").length;
      assert.equal(firstReqCount, 1);

      // 1. Receiving schemaLoaded while still waiting on an older request re-issues getDiagramSchema
      send({ type: "schemaLoaded", schema: { tables } });
      const secondReqCount = posted.filter((m) => m.type === "getDiagramSchema").length;
      assert.equal(secondReqCount, 2);

      // 2. Receiving diagramSchema renders nodes and clears loading status
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: true,
          inferredCount: 0,
          tables,
          relations: [
            {
              id: "fk_posts_users",
              fromTable: "posts",
              fromColumns: ["user_id"],
              toTable: "users",
              toColumns: ["id"],
              source: "explicit",
              cardinality: "many-to-one",
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(document.getElementById("diagram-status").style.display, "none");
      assert.equal(document.querySelectorAll(".diagram-node").length, 2);

      // 3. Engine switch / refresh queryResult with preserveView keeps Diagram active
      send({
        type: "queryResult",
        resultId: 99,
        columns: [{ name: "id", type: "INTEGER" }],
        rows: [[1]],
        totalRows: 1,
        timeMs: 5,
        table: "users",
        preserveView: true,
      });
      assert.equal(document.getElementById("diagram-view-btn").classList.contains("active"), true);
      assert.equal(document.getElementById("diagram-panel").style.display, "flex");
      assert.equal(document.getElementById("grid-wrapper").style.display, "none");

      // 4. Receiving updated diagramSchema while on Table view clears status and re-layouts on return
      document.getElementById("table-view-btn").click();
      send({
        type: "diagramSchema",
        diagram: {
          hasExplicitForeignKeys: false,
          inferredCount: 0,
          tables: [tables[0]],
          relations: [],
        },
      });
      assert.equal(document.getElementById("diagram-status").style.display, "none");
      document.getElementById("diagram-view-btn").click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(document.querySelectorAll(".diagram-node").length, 1);
    } finally {
      await view.close();
    }
  });

  it("tracks sparklines and Column Inspector positionally when a query returns duplicate column names", async () => {
    const view = mountWebview();
    const { document, posted, send } = view;
    try {
      send({
        type: "queryResult",
        resultId: 42,
        columns: [
          { name: "EmployeeId", type: "INT" },
          { name: "Email", type: "VARCHAR" },
          { name: "EmployeeId", type: "INT" },
          { name: "Email", type: "VARCHAR" },
        ],
        rows: [
          [2, "nancy@example", 1, "andrew@example"],
          [3, "jane@example", 2, "nancy@example"],
          [4, "margaret@example", 2, "nancy@example"],
          [5, "steve@example", 2, "nancy@example"],
          [6, "michael@example", 1, "andrew@example"],
          [7, "robert@example", 6, "michael@example"],
          [8, "laura@example", 6, "michael@example"],
        ],
        totalRows: 7,
        timeMs: 2,
      });

      const sparkReq = posted.filter((m) => m.type === "getColumnSparklines").at(-1);
      assert.ok(sparkReq);
      assert.deepEqual(sparkReq.columnIndices, [0, 1, 2, 3]);

      send({
        type: "columnSparklines",
        resultId: 42,
        requestGen: sparkReq.requestGen,
        sparklines: [
          {
            column: "EmployeeId",
            colIdx: 0,
            typeFamily: "number",
            scope: "query",
            totalRows: 7,
            nonNullCount: 7,
            nullCount: 0,
            distinctCount: 7,
            min: "2",
            max: "8",
          },
          {
            column: "Email",
            colIdx: 1,
            typeFamily: "text",
            scope: "query",
            totalRows: 7,
            nonNullCount: 7,
            nullCount: 0,
            distinctCount: 7,
          },
          {
            column: "EmployeeId",
            colIdx: 2,
            typeFamily: "number",
            scope: "query",
            totalRows: 7,
            nonNullCount: 7,
            nullCount: 0,
            distinctCount: 3,
            min: "1",
            max: "6",
          },
          {
            column: "Email",
            colIdx: 3,
            typeFamily: "text",
            scope: "query",
            totalRows: 7,
            nonNullCount: 7,
            nullCount: 0,
            distinctCount: 3,
          },
        ],
      });

      // Zero loading placeholders remain and duplicate Email headers keep distinct summaries
      assert.equal(document.querySelectorAll(".col-sparkline-loading").length, 0);
      const email1 = document.querySelector('thead th[data-col-idx="1"] .col-sparkline');
      const email2 = document.querySelector('thead th[data-col-idx="3"] .col-sparkline');
      assert.ok(email1?.title.includes("Distinct: 7"), `expected first Email distinct 7, got: ${email1?.title}`);
      assert.ok(email2?.title.includes("Distinct: 3"), `expected second Email distinct 3, got: ${email2?.title}`);

      // Clicking the second EmployeeId sparkline sends colIdx: 2 and highlights only index 2
      const secondEmpSpark = document.querySelector('thead th[data-col-idx="2"] .col-sparkline');
      assert.ok(secondEmpSpark);
      secondEmpSpark.click();
      const summaryReq = posted.filter((m) => m.type === "getColumnSummary").at(-1);
      assert.ok(summaryReq);
      assert.equal(summaryReq.column, "EmployeeId");
      assert.equal(summaryReq.colIdx, 2);

      const inspectBtns = document.querySelectorAll(".col-inspect-btn");
      assert.equal(inspectBtns[0].classList.contains("active"), false);
      assert.equal(inspectBtns[2].classList.contains("active"), true);
      assert.match(document.getElementById("inspector-col-type").textContent ?? "", /col 3/);

      send({
        type: "columnSummary",
        resultId: 42,
        column: "EmployeeId",
        colIdx: 2,
        summary: {
          column: "EmployeeId",
          columnType: "INT",
          typeFamily: "number",
          scope: "query",
          totalRows: 7,
          nonNullCount: 7,
          nullCount: 0,
          distinctCount: 3,
          min: "1",
          max: "6",
        },
      });
      const bodyText = document.getElementById("inspector-body").textContent ?? "";
      assert.ok(bodyText.includes("3 (43%)"), `expected distinct 3 in inspector, got: ${bodyText}`);

      // Ambiguous Sort / Filter / Value counts buttons are disabled on duplicate column names
      for (const action of ["sort-asc", "sort-desc", "open-filter", "value-counts"]) {
        const btn = document.querySelector(`#inspector-body [data-action="${action}"]`);
        assert.ok(btn, `expected ${action} button`);
        assert.equal(btn.disabled, true, `${action} must be disabled for duplicate column names`);
      }
    } finally {
      await view.close();
    }
  });
});
