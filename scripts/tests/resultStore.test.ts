import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  ResultStore,
  disambiguateColumnNames,
  inferDuckDbColumnStorage,
  inferDuckDbColumnType,
} from "../../src/resultStore";
import {
  REPO_ROOT,
  createMockContext,
  createMockWebview,
  loadTestEnv,
} from "./harness";

let env: Awaited<ReturnType<typeof loadTestEnv>>;
let testDir: string;
let webviewBundleCode: string;

beforeAll(async () => {
  env = await loadTestEnv();
  testDir = join(env.workDir, "result-store-tests");
  mkdirSync(testDir, { recursive: true });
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

afterAll(() => {
  env?.dispose();
});

describe("ResultStore helpers", () => {
  it("disambiguates duplicate and empty column names deterministically", () => {
    const names = disambiguateColumnNames([
      { name: "id", type: "INT" },
      { name: "name", type: "VARCHAR" },
      { name: "id", type: "INT" },
      { name: "id_2", type: "INT" },
      { name: "id", type: "INT" },
      { name: "", type: "VARCHAR" },
    ]);
    assert.deepEqual(names, ["id", "name", "id_2", "id_2_2", "id_3", "col_6"]);
  });

  it("infers DuckDB types with safe VARCHAR fallbacks for wide numerics", () => {
    assert.equal(
      inferDuckDbColumnType("BOOLEAN", [[true], [false], [null]], 0),
      "BOOLEAN"
    );
    assert.equal(
      inferDuckDbColumnType("BIGINT", [[1], ["42"], [9007199254740993n]], 0),
      "BIGINT"
    );
    // Overflowing BIGINT UNSIGNED (> INT64_MAX) falls back to VARCHAR.
    assert.equal(
      inferDuckDbColumnType("BIGINT UNSIGNED", [["18446744073709551615"]], 0),
      "VARCHAR"
    );
    assert.equal(
      inferDuckDbColumnType("DECIMAL(10,2)", [["12.34"], [56.78]], 0),
      "DOUBLE"
    );
    // Wide decimal (> 15 sig digits) falls back to VARCHAR.
    assert.equal(
      inferDuckDbColumnType("DECIMAL(38,10)", [["123456789012345678.1234567890"]], 0),
      "VARCHAR"
    );
    assert.equal(
      inferDuckDbColumnType("DATE", [["2026-01-15"], [null]], 0),
      "DATE"
    );
    assert.equal(
      inferDuckDbColumnType("DATETIME", [["2026-01-15 12:34:56"]], 0),
      "TIMESTAMP"
    );
    assert.equal(
      inferDuckDbColumnType("JSON", [[{ a: 1 }]], 0),
      "VARCHAR"
    );

    const uintFallback = inferDuckDbColumnStorage(
      "BIGINT UNSIGNED",
      [["18446744073709551615"]],
      0
    );
    assert.equal(uintFallback.duckType, "VARCHAR");
    assert.match(uintFallback.storedAsTextReason ?? "", /64-bit integer/i);

    const decFallback = inferDuckDbColumnStorage(
      "DECIMAL(30, 8)",
      [["123456789012345678.12345678"]],
      0
    );
    assert.equal(decFallback.duckType, "VARCHAR");
    assert.match(decFallback.storedAsTextReason ?? "", />15 digits/i);

    const normalInt = inferDuckDbColumnStorage("INT", [[1], [2]], 0);
    assert.equal(normalInt.duckType, "BIGINT");
    assert.equal(normalInt.storedAsTextReason, undefined);
  });
});

describe("ResultStore temp-table engine", () => {
  it("materializes, filters, sorts, exports (CSV/Parquet/JSON), isolates, and evicts cleanly", async () => {
    const store = new ResultStore(2);
    const { DuckDBProvider } = env.exports;
    const otherProv = new DuckDBProvider("dripview-scratchpad://session/isolation-check");

    try {
      const e1 = await store.materializeResult({
        resultId: 101,
        result: {
          columns: [
            { name: "id", type: "INT" },
            { name: "category", type: "VARCHAR" },
            { name: "amount", type: "DECIMAL(10,2)" },
            { name: "id", type: "INT" },
          ],
          rows: [
            [1, "books", "12.50", 10],
            [2, "music", "20.00", 20],
            [3, "books", "30.00", 30],
          ],
          totalRows: 3,
          timeMs: 5,
        },
        label: "Query 1",
        replaceUnpinned: false,
      });

      // Invisible to separate connection on shared DuckDB instance.
      await otherProv.connect();
      const schema = await otherProv.getSchema();
      assert.ok(!schema.tables.some((t: { name: string }) => t.name === e1.tableName));

      // Local filter + sort preserves original display column headers.
      const filtered = await store.queryEntry(e1.id, {
        filters: [{ id: "f1", column: "category", op: "eq", value: "books" }],
        sortColumn: "amount",
        sortDir: "DESC",
      });
      assert.equal(filtered.rows.length, 2);
      assert.equal(filtered.rows[0][0], 3);
      assert.equal(filtered.columns[3].name, "id");

      // Export CSV / Parquet / JSON directly from DuckDB result store.
      const csvOut = join(testDir, "res.csv");
      const parquetOut = join(testDir, "res.parquet");
      const jsonOut = join(testDir, "res.json");
      await store.exportEntry(e1.id, {
        format: "csv",
        destPath: csvOut,
        filters: [{ id: "f1", column: "category", op: "eq", value: "books" }],
      });
      await store.exportEntry(e1.id, { format: "parquet", destPath: parquetOut });
      await store.exportEntry(e1.id, { format: "json", destPath: jsonOut });
      assert.ok(readFileSync(csvOut, "utf8").includes("books"));
      assert.ok(existsSync(parquetOut));
      assert.ok(readFileSync(jsonOut, "utf8").includes("music"));

      // Pin e1, add unpinned e2 and e3 with cap 2 -> e2 evicted, pinned e1 kept.
      store.setPinned(e1.id, true);
      const e2 = await store.materializeResult({
        resultId: 102,
        result: {
          columns: [{ name: "x", type: "INT" }],
          rows: [[2]],
          totalRows: 1,
          timeMs: 1,
        },
        replaceUnpinned: false,
      });
      const e3 = await store.materializeResult({
        resultId: 103,
        result: {
          columns: [{ name: "x", type: "INT" }],
          rows: [[3]],
          totalRows: 1,
          timeMs: 1,
        },
        replaceUnpinned: false,
      });
      assert.ok(store.getEntry(e1.id));
      assert.equal(store.getEntry(e2.id), undefined);
      assert.ok(store.getEntry(e3.id));

      const closed = await store.closeEntry(e3.id);
      assert.equal(closed.closed, true);
      assert.equal(closed.nextEntry?.id, e1.id);
    } finally {
      otherProv.dispose();
      store.dispose();
    }
  });
});

describe("Native DripDB session powered by ResultStore", () => {
  it("executes native SQL once for charts, filters, sorts, exports, Pin, and DuckDB diff", async () => {
    let queryCalls = 0;
    const prevRunReadOnly = env.mockApi.runReadOnlyQuery;
    env.mockApi.runReadOnlyQuery = async (_uri: string, sql: string) => {
      queryCalls++;
      if (sql.includes("SECOND_BATCH")) {
        return {
          columns: [
            { name: "id", type: "INT" },
            { name: "cat", type: "VARCHAR" },
            { name: "val", type: "DECIMAL(10,2)" },
          ],
          rows: [
            [1, "a", "10.00"],
            [2, "b", "99.00"],
            [3, "a", "30.00"],
          ],
          totalRows: 3,
          timeMs: 4,
        };
      }
      return {
        columns: [
          { name: "id", type: "INT" },
          { name: "cat", type: "VARCHAR" },
          { name: "val", type: "DECIMAL(10,2)" },
        ],
        rows: [
          [1, "a", "10.00"],
          [2, "b", "20.00"],
        ],
        totalRows: 2,
        timeMs: 3,
      };
    };

    const prevRemoteEngine = env.mockState.remoteEngine;
    env.mockState.remoteEngine = "native";
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const { DripViewSession } = env.exports.ai;
    const dbUri = env.mockVscode.Uri.parse("dripdb://mysql/conn-1");
    const session = new DripViewSession(mockContext, webview, dbUri, undefined, undefined, {
      engineOverride: "native",
    });

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      // Query 1 against native MySQL mock.
      await dispatch({ type: "runQuery", sql: "SELECT id, cat, val FROM items" });
      assert.equal(queryCalls, 1);

      const q1Msg = [...postedMessages].reverse().find((m: any) => m.type === "queryResult");
      assert.equal(q1Msg.backedByResultStore, true);
      assert.equal(q1Msg.disableEditInSql, true);
      assert.equal(q1Msg.canExport, true);

      const tabs1 = [...postedMessages].reverse().find((m: any) => m.type === "resultTabs");
      assert.equal(tabs1.showBar, false);
      assert.equal(tabs1.canPinActive, true);

      // Chart runs locally via ResultStore without re-querying MySQL!
      await dispatch({
        type: "getChartQuery",
        resultId: q1Msg.resultId,
        requestKey: "chart-1",
        request: { chartType: "bar", xCol: "cat", yCol: "val", agg: "sum" },
      });
      const chartMsg = [...postedMessages].reverse().find((m: any) => m.type === "chartResult");
      assert.equal(chartMsg.error, undefined);
      assert.ok(chartMsg.result);
      assert.equal(queryCalls, 1);

      // Filter + Sort run locally via ResultStore without re-querying MySQL!
      await dispatch({
        type: "filterQueryResult",
        resultId: q1Msg.resultId,
        filters: [{ id: "f1", column: "cat", op: "eq", value: "b" }],
      });
      const filteredMsg = [...postedMessages].reverse().find((m: any) => m.type === "queryResult");
      assert.equal(filteredMsg.totalRows, 1);
      assert.equal(filteredMsg.rows[0][0], 2);
      assert.equal(queryCalls, 1);

      await dispatch({
        type: "filterQueryResult",
        resultId: q1Msg.resultId,
        filters: [],
      });
      await dispatch({
        type: "sortQueryResult",
        resultId: q1Msg.resultId,
        sortColumn: "val",
        sortDir: "DESC",
      });
      const sortedMsg = [...postedMessages].reverse().find((m: any) => m.type === "queryResult");
      assert.equal(sortedMsg.rows[0][0], 2);
      assert.equal(queryCalls, 1);

      // Export to Parquet succeeds on native MySQL query without re-querying MySQL!
      const exportPath = join(testDir, "native_res.parquet");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(exportPath);
      await dispatch({
        type: "exportToFile",
        format: "parquet",
        resultId: q1Msg.resultId,
      });
      assert.ok(existsSync(exportPath));
      assert.equal(queryCalls, 1);

      // Pin Result 1 -> run Query 2 -> tab strip appears -> Compare via DuckDB FULL OUTER JOIN!
      await dispatch({ type: "pinResultTab" });
      await dispatch({ type: "runQuery", sql: "SELECT /* SECOND_BATCH */ id, cat, val FROM items" });
      assert.equal(queryCalls, 2);

      const tabs2 = [...postedMessages].reverse().find((m: any) => m.type === "resultTabs");
      assert.equal(tabs2.showBar, true);
      assert.equal(tabs2.tabs.length, 2);

      await dispatch({
        type: "compareResultTabs",
        leftTabId: tabs2.tabs[0].id,
        rightTabId: tabs2.tabs[1].id,
      });
      const diffMsg = [...postedMessages].reverse().find((m: any) => m.type === "diffResult");
      assert.equal(diffMsg.engine, "duckdb");
      assert.equal(diffMsg.summary.added, 1);
      assert.equal(diffMsg.summary.changed, 1);
      assert.equal(diffMsg.summary.unchanged, 1);

      // Unified Snapshot + Compare also upgrades to DuckDB diff.
      await dispatch({ type: "selectResultTab", tabId: tabs2.tabs[0].id });
      const resBack = [...postedMessages].reverse().find((m: any) => m.type === "queryResult");
      await dispatch({ type: "takeSnapshot", resultId: resBack.resultId });
      await dispatch({ type: "selectResultTab", tabId: tabs2.tabs[1].id });
      const res2Back = [...postedMessages].reverse().find((m: any) => m.type === "queryResult");
      await dispatch({ type: "compareSnapshot", resultId: res2Back.resultId });
      const snapDiff = [...postedMessages].reverse().find((m: any) => m.type === "diffResult");
      assert.equal(snapDiff.engine, "duckdb");
      assert.equal(snapDiff.summary.added, 1);

      // Closing down to 1 unpinned tab hides tab bar again.
      await dispatch({ type: "pinResultTab", tabId: tabs2.tabs[0].id, pinned: false });
      await dispatch({ type: "closeResultTab", tabId: tabs2.tabs[0].id });
      const tabsAfterClose = [...postedMessages].reverse().find((m: any) => m.type === "resultTabs");
      assert.equal(tabsAfterClose.showBar, false);
      assert.equal(tabsAfterClose.tabs.length, 1);
    } finally {
      env.mockApi.runReadOnlyQuery = prevRunReadOnly;
      env.mockState.remoteEngine = prevRemoteEngine;
      session.dispose();
    }
  });

  it("drops replaced temp tables and enforces maxRetained in materializeStatusEntry", async () => {
    const store = new ResultStore(2);
    try {
      const r1 = await store.materializeResult({
        resultId: 1,
        result: {
          columns: [{ name: "id", type: "INT" }],
          rows: [[1]],
          totalRows: 1,
          timeMs: 1,
        },
        replaceUnpinned: true,
      });

      // Replacing unpinned row entry with a status entry drops the old temp table.
      const s1 = await store.materializeStatusEntry({
        resultId: 2,
        status: { command: "INSERT", affectedRows: 1, timeMs: 1 },
        replaceUnpinned: true,
      });
      assert.equal(store.getEntry(r1.id), undefined);
      await assert.rejects(() => store.queryEntry(r1.id));
      assert.ok(store.getEntry(s1.id));

      // Eviction enforces maxRetained=2 across status entries too.
      const s2 = await store.materializeStatusEntry({
        resultId: 3,
        status: { command: "UPDATE", affectedRows: 2, timeMs: 1 },
        replaceUnpinned: false,
      });
      const s3 = await store.materializeStatusEntry({
        resultId: 4,
        status: { command: "DELETE", affectedRows: 1, timeMs: 1 },
        replaceUnpinned: false,
        activeEntryId: s3ActivePlaceholder(s2.id),
      });
      const remaining = store.getAllEntries().map((e) => e.id);
      assert.equal(remaining.length, 2);
      assert.deepEqual(remaining, [s2.id, s3.id]);
    } finally {
      store.dispose();
    }
  });
});

function s3ActivePlaceholder(id: number): number {
  return id;
}

describe("webview result tabs and no-_results-leakage UX", () => {
  it("enables Charts on ResultStore-backed native queries, hides Edit in SQL, and renders conditional tabs", async () => {
    const mockWv = {
      cspSource: "vscode-webview://smoke",
      asWebviewUri: (uri: unknown) => uri,
    };
    const html = env.exports.ai.getViewerHtml(
      mockWv,
      env.mockVscode.Uri.file(REPO_ROOT),
      "dripdb://mysql/dev",
      "dev-mysql"
    );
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

    const posted: Array<Record<string, unknown>> = [];
    const listeners = new Set<(msg: unknown) => void>();
    (win as unknown as Record<string, unknown>).__DRIPVIEW_BRIDGE__ = {
      postMessage(msg: unknown) {
        posted.push(JSON.parse(JSON.stringify(msg)));
      },
      onMessage(cb: (msg: unknown) => void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const send = (msg: unknown) => {
      for (const cb of [...listeners]) cb(msg);
    };

    try {
      win.eval(webviewBundleCode);
      const doc = win.document;
      const tabBar = doc.getElementById("result-tabs-bar")!;
      const pinBtn = doc.getElementById("pin-result-btn") as HTMLButtonElement;
      const compareBtn = doc.getElementById("compare-btn") as HTMLButtonElement;
      const chartTabBtn = doc.getElementById("chart-view-btn") as HTMLButtonElement;
      const filterEditBtn = doc.getElementById("filter-edit-sql-btn") as HTMLButtonElement;
      const chartEditBtn = doc.getElementById("chart-edit-sql-btn") as HTMLButtonElement;
      const exportParquetBtn = doc.getElementById("export-parquet-btn") as HTMLButtonElement;

      send({
        type: "engineState",
        engineKind: "native",
        sqlDialect: "mysql",
        isRemote: true,
        remoteDialect: "mysql",
        canSwitchEngine: true,
        switchTarget: "duckdb",
      });
      assert.equal(chartTabBtn.disabled, true);

      send({
        type: "queryResult",
        resultId: 1,
        columns: [
          { name: "cat", type: "VARCHAR" },
          { name: "val", type: "DOUBLE" },
        ],
        rows: [["a", 10]],
        totalRows: 1,
        timeMs: 2,
        page: 0,
        pageSize: 500,
        filters: [{ id: "f1", column: "cat", op: "eq", value: "a" }],
        canExport: true,
        backedByResultStore: true,
        disableEditInSql: true,
      });

      assert.equal(chartTabBtn.disabled, false);
      assert.equal(exportParquetBtn.disabled, false);
      assert.equal(filterEditBtn.style.display, "none");

      send({
        type: "chartResult",
        resultId: 1,
        requestKey: "k",
        result: {
          request: { chartType: "bar", xCol: "cat", yCol: "val", agg: "sum" },
          xLabel: "cat",
          yLabel: "val",
          payload: {
            kind: "category",
            labels: ["a"],
            series: [{ name: "val", values: [10] }],
          },
          sql: "SELECT 1",
        },
      });
      assert.equal(chartEditBtn.style.display, "none");

      // Single unpinned tab -> strip hidden, Pin visible.
      send({
        type: "resultTabs",
        tabs: [
          { id: 1, label: "Result 1", pinned: false, rowCount: 1, active: true },
        ],
        showBar: false,
        canPinActive: true,
        activePinned: false,
        activeTabId: 1,
      });
      assert.equal(tabBar.style.display, "none");
      assert.equal(pinBtn.style.display, "");
      assert.equal(compareBtn.style.display, "none");

      // Two tabs -> strip visible, Compare visible and posts compareResultTabs.
      send({
        type: "resultTabs",
        tabs: [
          { id: 1, label: "Result 1", pinned: true, rowCount: 2, active: false },
          { id: 2, label: "Result 2", pinned: false, rowCount: 3, active: true },
        ],
        showBar: true,
        canPinActive: true,
        activePinned: false,
        activeTabId: 2,
      });
      assert.equal(tabBar.style.display, "flex");
      assert.equal(tabBar.querySelectorAll(".result-tab").length, 2);
      assert.equal(compareBtn.style.display, "");

      compareBtn.click();
      assert.ok(
        posted.some(
          (m) => m.type === "compareResultTabs" && m.leftTabId === 1 && m.rightTabId === 2
        )
      );

      // Right-click (button 2) must not close; middle-click (button 1) closes the tab.
      const firstTab = tabBar.querySelector(".result-tab")!;
      firstTab.dispatchEvent(new win.MouseEvent("auxclick", { button: 2, bubbles: true }));
      assert.equal(
        posted.some((m) => m.type === "closeResultTab"),
        false
      );
      firstTab.dispatchEvent(new win.MouseEvent("auxclick", { button: 1, bubbles: true }));
      assert.ok(
        posted.some((m) => m.type === "closeResultTab" && m.tabId === 1)
      );

      // Column header renders compact ⚠ indicator only on VARCHAR-fallback columns.
      send({
        type: "queryResult",
        resultId: 99,
        columns: [
          { name: "TrackId", type: "INT" },
          {
            name: "huge_uint64",
            type: "BIGINT UNSIGNED",
            storedAsTextReason:
              "Stored locally as text (VARCHAR) because values exceed signed 64-bit integer range — exact values preserved; local sort, charts, and Parquet export treat this column as text.",
          },
        ],
        rows: [[1, "18446744073709551614"]],
        totalRows: 1,
        timeMs: 2,
      });
      const ths = doc.querySelectorAll("#data-grid thead th[data-col-idx]");
      assert.equal(ths.length, 2);
      assert.equal(ths[0].querySelector(".col-type-fallback"), null);
      const warnIcon = ths[1].querySelector(".col-type-fallback");
      assert.ok(warnIcon);
      assert.match(warnIcon!.getAttribute("title") ?? "", /64-bit integer/i);
    } finally {
      await win.happyDOM.close();
    }
  });
});
