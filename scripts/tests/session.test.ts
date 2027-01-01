import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  createMockContext,
  createMockWebview,
  loadTestEnv,
  runSessionLifecyclePermutations,
  writeMinimalXlsx,
  writeStoredZip,
} from "./harness";

let env;
let sessionDir;
let tracksCsv;
let tracksUri;

beforeAll(async () => {
  env = await loadTestEnv();
  sessionDir = join(env.workDir, "session-tests");
  mkdirSync(sessionDir, { recursive: true });
  tracksCsv = join(sessionDir, "tracks.csv");
  writeFileSync(
    tracksCsv,
    "track_id,name,album_id\n1,For Those About To Rock,1\n2,Balls to the Wall,2\n3,Fast As a Shark,2\n",
    "utf8"
  );
  tracksUri = env.mockVscode.Uri.file(tracksCsv);
});

afterAll(() => {
  env?.dispose();
});

describe("DripViewSession host behavior and single-source-of-truth", () => {
  it("handles Batch 1-5 session flows (export, copyPage, refresh, sort, copyRange, pageSize, cancel, charts, diff)", async () => {
    const { MAX_GRID_CELL_CHARS, CHART_MAX_ROWS, ai } = env.exports;
    const { DripViewSession } = ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(mockContext, webview, tracksUri);

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      // Batch 1: export cancel, trailing ; + comment, sorted table export, summarize/describe export, untruncated copyPage, refresh
      env.mockState.saveDialogUri = undefined;
      const beforeCancel = postedMessages.length;
      await dispatch({
        type: "runQuery",
        sql: "SELECT track_id, name FROM data ORDER BY track_id; -- trailing comment",
      });
      await dispatch({ type: "exportToFile", format: "csv" });
      assert.ok(
        postedMessages
          .slice(beforeCancel)
          .some((m) => m.type === "exportCancelled")
      );

      const commentExportPath = join(sessionDir, "comment_export.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(commentExportPath);
      await dispatch({ type: "exportToFile", format: "csv" });
      assert.ok(
        readFileSync(commentExportPath, "utf8").includes(
          "For Those About To Rock"
        )
      );

      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        sortColumn: "track_id",
        sortDir: "DESC",
      });
      const sortedResultMsg = postedMessages[postedMessages.length - 1];
      assert.equal(sortedResultMsg.canExport, true);
      assert.ok(sortedResultMsg.exportSql.includes('ORDER BY "track_id" DESC'));
      const sortedExportPath = join(sessionDir, "sorted_export.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(sortedExportPath);
      await dispatch({ type: "exportToFile", format: "csv" });
      const sortedLines = readFileSync(sortedExportPath, "utf8")
        .trim()
        .split("\n");
      assert.ok(sortedLines[1].startsWith("3,"));

      await dispatch({ type: "summarize", table: "data" });
      const sumExportPath = join(sessionDir, "summarize_export.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(sumExportPath);
      await dispatch({ type: "exportToFile", format: "csv" });
      assert.ok(readFileSync(sumExportPath, "utf8").includes("column_name"));

      await dispatch({ type: "describeTable", table: "data" });
      const descExportPath = join(sessionDir, "describe_export.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(descExportPath);
      await dispatch({ type: "exportToFile", format: "csv" });
      assert.ok(readFileSync(descExportPath, "utf8").includes("column_type"));

      const longStr = "Z".repeat(MAX_GRID_CELL_CHARS + 250);
      await dispatch({
        type: "runQuery",
        sql: `SELECT '${longStr}' AS big_col`,
      });
      const longMsg = postedMessages[postedMessages.length - 1];
      assert.ok(longMsg.rows[0][0].endsWith("…"));
      await dispatch({
        type: "copyPage",
        resultId: longMsg.resultId,
        format: "csv",
      });
      assert.ok(env.mockState.lastClipboardText.includes(longStr));
      assert.equal(postedMessages[postedMessages.length - 1].type, "copied");

      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        sortColumn: "track_id",
        sortDir: "DESC",
      });
      const beforeRefresh = postedMessages.length;
      await dispatch({ type: "refresh" });
      const refreshSlice = postedMessages.slice(beforeRefresh);
      assert.ok(refreshSlice.some((m) => m.type === "schemaLoaded"));
      const refreshedGrid = refreshSlice.find((m) => m.type === "queryResult");
      assert.ok(refreshedGrid);
      assert.equal(refreshedGrid.table, "data");
      assert.equal(refreshedGrid.sortColumn, "track_id");
      assert.equal(refreshedGrid.sortDir, "DESC");
      assert.equal(refreshedGrid.rows[0][0], 3);

      // Batch 2: custom-SQL host sorting across pages + wrapInSql + copyColumn
      await dispatch({
        type: "runQuery",
        sql: "SELECT i AS id, CASE WHEN i % 2 = 0 THEN 'even' ELSE 'odd' END AS parity FROM range(1, 151) t(i)",
      });
      const multiInit = postedMessages[postedMessages.length - 1];
      assert.equal(multiInit.totalRows, 150);
      assert.equal(multiInit.rows[0][0], 1);

      await dispatch({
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

      await dispatch({
        type: "getQueryPage",
        resultId: multiInit.resultId,
        page: 1,
        pageSize: 100,
      });
      const sortedPage1 = postedMessages[postedMessages.length - 1];
      assert.equal(sortedPage1.page, 1);
      assert.equal(sortedPage1.sortColumn, "id");
      assert.equal(sortedPage1.sortDir, "DESC");
      assert.equal(sortedPage1.rows[0][0], 50);

      await dispatch({
        type: "sortQueryResult",
        resultId: multiInit.resultId,
        sortColumn: null,
      });
      const clearedPage0 = postedMessages[postedMessages.length - 1];
      assert.equal(clearedPage0.sortColumn, "");
      assert.equal(clearedPage0.rows[0][0], 1);

      await dispatch({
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

      const bigA = "A".repeat(MAX_GRID_CELL_CHARS + 50);
      const bigB = "B".repeat(MAX_GRID_CELL_CHARS + 50);
      await dispatch({
        type: "runQuery",
        sql: `SELECT v FROM (VALUES ('${bigA}'), ('${bigA}'), (NULL), ('${bigB}')) t(v)`,
      });
      const colCopyQueryMsg = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "copyColumn",
        resultId: colCopyQueryMsg.resultId,
        col: 0,
        unique: false,
      });
      assert.equal(env.mockState.lastClipboardText, `${bigA}\n${bigA}\n\n${bigB}`);
      assert.equal(postedMessages[postedMessages.length - 1].type, "copied");

      await dispatch({
        type: "copyColumn",
        resultId: colCopyQueryMsg.resultId,
        col: 0,
        unique: true,
      });
      assert.equal(env.mockState.lastClipboardText, `${bigA}\n${bigB}`);

      // Batch 3: paged copyRange untruncated TSV
      const bigPrefix = "X".repeat(MAX_GRID_CELL_CHARS + 30);
      await dispatch({
        type: "runQuery",
        sql: `SELECT i AS id, '${bigPrefix}_' || i AS label FROM range(1, 151) t(i)`,
      });
      const pagedMsg = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "getQueryPage",
        resultId: pagedMsg.resultId,
        page: 1,
      });
      const page1Msg = postedMessages[postedMessages.length - 1];
      assert.equal(page1Msg.page, 1);
      assert.ok(page1Msg.rows[0][1].endsWith("…"));

      await dispatch({
        type: "copyRange",
        resultId: pagedMsg.resultId,
        range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 },
        includeHeaders: true,
      });
      assert.equal(
        env.mockState.lastClipboardText,
        `id\tlabel\n101\t${bigPrefix}_101\n102\t${bigPrefix}_102`
      );
      assert.equal(
        postedMessages[postedMessages.length - 1].message,
        "Copied 2×2 cells + headers as TSV"
      );

      await dispatch({
        type: "copyRange",
        resultId: pagedMsg.resultId,
        range: { minRow: 0, maxRow: 0, minCol: 1, maxCol: 1 },
        includeHeaders: false,
      });
      assert.equal(env.mockState.lastClipboardText, `${bigPrefix}_101`);
      assert.equal(
        postedMessages[postedMessages.length - 1].message,
        "Copied cell"
      );

      await dispatch({
        type: "copyRange",
        resultId: pagedMsg.resultId,
        range: { minRow: 0, maxRow: 0, minCol: 0, maxCol: 1 },
        format: "json",
      });
      assert.deepEqual(JSON.parse(env.mockState.lastClipboardText), {
        id: 101,
        label: `${bigPrefix}_101`,
      });
      assert.equal(
        postedMessages[postedMessages.length - 1].message,
        "Copied row as JSON"
      );

      await dispatch({
        type: "copyRange",
        resultId: pagedMsg.resultId,
        range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 1 },
        format: "csv",
        includeHeaders: true,
      });
      assert.equal(
        env.mockState.lastClipboardText,
        `id,label\n101,${bigPrefix}_101\n102,${bigPrefix}_102`
      );
      assert.equal(
        postedMessages[postedMessages.length - 1].message,
        "Copied 2×2 cells + headers as CSV"
      );

      // Batch 4: dynamic pageSize, maxQueryRows setting, cancelQuery
      await dispatch({
        type: "runQuery",
        sql: "SELECT i AS id FROM range(1, 151) t(i)",
      });
      const qMsg = postedMessages[postedMessages.length - 1];
      await dispatch({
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

      await dispatch({
        type: "copyRange",
        resultId: qMsg.resultId,
        range: { minRow: 0, maxRow: 1, minCol: 0, maxCol: 0 },
        includeHeaders: false,
      });
      assert.equal(env.mockState.lastClipboardText, "101\n102");

      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        pageSize: 2,
      });
      const selMsg = postedMessages[postedMessages.length - 1];
      assert.equal(selMsg.pageSize, 10);
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        pageSize: 100,
      });

      env.mockState.maxQueryRows = 120;
      await dispatch({
        type: "runQuery",
        sql: "SELECT i AS id FROM range(1, 201) t(i)",
      });
      const cappedMsg = postedMessages[postedMessages.length - 1];
      assert.equal(cappedMsg.totalRows, 120);
      assert.equal(cappedMsg.truncated, true);
      env.mockState.maxQueryRows = undefined;

      await dispatch({ type: "cancelQuery" });
      await dispatch({ type: "runQuery", sql: "SELECT 42 AS ok" });
      assert.equal(postedMessages[postedMessages.length - 1].rows[0][0], 42);

      // Batch 5: host DuckDB-driven getChartQuery + untruncated Snapshot/Compare + paginated diff
      await dispatch({
        type: "runQuery",
        sql: "SELECT i AS id, (i * 2) AS val FROM range(1, 251) t(i)",
      });
      const chartQueryMsg = postedMessages[postedMessages.length - 1];
      assert.equal(chartQueryMsg.rows.length, 100);
      await dispatch({
        type: "getChartQuery",
        resultId: chartQueryMsg.resultId,
        requestKey: "rk-hist-1",
        request: { chartType: "histogram", xCol: "val", agg: "none", bins: 10 },
      });
      const chartResMsg = postedMessages[postedMessages.length - 1];
      assert.equal(chartResMsg.type, "chartResult");
      assert.equal(chartResMsg.requestKey, "rk-hist-1");
      assert.equal(chartResMsg.error, undefined);
      assert.equal(chartResMsg.result.payload.kind, "histogram");
      assert.equal(chartResMsg.result.payload.nonNullCount, 250);
      assert.equal(chartResMsg.result.payload.bins.length, 10);
      await dispatch({
        type: "getQueryPage",
        resultId: chartQueryMsg.resultId,
        page: 1,
      });
      const afterChartPageMsg = postedMessages[postedMessages.length - 1];
      assert.equal(afterChartPageMsg.page, 1);
      assert.equal(afterChartPageMsg.rows[0][0], 101);

      const bigCsvPath = join(sessionDir, "big_chart_source.csv");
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
      assert.ok(attachedTable);
      const beforeBrowse = postedMessages.length;
      await dispatch({
        type: "selectTable",
        table: attachedTable.name,
        page: 0,
        pageSize: 100,
      });
      const tableBrowseMsg = postedMessages
        .slice(beforeBrowse)
        .find((m) => m.type === "queryResult");
      assert.ok(tableBrowseMsg);
      assert.equal(tableBrowseMsg.rows.length, 100);
      assert.equal(tableBrowseMsg.hasMore, true);
      for (let attempt = 0; attempt < 40; attempt++) {
        if (
          postedMessages
            .slice(beforeBrowse)
            .some(
              (m) =>
                m.type === "tableCountUpdated" &&
                m.resultId === tableBrowseMsg.resultId
            )
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const browseCountMsg = postedMessages
        .slice(beforeBrowse)
        .find(
          (m) =>
            m.type === "tableCountUpdated" &&
            m.resultId === tableBrowseMsg.resultId
        );
      assert.equal(browseCountMsg?.rowCount, 250);
      assert.equal(browseCountMsg?.rowCountEstimated, false);
      await dispatch({
        type: "getChartQuery",
        resultId: tableBrowseMsg.resultId,
        requestKey: "rk-line-1",
        request: { chartType: "line", xCol: "id", yCol: "metric", agg: "avg" },
      });
      const tableChartMsg = postedMessages[postedMessages.length - 1];
      assert.equal(tableChartMsg.type, "chartResult");
      assert.equal(tableChartMsg.requestKey, "rk-line-1");
      assert.equal(tableChartMsg.error, undefined);
      assert.equal(tableChartMsg.result.payload.kind, "line");
      assert.equal(tableChartMsg.result.payload.xScale, "numeric");
      assert.equal(tableChartMsg.result.payload.series[0].points.length, 250);

      const sharedPrefix = "M".repeat(MAX_GRID_CELL_CHARS + 20);
      await dispatch({
        type: "runQuery",
        sql: `SELECT i AS id, CASE WHEN i = 150 THEN NULL ELSE '' END AS empty_or_null, CASE WHEN i = 180 THEN '${sharedPrefix}_OLD' ELSE 'ok' END AS payload FROM range(1, 251) t(i)`,
      });
      const snapQueryMsg = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "takeSnapshot",
        resultId: snapQueryMsg.resultId,
      });
      const snapSavedMsg = postedMessages[postedMessages.length - 1];
      assert.equal(snapSavedMsg.type, "snapshotSaved");
      assert.equal(snapSavedMsg.rowCount, 250);
      assert.equal(snapSavedMsg.truncated, false);

      await dispatch({
        type: "runQuery",
        sql: `SELECT i AS id, CASE WHEN i = 150 THEN '' ELSE '' END AS empty_or_null, CASE WHEN i = 180 THEN '${sharedPrefix}_NEW' ELSE 'ok' END AS payload FROM range(1, 256) t(i)`,
      });
      const currQueryMsg = postedMessages[postedMessages.length - 1];
      await dispatch({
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

      await dispatch({ type: "getDiffPage", page: 1 });
      const diffPage1 = postedMessages[postedMessages.length - 1];
      assert.equal(diffPage1.page, 1);
      const row150 = diffPage1.rows.find((r) => r.rowIndex === 149);
      assert.ok(row150 && row150.status === "changed");
      assert.deepEqual(row150.changedCells, [
        { col: 1, oldVal: null, newVal: "" },
      ]);
      const row180 = diffPage1.rows.find((r) => r.rowIndex === 179);
      assert.ok(row180 && row180.status === "changed");

      await dispatch({ type: "getDiffPage", page: 0, onlyChanges: true });
      const diffOnlyChanged = postedMessages[postedMessages.length - 1];
      assert.equal(diffOnlyChanged.onlyChanges, true);
      assert.equal(diffOnlyChanged.totalRows, 7);
      assert.equal(diffOnlyChanged.rows.length, 7);
    } finally {
      env.mockState.saveDialogUri = undefined;
      env.mockState.maxQueryRows = undefined;
      session.dispose();
    }
  });

  it("defers auto-query on remote DripDB sessions and supports on-demand exact counts", async () => {
    const { DripViewSession } = env.exports.ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();

    env.mockState.remoteEngine = "native";
    env.mockState.largeRemoteMode = true;
    env.mockState.remoteGetTableDataCount = 0;
    env.mockState.remoteCountCalls = 0;
    const remoteSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
    );
    try {
      await remoteSession.initialize();
      await dispatch({ type: "ready" });
      assert.equal(env.mockState.remoteGetTableDataCount, 0);
      const remoteSchemaMsg = postedMessages.find(
        (m) => m.type === "schemaLoaded"
      );
      assert.equal(remoteSchemaMsg?.schema.tables[0].rowCount, 5_000_000);
      assert.equal(remoteSchemaMsg?.schema.tables[0].rowCountEstimated, true);
      assert.equal(
        postedMessages.some((m) => m.type === "queryResult"),
        false
      );

      await dispatch({
        type: "selectTable",
        table: "huge_events",
        page: 0,
        pageSize: 100,
      });
      const selMsg = postedMessages[postedMessages.length - 1];
      assert.equal(selMsg.type, "queryResult");
      assert.equal(selMsg.totalRows, 5_000_000);
      assert.equal(selMsg.totalRowsEstimated, true);
      assert.equal(selMsg.hasMore, true);
      assert.equal(env.mockState.remoteCountCalls, 0);

      await dispatch({
        type: "countTableRows",
        table: "huge_events",
        resultId: selMsg.resultId,
      });
      assert.equal(env.mockState.remoteCountCalls, 1);
      const countMsg = postedMessages[postedMessages.length - 1];
      assert.equal(countMsg.type, "tableCountUpdated");
      assert.equal(countMsg.table, "huge_events");
      assert.equal(countMsg.rowCount, 4_987_654);
      assert.equal(countMsg.rowCountEstimated, false);
    } finally {
      env.mockState.largeRemoteMode = false;
      env.mockState.remoteEngine = "auto";
      remoteSession.dispose();
    }
  });

  it("forwards highlightFieldPath and highlightSearch via applyTarget", async () => {
    const { DripViewSession } = env.exports.ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const deepLinkSession = new DripViewSession(
      mockContext,
      webview,
      tracksUri
    );
    try {
      await deepLinkSession.initialize();
      await dispatch({ type: "ready" });
      postedMessages.length = 0;
      await deepLinkSession.applyTarget({
        version: 1,
        kind: "value",
        table: "data",
        row: 0,
        column: "name",
        fieldPath: "address.city",
        query: { pattern: "Track", isRegex: false, caseSensitive: false },
      });
      const dlMsg = postedMessages.find((m) => m.type === "queryResult");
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
  });

  it("enforces host single-source-of-truth for export, error preservation, refresh sort, and wrapInSql", async () => {
    const { DripViewSession } = env.exports.ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const ssotSession = new DripViewSession(mockContext, webview, tracksUri);

    try {
      await ssotSession.initialize();
      await dispatch({ type: "ready" });

      await dispatch({
        type: "runQuery",
        sql: "SELECT i AS id FROM range(1, 5) t(i)",
      });
      const qBase = postedMessages[postedMessages.length - 1];
      assert.equal(qBase.activeSql, "SELECT i AS id FROM range(1, 5) t(i)");
      assert.equal(qBase.exportSql, "SELECT i AS id FROM range(1, 5) t(i)");
      assert.equal(qBase.canExport, true);

      const bogusOverrideExport = join(sessionDir, "ssot_ignore_sql.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(
        bogusOverrideExport
      );
      await dispatch({
        type: "exportToFile",
        format: "csv",
        resultId: qBase.resultId,
        sql: "SELECT 999 AS tampered",
      });
      const overrideCsv = readFileSync(bogusOverrideExport, "utf8")
        .trim()
        .split("\n");
      assert.deepEqual(overrideCsv, ["id", "1", "2", "3", "4"]);

      const staleExportPath = join(sessionDir, "ssot_stale.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(staleExportPath);
      const beforeStaleCount = postedMessages.length;
      await dispatch({
        type: "exportToFile",
        format: "csv",
        resultId: qBase.resultId + 999,
      });
      assert.equal(existsSync(staleExportPath), false);
      assert.equal(postedMessages.length, beforeStaleCount);

      await dispatch({
        type: "runQuery",
        sql: "SELECT * FROM nonexistent_table_xyz",
      });
      const errMsg = postedMessages[postedMessages.length - 1];
      assert.equal(errMsg.type, "error");
      const aiCtxAfterErr = await ssotSession.getAiContext();
      assert.equal(
        aiCtxAfterErr.lastExecutedSql,
        "SELECT i AS id FROM range(1, 5) t(i)"
      );

      const afterErrExport = join(sessionDir, "ssot_after_err.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(afterErrExport);
      await dispatch({
        type: "exportToFile",
        format: "csv",
        resultId: qBase.resultId,
      });
      assert.deepEqual(
        readFileSync(afterErrExport, "utf8").trim().split("\n"),
        ["id", "1", "2", "3", "4"]
      );

      await dispatch({
        type: "sortQueryResult",
        resultId: qBase.resultId,
        sortColumn: "id",
        sortDir: "DESC",
      });
      const sortedPage = postedMessages[postedMessages.length - 1];
      assert.equal(
        sortedPage.activeSql,
        "SELECT i AS id FROM range(1, 5) t(i)"
      );
      assert.ok(sortedPage.exportSql.includes('ORDER BY "id" DESC'));
      assert.deepEqual(sortedPage.rows, [[4], [3], [2], [1]]);

      const sortedExport = join(sessionDir, "ssot_sorted.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(sortedExport);
      await dispatch({
        type: "exportToFile",
        format: "csv",
        resultId: qBase.resultId,
      });
      assert.deepEqual(
        readFileSync(sortedExport, "utf8").trim().split("\n"),
        ["id", "4", "3", "2", "1"]
      );

      const beforeRefreshIdx = postedMessages.length;
      await dispatch({ type: "refresh" });
      const refreshedQueryMsg = postedMessages
        .slice(beforeRefreshIdx)
        .find((m) => m.type === "queryResult");
      assert.ok(refreshedQueryMsg);
      assert.equal(refreshedQueryMsg.sortColumn, "id");
      assert.equal(refreshedQueryMsg.sortDir, "DESC");
      assert.deepEqual(refreshedQueryMsg.rows, [[4], [3], [2], [1]]);
      assert.equal(
        refreshedQueryMsg.activeSql,
        "SELECT i AS id FROM range(1, 5) t(i)"
      );
      assert.ok(refreshedQueryMsg.exportSql.includes('ORDER BY "id" DESC'));

      await dispatch({
        type: "sortQueryResult",
        resultId: refreshedQueryMsg.resultId,
        sortColumn: null,
      });
      const clearedAfterRefresh = postedMessages[postedMessages.length - 1];
      assert.equal(clearedAfterRefresh.sortColumn, "");
      assert.deepEqual(clearedAfterRefresh.rows, [[1], [2], [3], [4]]);
      assert.equal(
        clearedAfterRefresh.exportSql,
        "SELECT i AS id FROM range(1, 5) t(i)"
      );

      await dispatch({
        type: "sortQueryResult",
        resultId: clearedAfterRefresh.resultId,
        sortColumn: "id",
        sortDir: "DESC",
        wrapInSql: true,
      });
      const wrappedRes = postedMessages[postedMessages.length - 1];
      assert.equal(wrappedRes.sortColumn, "id");
      assert.equal(wrappedRes.sortDir, "DESC");
      assert.equal(wrappedRes.activeSql, wrappedRes.executedSql);
      assert.equal(wrappedRes.exportSql, wrappedRes.executedSql);
      assert.equal((wrappedRes.exportSql.match(/AS _q/g) ?? []).length, 1);
    } finally {
      env.mockState.saveDialogUri = undefined;
      ssotSession.dispose();
    }
  });

  it("populates XLSX sheet row counts immediately via XML scan without background read_xlsx", async (ctx) => {
    const { DripViewSession } = env.exports.ai;
    const xlsxPath = join(sessionDir, "instant-xml-counts.xlsx");
    writeMinimalXlsx(xlsxPath);

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const xlsxSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(xlsxPath)
    );

    try {
      await xlsxSession.initialize();
      await dispatch({ type: "ready" });

      const errMsg = postedMessages.find((m) => m.type === "error");
      if (
        errMsg &&
        String(errMsg.message).includes("Failed to load DuckDB 'excel' extension")
      ) {
        ctx.skip(`excel extension unavailable offline: ${errMsg.message}`);
        return;
      }

      const firstSchema = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.ok(firstSchema, "Expected initial schemaLoaded message");
      const initOrders = firstSchema.schema.tables.find(
        (tbl) => tbl.name === "Orders"
      );
      assert.ok(initOrders, "Expected Orders sheet in initial schema");
      assert.equal(initOrders.rowCount, 1);
      assert.equal(initOrders.rowCountEstimated, true);
      assert.deepEqual(initOrders.columns, [
        { name: "order_id", type: "DOUBLE" },
      ]);
      assert.equal(initOrders.columnsEstimated, true);

      // Selecting the sheet upgrades estimated columns to exact DuckDB metadata
      const beforeOpenLen = postedMessages.length;
      await dispatch({ type: "selectTable", table: "Orders" });
      const upgradedSchema = postedMessages
        .slice(beforeOpenLen)
        .find((m) => m.type === "schemaLoaded");
      assert.ok(upgradedSchema, "Expected schemaLoaded upgrade after opening Orders");
      const exactOrders = upgradedSchema.schema.tables.find(
        (tbl) => tbl.name === "Orders"
      );
      assert.ok(exactOrders);
      assert.equal(exactOrders.columnsEstimated, undefined);
      assert.equal(exactOrders.columns.length, 1);
      assert.equal(exactOrders.columns[0].name, "order_id");
    } finally {
      xlsxSession.dispose();
    }
  });

  it("recovers via applyTarget after an initial open failure", async () => {
    const { DripViewSession } = env.exports.ai;
    const delayedParquet = join(sessionDir, "delayed-open.parquet");
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const retrySession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(delayedParquet)
    );

    try {
      await retrySession.initialize();
      await dispatch({ type: "ready" });

      const firstErr = postedMessages.find((m) => m.type === "error");
      assert.ok(firstErr, "Expected initial open error for missing parquet");

      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 42 AS id, 'ok' AS label) TO '${delayedParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }

      const beforeRetryIdx = postedMessages.length;
      await retrySession.applyTarget({ row: 0 });
      const retryMessages = postedMessages.slice(beforeRetryIdx);
      const recoveredSchema = retryMessages.find(
        (m) => m.type === "schemaLoaded"
      );
      const recoveredResult = retryMessages.find(
        (m) => m.type === "queryResult"
      );
      assert.ok(recoveredSchema, "Expected schemaLoaded after recovery");
      assert.ok(recoveredResult, "Expected queryResult after recovery");
      assert.deepEqual(recoveredResult.rows, [[42, "ok"]]);
    } finally {
      retrySession.dispose();
    }
  });

  it("applies defaultPageSize and live settingsUpdated events", async () => {
    const { DripViewSession } = env.exports.ai;
    env.mockState.defaultPageSize = 100;
    env.mockState.semanticTypeColoring = false;
    env.mockState.columnHoverHighlight = false;
    env.mockState.columnSparklines = false;
    env.mockState.showAskAiButton = false;
    env.mockState.maxAutoColumnWidth = 260;

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const cfgSession = new DripViewSession(mockContext, webview, tracksUri);

    try {
      await cfgSession.initialize();
      await dispatch({ type: "ready" });

      const initSettings = postedMessages.find(
        (m) => m.type === "settingsUpdated"
      );
      assert.ok(initSettings, "Expected settingsUpdated on ready");
      assert.deepEqual(initSettings.settings, {
        semanticTypeColoring: false,
        columnHoverHighlight: false,
        columnSparklines: false,
        showAskAiButton: false,
        maxAutoColumnWidth: 260,
      });

      const firstQuery = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(firstQuery, "Expected initial queryResult");
      assert.equal(firstQuery.pageSize, 100);

      env.mockState.semanticTypeColoring = true;
      env.mockState.columnHoverHighlight = true;
      env.mockState.columnSparklines = true;
      env.mockState.showAskAiButton = true;
      env.mockState.maxAutoColumnWidth = 420;
      const beforeChangeIdx = postedMessages.length;
      env.mockState.fireConfigurationChange("dripview");
      const updatedMsg = postedMessages
        .slice(beforeChangeIdx)
        .find((m) => m.type === "settingsUpdated");
      assert.ok(updatedMsg, "Expected live settingsUpdated after config change");
      assert.deepEqual(updatedMsg.settings, {
        semanticTypeColoring: true,
        columnHoverHighlight: true,
        columnSparklines: true,
        showAskAiButton: true,
        maxAutoColumnWidth: 420,
      });
    } finally {
      cfgSession.dispose();
      env.mockState.defaultPageSize = undefined;
      env.mockState.semanticTypeColoring = undefined;
      env.mockState.columnHoverHighlight = undefined;
      env.mockState.columnSparklines = undefined;
      env.mockState.showAskAiButton = undefined;
      env.mockState.maxAutoColumnWidth = undefined;
    }
  });

  it("drops superseded queryResult messages during rapid table switches", async () => {
    const { DripViewSession } = env.exports.ai;
    const multiDbPath = join(sessionDir, "rapid-switch.duckdb");
    const inst = await DuckDBInstance.create(multiDbPath);
    const conn = await inst.connect();
    try {
      await conn.run(
        "CREATE TABLE sheet_a (id INTEGER, label VARCHAR); INSERT INTO sheet_a VALUES (1, 'alpha');"
      );
      await conn.run(
        "CREATE TABLE sheet_b (id INTEGER, label VARCHAR); INSERT INTO sheet_b VALUES (2, 'beta');"
      );
      await conn.run(
        "CREATE TABLE sheet_c (id INTEGER, label VARCHAR); INSERT INTO sheet_c VALUES (3, 'gamma');"
      );
    } finally {
      conn.disconnectSync();
      inst.closeSync();
    }

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const rapidSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(multiDbPath)
    );

    try {
      await rapidSession.initialize();
      await dispatch({ type: "ready" });

      const beforeRapidIdx = postedMessages.length;
      await Promise.all([
        dispatch({ type: "selectTable", table: "sheet_b", page: 0 }),
        dispatch({ type: "selectTable", table: "sheet_a", page: 0 }),
        dispatch({ type: "selectTable", table: "sheet_c", page: 0 }),
      ]);
      const rapidResults = postedMessages
        .slice(beforeRapidIdx)
        .filter((m) => m.type === "queryResult");
      assert.equal(
        rapidResults.length,
        1,
        "Only the final rapid selectTable should post a queryResult"
      );
      assert.equal(rapidResults[0].table, "sheet_c");

      const beforeOverlapIdx = postedMessages.length;
      await Promise.all([
        rapidSession.applyTarget({ table: "sheet_a" }),
        dispatch({ type: "selectTable", table: "sheet_b", page: 0 }),
      ]);
      const overlapResults = postedMessages
        .slice(beforeOverlapIdx)
        .filter((m) => m.type === "queryResult");
      assert.equal(
        overlapResults.length,
        1,
        "Superseded applyTarget should not post after a newer selectTable"
      );
      assert.equal(overlapResults[0].table, "sheet_b");
    } finally {
      rapidSession.dispose();
    }
  });

  it("opens .mzpeak containers and resolves archivePath deep-links", async (ctx) => {
    const { DripViewSession } = env.exports.ai;
    const metaParquet = join(sessionDir, "session-mz-meta.parquet");
    const dataParquet = join(sessionDir, "session-mz-data.parquet");
    const mzpeakPath = join(sessionDir, "session-run.mzpeak");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS scan_id, 'Orbitrap Astral' AS instrument UNION ALL SELECT 2, 'timsTOF') TO '${metaParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 1 AS scan_id, 450.25 AS mz) TO '${dataParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    writeStoredZip(mzpeakPath, [
      ["spectra_metadata.parquet", readFileSync(metaParquet)],
      ["spectra_data.parquet", readFileSync(dataParquet)],
    ]);

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const mzSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(mzpeakPath)
    );

    try {
      await mzSession.initialize({
        version: 1,
        kind: "value",
        archivePath: ["spectra_metadata.parquet"],
        innerFormat: "parquet",
        row: 1,
        column: "instrument",
      });
      await dispatch({ type: "ready" });

      const errMsg = postedMessages.find((m) => m.type === "error");
      if (
        errMsg &&
        String(errMsg.message).includes("Failed to load DuckDB 'zipfs' extension")
      ) {
        ctx.skip(`zipfs extension unavailable offline: ${errMsg.message}`);
        return;
      }

      const schemaMsg = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "Expected schemaLoaded for .mzpeak");
      assert.deepEqual(
        schemaMsg.schema.tables.map((tbl) => tbl.name),
        ["spectra_data", "spectra_metadata"]
      );
      const schemaData = schemaMsg.schema.tables.find((tbl) => tbl.name === "spectra_data");
      const schemaMeta = schemaMsg.schema.tables.find((tbl) => tbl.name === "spectra_metadata");
      assert.equal(schemaData?.rowCount, 1);
      assert.equal(Boolean(schemaData?.rowCountEstimated), false);
      assert.equal(schemaMeta?.rowCount, 2);
      assert.equal(Boolean(schemaMeta?.rowCountEstimated), false);

      const queryMsg = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(queryMsg, "Expected queryResult for .mzpeak deep-link");
      assert.equal(queryMsg.table, "spectra_metadata");
      assert.equal(queryMsg.highlightRow, 1);
      assert.equal(queryMsg.highlightColumn, "instrument");
      assert.deepEqual(queryMsg.rows, [
        [1, "Orbitrap Astral"],
        [2, "timsTOF"],
      ]);
    } finally {
      mzSession.dispose();
    }
  });

  it("opens .tacozip and .zip containers in session and resolves archivePath deep-links", async (ctx) => {
    const { DripViewSession } = env.exports.ai;
    const samplesParquet = join(sessionDir, "session-taco-samples.parquet");
    const tacoPath = join(sessionDir, "session-eo.tacozip");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS tile_id, 'Berlin' AS city UNION ALL SELECT 2, 'Paris') TO '${samplesParquet.replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    writeStoredZip(tacoPath, [
      ["COLLECTION.json", JSON.stringify({ id: "eo-1" })],
      ["METADATA/samples.parquet", readFileSync(samplesParquet)],
    ]);

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const tacoSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(tacoPath)
    );

    try {
      await tacoSession.initialize({
        version: 1,
        kind: "value",
        archivePath: ["METADATA/samples.parquet"],
        innerFormat: "parquet",
        row: 1,
        column: "city",
      });
      await dispatch({ type: "ready" });

      const errMsg = postedMessages.find((m) => m.type === "error");
      if (
        errMsg &&
        String(errMsg.message).includes("Failed to load DuckDB 'zipfs' extension")
      ) {
        ctx.skip(`zipfs extension unavailable offline: ${errMsg.message}`);
        return;
      }

      const schemaMsg = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "Expected schemaLoaded for .tacozip");
      assert.deepEqual(
        schemaMsg.schema.tables.map((tbl) => tbl.name),
        ["METADATA/samples", "COLLECTION"]
      );
      assert.equal(schemaMsg.schema.tables[0].rowCount, 2);

      const queryMsg = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(queryMsg, "Expected queryResult for .tacozip deep-link");
      assert.equal(queryMsg.table, "METADATA/samples");
      assert.equal(queryMsg.highlightRow, 1);
      assert.equal(queryMsg.highlightColumn, "city");
      assert.deepEqual(queryMsg.rows, [
        [1, "Berlin"],
        [2, "Paris"],
      ]);
    } finally {
      tacoSession.dispose();
    }
  });

  it("opens .vortex files and applies deep-link highlighting when vortex extension is available", async (ctx) => {
    const { DripViewSession } = env.exports.ai;
    const vortexPath = join(sessionDir, "session-sample.vortex");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        try {
          await conn.run("LOAD vortex");
        } catch {
          await conn.run("INSTALL vortex");
          await conn.run("LOAD vortex");
        }
        const escaped = vortexPath.replace(/'/g, "''");
        await conn.run(
          `COPY (SELECT 1 AS id, 'alpha' AS msg UNION ALL SELECT 2, 'beta') TO '${escaped}' (FORMAT VORTEX)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.skip(`vortex extension unavailable offline: ${msg}`);
        return;
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const vtxSession = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(vortexPath)
    );

    try {
      await vtxSession.initialize({
        version: 1,
        kind: "value",
        row: 1,
        column: "msg",
      });
      await dispatch({ type: "ready" });

      const errMsg = postedMessages.find((m) => m.type === "error");
      if (
        errMsg &&
        String(errMsg.message).includes("Failed to load DuckDB 'vortex' extension")
      ) {
        ctx.skip(`vortex extension unavailable offline: ${errMsg.message}`);
        return;
      }

      const schemaMsg = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.ok(schemaMsg, "Expected schemaLoaded for .vortex");
      assert.deepEqual(
        schemaMsg.schema.tables.map((tbl) => tbl.name),
        ["data"]
      );
      assert.equal(schemaMsg.schema.tables[0].rowCount, 2);
      assert.equal(Boolean(schemaMsg.schema.tables[0].rowCountEstimated), false);

      const queryMsg = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(queryMsg, "Expected queryResult for .vortex deep-link");
      assert.equal(queryMsg.table, "data");
      assert.equal(queryMsg.highlightRow, 1);
      assert.equal(queryMsg.highlightColumn, "msg");
      assert.deepEqual(queryMsg.rows, [
        [1, "alpha"],
        [2, "beta"],
      ]);
    } finally {
      vtxSession.dispose();
    }
  });

  it("supports structured view filters in table, query, refresh, export, chart, and RemoteDbProvider modes", async () => {
    const { RemoteDbProvider, ai } = env.exports;
    const { DripViewSession } = ai;
    const filterCsv = join(sessionDir, "filter-data.csv");
    writeFileSync(
      filterCsv,
      [
        "id,tag,score",
        "1,alpha,10",
        "2,50%_beta,20",
        "3,,30",
        "4,alpha,40",
        "5,gamma,50",
      ].join("\n"),
      "utf8"
    );

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(filterCsv)
    );

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      const initSchema = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.equal(initSchema.schema.tables[0].rowCount, 5);

      const initResult = postedMessages.find((m) => m.type === "queryResult");
      assert.equal(initResult.executedSql, 'SELECT * FROM "data"');

      // 1. Filtered selectTable (contains with %/_ + numeric range + ORDER BY)
      const filters1 = [
        { id: "f1", column: "tag", op: "contains", value: "50%_", columnType: "VARCHAR" },
      ];
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        pageSize: 100,
        filters: filters1,
      });
      const pctRes = postedMessages[postedMessages.length - 1];
      assert.equal(pctRes.totalRows, 1);
      assert.deepEqual(pctRes.rows, [[2, "50%_beta", 20]]);
      assert.deepEqual(pctRes.filters, filters1);

      // Schema table row count must NOT be overwritten by filtered table loads
      const schemaUpdatesAfterFilter = postedMessages
        .filter((m) => m.type === "schemaLoaded")
        .pop();
      assert.equal(schemaUpdatesAfterFilter.schema.tables[0].rowCount, 5);

      // 2. IS NULL and IS NOT NULL + numeric filter + pagination + export
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        pageSize: 100,
        filters: [{ id: "f2", column: "tag", op: "is_null" }],
      });
      const nullRes = postedMessages[postedMessages.length - 1];
      assert.deepEqual(nullRes.rows, [[3, null, 30]]);

      const rangeFilters = [
        { id: "f3", column: "tag", op: "is_not_null" },
        { id: "f4", column: "score", op: "gte", value: "20", columnType: "BIGINT" },
      ];
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        pageSize: 10,
        sortColumn: "id",
        sortDir: "DESC",
        filters: rangeFilters,
      });
      const page0 = postedMessages[postedMessages.length - 1];
      assert.equal(page0.totalRows, 3);
      assert.deepEqual(page0.rows, [
        [5, "gamma", 50],
        [4, "alpha", 40],
        [2, "50%_beta", 20],
      ]);

      // Export reflects filtered + sorted dataset
      const filteredExportPath = join(sessionDir, "filtered_export.csv");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(filteredExportPath);
      await dispatch({ type: "exportToFile", format: "csv" });
      assert.deepEqual(
        readFileSync(filteredExportPath, "utf8").trim().split("\n"),
        ["id,tag,score", "5,gamma,50", "4,alpha,40", "2,50%_beta,20"]
      );

      // Chart query reflects filtered dataset
      await dispatch({
        type: "getChartQuery",
        resultId: page0.resultId,
        requestKey: "rk-filtered-bar",
        request: { chartType: "bar", xCol: "tag", yCol: "score", agg: "sum", sort: "value_desc" },
      });
      const chartMsg = postedMessages[postedMessages.length - 1];
      assert.equal(chartMsg.type, "chartResult");
      assert.equal(chartMsg.error, undefined);
      assert.equal(chartMsg.result.payload.kind, "category");
      assert.equal(chartMsg.result.payload.totalCategories, 3);
      assert.deepEqual(chartMsg.result.payload.categories, ["gamma", "alpha", "50%_beta"]);
      assert.deepEqual(chartMsg.result.payload.series[0].values, [50, 40, 20]);

      // Refresh preserves table filters
      const beforeRefresh = postedMessages.length;
      await dispatch({ type: "refresh" });
      const refreshedTbl = postedMessages
        .slice(beforeRefresh)
        .find((m) => m.type === "queryResult");
      assert.equal(refreshedTbl.totalRows, 3);
      assert.deepEqual(refreshedTbl.filters, rangeFilters);

      // Filtered countTableRows must NOT overwrite cached schema rowCount
      await dispatch({
        type: "countTableRows",
        table: "data",
        resultId: refreshedTbl.resultId,
      });
      const filteredCountMsg = postedMessages[postedMessages.length - 1];
      assert.equal(filteredCountMsg.type, "tableCountUpdated");
      assert.equal(filteredCountMsg.rowCount, 3);
      const schemaAfterFilteredCount = postedMessages
        .filter((m) => m.type === "schemaLoaded")
        .pop();
      assert.notEqual(schemaAfterFilteredCount.schema.tables[0].rowCount, 3);

      // Filtered multi-page pagination (pageSize min is 10)
      const pagedCsv = join(sessionDir, "filter-paged.csv");
      writeFileSync(
        pagedCsv,
        ["id,grp", ...Array.from({ length: 15 }, (_, i) => `${i + 1},${i % 2 === 0 ? "even" : "odd"}`)].join("\n"),
        "utf8"
      );
      const pagedMock = createMockWebview();
      const pagedSession = new DripViewSession(
        createMockContext(env.mockVscode),
        pagedMock.webview,
        env.mockVscode.Uri.file(pagedCsv)
      );
      try {
        await pagedSession.initialize();
        await pagedMock.dispatch({ type: "ready" });
        const oddFilter = [{ id: "pf1", column: "grp", op: "eq", value: "odd", columnType: "VARCHAR" }];
        await pagedMock.dispatch({
          type: "selectTable",
          table: "data",
          page: 0,
          pageSize: 10,
          filters: oddFilter,
        });
        const p0Odd = pagedMock.postedMessages[pagedMock.postedMessages.length - 1];
        assert.equal(p0Odd.totalRows, 7);
        assert.equal(p0Odd.rows.length, 7);

        // Multi-page (> 10 rows) filtered pagination: page 0 -> 10 rows immediately + async count, page 1 -> 5 rows
        const beforeP0All = pagedMock.postedMessages.length;
        await pagedMock.dispatch({
          type: "selectTable",
          table: "data",
          page: 0,
          pageSize: 10,
          filters: [{ id: "pf3", column: "grp", op: "is_not_null" }],
        });
        const p0All = pagedMock.postedMessages
          .slice(beforeP0All)
          .find((m) => m.type === "queryResult");
        assert.ok(p0All);
        assert.equal(p0All.hasMore, true);
        assert.equal(p0All.rows.length, 10);
        for (let attempt = 0; attempt < 40; attempt++) {
          if (
            pagedMock.postedMessages
              .slice(beforeP0All)
              .some((m) => m.type === "tableCountUpdated" && m.resultId === p0All.resultId)
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const p0AllCount = pagedMock.postedMessages
          .slice(beforeP0All)
          .find((m) => m.type === "tableCountUpdated" && m.resultId === p0All.resultId);
        assert.equal(p0AllCount?.rowCount, 15);
        assert.equal(p0AllCount?.rowCountEstimated, false);

        await pagedMock.dispatch({
          type: "selectTable",
          table: "data",
          page: 1,
          pageSize: 10,
          filters: [{ id: "pf3", column: "grp", op: "is_not_null" }],
        });
        const p1All = pagedMock.postedMessages[pagedMock.postedMessages.length - 1];
        assert.equal(p1All.totalRows, 15);
        assert.equal(p1All.rows.length, 5);
        assert.equal(p1All.rows[0][0], 11);
      } finally {
        pagedSession.dispose();
      }

      // 3. filterQueryResult on wrappable SQL (never nests AS _q, keeps baseSql clean)
      const baseSql = 'SELECT id, tag, score FROM "data"';
      await dispatch({ type: "runQuery", sql: baseSql });
      const qInit = postedMessages[postedMessages.length - 1];

      const qFilter1 = [
        { id: "qf1", column: "tag", op: "eq", value: "alpha", columnType: "VARCHAR" },
      ];
      await dispatch({
        type: "filterQueryResult",
        resultId: qInit.resultId,
        filters: qFilter1,
      });
      const qFiltered1 = postedMessages[postedMessages.length - 1];
      assert.equal(qFiltered1.executedSql, undefined);
      assert.equal(qFiltered1.activeSql, baseSql);
      assert.equal(qFiltered1.totalRows, 2);
      assert.equal((qFiltered1.exportSql.match(/AS _q/g) ?? []).length, 1);

      const qFilter2 = [
        ...qFilter1,
        { id: "qf2", column: "score", op: "gt", value: "20", columnType: "BIGINT" },
      ];
      await dispatch({
        type: "filterQueryResult",
        resultId: qFiltered1.resultId,
        filters: qFilter2,
      });
      const qFiltered2 = postedMessages[postedMessages.length - 1];
      assert.equal(qFiltered2.totalRows, 1);
      assert.deepEqual(qFiltered2.rows, [[4, "alpha", 40]]);
      assert.equal((qFiltered2.exportSql.match(/AS _q/g) ?? []).length, 1);

      // Refresh preserves query filters without nesting
      const beforeQRefresh = postedMessages.length;
      await dispatch({ type: "refresh" });
      const refreshedQ = postedMessages
        .slice(beforeQRefresh)
        .find((m) => m.type === "queryResult");
      assert.equal(refreshedQ.activeSql, baseSql);
      assert.equal(refreshedQ.totalRows, 1);
      assert.deepEqual(refreshedQ.filters, qFilter2);

      // applyToSql ("Edit in SQL") bakes filters into executedSql and clears view chips
      await dispatch({
        type: "filterQueryResult",
        resultId: refreshedQ.resultId,
        filters: qFilter2,
        applyToSql: true,
      });
      const bakedMsg = postedMessages[postedMessages.length - 1];
      assert.equal(bakedMsg.filters, undefined);
      assert.ok(bakedMsg.executedSql.includes("AS _q"));
      assert.equal((bakedMsg.executedSql.match(/AS _q/g) ?? []).length, 1);

      // sortQueryResult with wrapInSql preserves active filters too
      await dispatch({
        type: "runQuery",
        sql: baseSql,
        filters: qFilter1,
        skipHistory: true,
      });
      const wrapSrc = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "sortQueryResult",
        resultId: wrapSrc.resultId,
        sortColumn: "id",
        sortDir: "DESC",
        wrapInSql: true,
      });
      const wrapSortFiltered = postedMessages[postedMessages.length - 1];
      assert.equal(wrapSortFiltered.filters, undefined);
      assert.ok(wrapSortFiltered.executedSql.includes(`"tag" = 'alpha'`));
      assert.ok(wrapSortFiltered.executedSql.includes('ORDER BY "id" DESC'));
      assert.deepEqual(wrapSortFiltered.rows, [
        [4, "alpha", 40],
        [1, "alpha", 10],
      ]);

      // 4. Non-wrappable SUMMARIZE query filters in memory and restores cleanly
      await dispatch({ type: "summarize", table: "data" });
      const sumMsg = postedMessages[postedMessages.length - 1];
      const origSumRows = sumMsg.totalRows;
      await dispatch({
        type: "filterQueryResult",
        resultId: sumMsg.resultId,
        filters: [
          { id: "sf1", column: "column_name", op: "eq", value: "tag", columnType: "VARCHAR" },
        ],
      });
      const sumFiltered = postedMessages[postedMessages.length - 1];
      assert.equal(sumFiltered.totalRows, 1);
      assert.equal(sumFiltered.rows[0][0], "tag");

      await dispatch({
        type: "filterQueryResult",
        resultId: sumMsg.resultId,
        filters: [],
      });
      const sumCleared = postedMessages[postedMessages.length - 1];
      assert.equal(sumCleared.totalRows, origSumRows);

      // 5. Undo/redo restore via runQuery with filters + sortColumn + skipHistory
      await dispatch({
        type: "runQuery",
        sql: baseSql,
        filters: qFilter1,
        sortColumn: "id",
        sortDir: "DESC",
        skipHistory: true,
      });
      const restoredMsg = postedMessages[postedMessages.length - 1];
      assert.equal(restoredMsg.sortColumn, "id");
      assert.equal(restoredMsg.sortDir, "DESC");
      assert.deepEqual(restoredMsg.rows, [
        [4, "alpha", 40],
        [1, "alpha", 10],
      ]);

      // 6. RemoteDbProvider filtered getTableData routes via runReadOnlyQuery with dialect quoting
      const executedRemoteSql = [];
      const mockApi = {
        version: 1,
        async getSchema() {
          return { tables: [] };
        },
        async getTableData() {
          throw new Error("Should not call unfiltered getTableData when filters exist");
        },
        async runReadOnlyQuery(_uri, sql) {
          executedRemoteSql.push(sql);
          return {
            columns: [{ name: "id", type: "INT" }],
            rows: [[1], [2]],
            totalRows: 2,
            timeMs: 1,
          };
        },
      };
      const mysqlRemote = new RemoteDbProvider(
        "dripdb://conn/1",
        { id: "1", uri: "dripdb://conn/1", name: "my", detail: "d", format: "mysql" },
        mockApi
      );
      const pgRemote = new RemoteDbProvider(
        "dripdb://conn/2",
        { id: "2", uri: "dripdb://conn/2", name: "pg", detail: "d", format: "postgres" },
        mockApi
      );
      const myRes = await mysqlRemote.getTableData(
        "users",
        0,
        "id",
        "DESC",
        undefined,
        10,
        undefined,
        [{ id: "m1", column: "name", op: "contains", value: "ali", columnType: "VARCHAR" }]
      );
      assert.equal(myRes.rows.length, 2);
      assert.ok(
        executedRemoteSql[0].includes("FROM `users` WHERE LOWER(CAST(`name` AS CHAR)) LIKE LOWER('%ali%')") &&
          executedRemoteSql[0].includes("ORDER BY `id` DESC LIMIT 11 OFFSET 0")
      );

      await pgRemote.getTableData(
        "public.users",
        1,
        "id",
        "ASC",
        undefined,
        10,
        undefined,
        [{ id: "p1", column: "age", op: "gte", value: "18", columnType: "INTEGER" }]
      );
      assert.ok(
        executedRemoteSql[1].includes('FROM "public"."users" WHERE "age" >= 18 ORDER BY "id" ASC LIMIT 11 OFFSET 10')
      );
    } finally {
      env.mockState.saveDialogUri = undefined;
      session.dispose();
    }
  });

  it("computes DuckDB, filtered, query, and RemoteDbProvider column summaries via getColumnSummary", async () => {
    const { RemoteDbProvider, ai } = env.exports;
    const { DripViewSession, computeTableColumnSummary } = ai;
    const sumParquet = join(sessionDir, "summary-test.parquet");

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        const escaped = sumParquet.replace(/'/g, "''");
        await conn.run(`
          COPY (
            SELECT * FROM (VALUES
              (-10, '2026-01-01'::DATE, 'alpha'),
              (0,   '2026-01-05'::DATE, 'alpha'),
              (10,  '2026-01-10'::DATE, ''),
              (20,  '2026-01-15'::DATE, 'beta'),
              (30,  '2026-01-20'::DATE, 'gamma'),
              (40,  '2026-01-25'::DATE, 'delta'),
              (50,  '2026-01-30'::DATE, 'epsilon'),
              (60,  '2026-02-05'::DATE, 'zeta'),
              (70,  '2026-02-10'::DATE, 'eta'),
              (80,  '2026-02-15'::DATE, 'theta'),
              (90,  '2026-02-20'::DATE, 'iota'),
              (100, '2026-02-25'::DATE, 'kappa'),
              (NULL, NULL, NULL)
            ) t(val, dt, cat)
          ) TO '${escaped}' (FORMAT PARQUET)
        `);
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(sumParquet)
    );

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      const initRes = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(initRes);

      // Numeric table column summary
      await dispatch({
        type: "getColumnSummary",
        column: "val",
        resultId: initRes.resultId,
      });
      const numMsg = postedMessages[postedMessages.length - 1];
      assert.equal(numMsg.type, "columnSummary");
      assert.equal(numMsg.column, "val");
      assert.equal(numMsg.summary.scope, "table");
      assert.equal(numMsg.summary.totalRows, 13);
      assert.equal(numMsg.summary.nonNullCount, 12);
      assert.equal(numMsg.summary.nullCount, 1);
      assert.equal(numMsg.summary.min, "-10");
      assert.equal(numMsg.summary.max, "100");
      assert.equal(numMsg.summary.zeroCount, 1);
      assert.equal(numMsg.summary.negativeCount, 1);
      assert.equal(numMsg.summary.histogramKind, "numeric");
      assert.equal(numMsg.summary.histogram.length, 16);
      assert.equal(
        numMsg.summary.histogram.reduce((a, b) => a + b.count, 0),
        12
      );

      // Date table column summary
      await dispatch({
        type: "getColumnSummary",
        column: "dt",
        resultId: initRes.resultId,
      });
      const dtMsg = postedMessages[postedMessages.length - 1];
      assert.equal(dtMsg.summary.histogramKind, "date");
      assert.equal(dtMsg.summary.min, "2026-01-01");
      assert.equal(dtMsg.summary.max, "2026-02-25");
      assert.equal(
        dtMsg.summary.histogram.reduce((a, b) => a + b.count, 0),
        12
      );

      // Text table column summary (top 10 + otherCount + empty string)
      await dispatch({
        type: "getColumnSummary",
        column: "cat",
        resultId: initRes.resultId,
      });
      const catMsg = postedMessages[postedMessages.length - 1];
      assert.equal(catMsg.summary.emptyStringCount, 1);
      assert.equal(catMsg.summary.topValues.length, 10);
      assert.equal(catMsg.summary.topValues[0].value, "alpha");
      assert.equal(catMsg.summary.topValues[0].count, 2);
      assert.equal(catMsg.summary.otherCount, 1);

      // Filtered table summary reflects filtered subset
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        filters: [{ id: "f1", column: "val", op: "gte", value: "50", columnType: "INTEGER" }],
      });
      const filteredRes = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "getColumnSummary",
        column: "val",
        resultId: filteredRes.resultId,
      });
      const filteredSumMsg = postedMessages[postedMessages.length - 1];
      assert.equal(filteredSumMsg.summary.scope, "filtered_table");
      assert.equal(filteredSumMsg.summary.totalRows, 6);
      assert.equal(filteredSumMsg.summary.nullCount, 0);
      assert.equal(filteredSumMsg.summary.min, "50");
      assert.equal(filteredSumMsg.summary.max, "100");

      // Failing filtered selectTable emits error and preserves prior active result state
      await dispatch({
        type: "selectTable",
        table: "data",
        page: 0,
        filters: [{ id: "f_bad", column: "val", op: "eq", value: "not_a_number", columnType: "INTEGER" }],
      });
      const badFilterMsg = postedMessages[postedMessages.length - 1];
      assert.equal(badFilterMsg.type, "error");
      const beforePreserveRefresh = postedMessages.length;
      await dispatch({ type: "refresh" });
      const preservedAfterErr = postedMessages
        .slice(beforePreserveRefresh)
        .find((m) => m.type === "queryResult");
      assert.ok(preservedAfterErr);
      assert.equal(preservedAfterErr.totalRows, 6);
      assert.deepEqual(preservedAfterErr.filters, [
        { id: "f1", column: "val", op: "gte", value: "50", columnType: "INTEGER" },
      ]);

      // Missing column returns clean error message
      await dispatch({
        type: "getColumnSummary",
        column: "does_not_exist",
        resultId: preservedAfterErr.resultId,
      });
      const missingMsg = postedMessages[postedMessages.length - 1];
      assert.equal(missingMsg.type, "columnSummary");
      assert.ok(missingMsg.error?.includes("does_not_exist"));

      // Custom query summary runs in memory
      await dispatch({
        type: "runQuery",
        sql: 'SELECT val * 2 AS doubled FROM "data" WHERE val IS NOT NULL',
      });
      const qRes = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "getColumnSummary",
        column: "doubled",
        resultId: qRes.resultId,
      });
      const qSumMsg = postedMessages[postedMessages.length - 1];
      assert.equal(qSumMsg.summary.scope, "query");
      assert.equal(qSumMsg.summary.max, "200");

      // SUMMARIZE query summary runs in memory
      await dispatch({ type: "summarize", table: "data" });
      const sumQueryRes = postedMessages[postedMessages.length - 1];
      await dispatch({
        type: "getColumnSummary",
        column: "column_name",
        resultId: sumQueryRes.resultId,
      });
      const sumColMsg = postedMessages[postedMessages.length - 1];
      assert.equal(sumColMsg.summary.scope, "query");
      assert.equal(sumColMsg.summary.totalRows, 3);

      // RemoteDbProvider uses dialect-safe SQL without DuckDB-only syntax
      const remoteQueries = [];
      const remoteProvider = new RemoteDbProvider(
        "dripdb://conn/1",
        { id: "1", uri: "dripdb://conn/1", name: "pg", detail: "d", format: "postgres" },
        {
          version: 1,
          async getSchema() {
            return { tables: [] };
          },
          async getTableData() {
            throw new Error("unused");
          },
          async runReadOnlyQuery(_uri, sql) {
            remoteQueries.push(sql);
            if (sql.includes("GROUP BY")) {
              return {
                columns: [
                  { name: "_bin", type: "INTEGER" },
                  { name: "_cnt", type: "BIGINT" },
                ],
                rows: [
                  [0, 3],
                  [15, 2],
                ],
                totalRows: 2,
                timeMs: 1,
              };
            }
            return {
              columns: [],
              rows: [[10, 9, 5, 1, 100, 50, 450, 0, 0]],
              totalRows: 1,
              timeMs: 1,
            };
          },
        }
      );
      const remoteSummary = await computeTableColumnSummary({
        provider: remoteProvider,
        table: "public.orders",
        column: "amount",
        columnType: "NUMERIC",
      });
      assert.equal(remoteSummary.totalRows, 10);
      assert.equal(remoteSummary.nullCount, 1);
      assert.equal(remoteSummary.mean, 50);
      assert.equal(remoteSummary.histogram?.length, 16);
      assert.ok(
        remoteQueries.every(
          (sql) =>
            !sql.includes("QUANTILE_CONT") &&
            !sql.includes("FILTER (") &&
            !sql.includes("::BIGINT")
        )
      );
    } finally {
      session.dispose();
    }
  });

  it("prefetches initial page in parallel with webview boot and resolves large CSV row counts asynchronously", async () => {
    const { ai } = env.exports;
    const { DripViewSession } = ai;
    const largeCsv = join(sessionDir, "large_async_count.csv");
    const lines = ["id,label"];
    for (let i = 1; i <= 625; i++) {
      lines.push(`${i},row_${i}`);
    }
    writeFileSync(largeCsv, lines.join("\n") + "\n", "utf8");

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(largeCsv)
    );

    try {
      await session.initialize();
      assert.equal(postedMessages.length, 0);

      await dispatch({ type: "ready" });
      const initialSchema = postedMessages.find((m) => m.type === "schemaLoaded");
      const initialQuery = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(initialSchema);
      assert.ok(initialQuery);
      assert.equal(initialQuery.rows.length, 500);
      assert.equal(initialQuery.hasMore, true);
      assert.equal(initialQuery.totalRowsEstimated, true);
      assert.equal(initialQuery.totalRows, -1);

      for (let attempt = 0; attempt < 50; attempt++) {
        if (postedMessages.some((m) => m.type === "tableCountUpdated")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const countMsg = postedMessages.find((m) => m.type === "tableCountUpdated");
      assert.equal(countMsg?.rowCount, 625);
      assert.equal(countMsg?.rowCountEstimated, false);
      assert.equal(countMsg?.resultId, initialQuery.resultId);
      const updatedSchema = postedMessages
        .filter((m) => m.type === "schemaLoaded")
        .pop();
      assert.equal(updatedSchema?.schema.tables[0]?.rowCount, 625);
    } finally {
      session.dispose();
    }
  });

  it("emits engineState for remote MySQL sessions, forwards filters in AutoRemoteProvider, and guides DuckDB switching", async () => {
    const { ai, createProviderForUri } = env.exports;
    const { DripViewSession } = ai;
    const saved = {
      dialect: env.mockParams.dialect,
      ssl: env.mockParams.ssl,
      remoteEngine: env.mockState.remoteEngine,
      allowCredentialDelivery: env.mockState.allowCredentialDelivery,
      noticeDecision: env.mockState.noticeDecision,
      noticePromptCount: env.mockState.noticePromptCount,
    };

    try {
      env.mockParams.dialect = "mysql";
      env.mockParams.ssl = "require";
      env.mockState.remoteEngine = "auto";
      env.mockState.allowCredentialDelivery = true;
      env.mockState.noticeDecision = undefined;
      env.mockState.noticePromptCount = 0;

      // 1. Native MySQL session with strict ssl='require' -> native engineState + blocked DuckDB switch
      const mockContext = createMockContext(env.mockVscode);
      const { webview, postedMessages, dispatch } = createMockWebview();
      const session = new DripViewSession(
        mockContext,
        webview,
        env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
      );
      try {
        await session.initialize();
        await dispatch({ type: "ready" });
        const engineMsg = postedMessages.find((m) => m.type === "engineState");
        assert.ok(engineMsg, "Expected initial engineState message");
        assert.equal(engineMsg.engineKind, "native");
        assert.equal(engineMsg.sqlDialect, "mysql");
        assert.equal(engineMsg.isRemote, true);
        assert.equal(engineMsg.remoteDialect, "mysql");
        assert.equal(engineMsg.canSwitchEngine, false);
        assert.match(engineMsg.switchBlockedReason, /require|TLS|hostname/i);

        // Selecting a table + applying a filter in native MySQL emits backtick activeSql
        await dispatch({
          type: "selectTable",
          table: "orders",
          page: 0,
          filters: [{ id: "f1", column: "status", op: "eq", value: "open" }],
        });
        const qr = postedMessages.filter((m) => m.type === "queryResult").pop();
        assert.equal(qr?.activeSql, "SELECT * FROM `orders` WHERE `status` = 'open'");

        // Incompatible action (summarize) while TLS blocks DuckDB switch cancels cleanly without crashing
        await dispatch({ type: "summarize", table: "orders" });
        assert.ok(postedMessages.some((m) => m.type === "queryCancelled"));

        // Export while TLS blocks DuckDB switch cancels cleanly
        await dispatch({ type: "exportToFile", format: "csv", resultId: qr.resultId });
        assert.ok(postedMessages.some((m) => m.type === "exportCancelled"));
      } finally {
        session.dispose();
      }

      // 2. Native PostgreSQL with ssl='disable' -> switching to DuckDB can be prompted & declined cleanly
      env.mockParams.dialect = "postgres";
      env.mockParams.ssl = "disable";
      env.mockState.remoteEngine = "native";
      env.mockState.noticeDecision = undefined;
      const mockContext2 = createMockContext(env.mockVscode);
      const wv2 = createMockWebview();
      const session2 = new DripViewSession(
        mockContext2,
        wv2.webview,
        env.mockVscode.Uri.parse("dripdb://postgres/conn-1")
      );
      try {
        await session2.initialize();
        await wv2.dispatch({ type: "ready" });
        const engineMsg2 = wv2.postedMessages.find((m) => m.type === "engineState");
        assert.equal(engineMsg2?.engineKind, "native");
        assert.equal(engineMsg2?.sqlDialect, "postgres");
        assert.equal(engineMsg2?.canSwitchEngine, true);
        assert.equal(engineMsg2?.switchTarget, "duckdb");

        const beforeCount = env.mockState.noticePromptCount;
        await wv2.dispatch({ type: "summarize", table: "orders" });
        assert.equal(env.mockState.noticePromptCount, beforeCount + 1);
        assert.ok(wv2.postedMessages.some((m) => m.type === "queryCancelled"));
      } finally {
        session2.dispose();
      }

      // 3. AutoRemoteProvider forwards filters in getTableData
      env.mockParams.dialect = "mysql";
      env.mockParams.ssl = "skip-verify";
      env.mockState.remoteEngine = "auto";
      const autoProvider = await createProviderForUri(
        env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
      );
      assert.equal(typeof autoProvider.getTableData, "function");
      assert.equal(autoProvider.getTableData.length >= 8, true);
      assert.equal(
        typeof autoProvider.getDiagramMetadata,
        "function",
        "AutoRemoteProvider must forward getDiagramMetadata to the active provider"
      );
      autoProvider.dispose();
    } finally {
      env.mockParams.dialect = saved.dialect;
      env.mockParams.ssl = saved.ssl;
      env.mockState.remoteEngine = saved.remoteEngine;
      env.mockState.allowCredentialDelivery = saved.allowCredentialDelivery;
      env.mockState.noticeDecision = saved.noticeDecision;
      env.mockState.noticePromptCount = saved.noticePromptCount;
    }
  });

  it("opens folder datasets in DripViewSession and emits datasetState", async () => {
    const { DripViewSession } = env.exports.ai;
    const hiveDir = join(sessionDir, "session-hive-ds");
    mkdirSync(join(hiveDir, "region=eu"), { recursive: true });
    mkdirSync(join(hiveDir, "region=us"), { recursive: true });

    {
      const inst = await DuckDBInstance.create();
      const conn = await inst.connect();
      try {
        await conn.run(
          `COPY (SELECT 1 AS id, 'Berlin' AS city) TO '${join(hiveDir, "region=eu", "a.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
        await conn.run(
          `COPY (SELECT 2 AS id, 'Austin' AS city) TO '${join(hiveDir, "region=us", "b.parquet").replace(/'/g, "''")}' (FORMAT PARQUET)`
        );
      } finally {
        conn.disconnectSync();
        inst.closeSync();
      }
    }

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(hiveDir)
    );
    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      const dsMsg = postedMessages.find((m) => m.type === "datasetState");
      assert.ok(dsMsg, "Expected datasetState message for folder dataset");
      assert.equal(dsMsg.datasetKind, "hive-parquet");
      assert.equal(dsMsg.badgeLabel, "Hive Parquet");

      const schemaMsg = postedMessages.find((m) => m.type === "schemaLoaded");
      assert.equal(schemaMsg?.schema.tables[0]?.name, "data");
      assert.equal(schemaMsg?.schema.tables[0]?.rowCount, 2);

      const queryMsg = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(queryMsg, "Expected initial queryResult for folder dataset");
      assert.equal(queryMsg.totalRows, 2);
      assert.ok(queryMsg.columns.some((c) => c.name === "region"));
    } finally {
      session.dispose();
    }
  });

  it("handles all initialize()/ready concurrency permutations across local, deep-link, error, and remote sessions", async () => {
    const { DripViewSession } = env.exports.ai;

    // 1. Local CSV file
    await runSessionLifecyclePermutations({
      createSession: async () => {
        const mockContext = createMockContext(env.mockVscode);
        const { webview, postedMessages, dispatch } = createMockWebview();
        const session = new DripViewSession(mockContext, webview, tracksUri);
        return { session, dispatch, postedMessages };
      },
      verify: async ({ mode, postedMessages }) => {
        assert.equal(
          postedMessages.filter((m) => m.type === "capabilities").length,
          1,
          `capabilities count in local/${mode}`
        );
        assert.equal(
          postedMessages.filter((m) => m.type === "settingsUpdated").length,
          1,
          `settingsUpdated count in local/${mode}`
        );
        assert.ok(
          postedMessages.some((m) => m.type === "schemaLoaded"),
          `schemaLoaded present in local/${mode}`
        );
        const qr = postedMessages.filter((m) => m.type === "queryResult");
        assert.equal(qr.length, 1, `queryResult count in local/${mode}`);
        assert.equal(qr[0].rows.length, 3, `row count in local/${mode}`);
        assert.equal(qr[0].rows[0][1], "For Those About To Rock");
      },
    });

    // 2. Deep-link initialTarget
    await runSessionLifecyclePermutations({
      createSession: async () => {
        const mockContext = createMockContext(env.mockVscode);
        const { webview, postedMessages, dispatch } = createMockWebview();
        const session = new DripViewSession(mockContext, webview, tracksUri);
        return {
          session,
          dispatch,
          postedMessages,
          initialTarget: {
            version: 1,
            kind: "value",
            table: "data",
            row: 1,
            column: "name",
          },
        };
      },
      verify: async ({ mode, postedMessages }) => {
        const qr = postedMessages.filter((m) => m.type === "queryResult");
        assert.equal(qr.length, 1, `queryResult count in deeplink/${mode}`);
        assert.equal(qr[0].highlightRow, 1, `highlightRow in deeplink/${mode}`);
        assert.equal(
          qr[0].highlightColumn,
          "name",
          `highlightColumn in deeplink/${mode}`
        );
      },
    });

    // 3. Init error path (missing file)
    const missingUri = env.mockVscode.Uri.file(
      join(sessionDir, "does-not-exist-lifecycle.parquet")
    );
    await runSessionLifecyclePermutations({
      createSession: async () => {
        const mockContext = createMockContext(env.mockVscode);
        const { webview, postedMessages, dispatch } = createMockWebview();
        const session = new DripViewSession(mockContext, webview, missingUri);
        return { session, dispatch, postedMessages };
      },
      verify: async ({ mode, postedMessages }) => {
        assert.equal(
          postedMessages.filter((m) => m.type === "capabilities").length,
          1,
          `capabilities count in error/${mode}`
        );
        assert.equal(
          postedMessages.filter((m) => m.type === "settingsUpdated").length,
          1,
          `settingsUpdated count in error/${mode}`
        );
        assert.equal(
          postedMessages.filter((m) => m.type === "error").length,
          1,
          `error count in error/${mode}`
        );
        assert.equal(
          postedMessages.some((m) => m.type === "queryResult"),
          false,
          `no queryResult in error/${mode}`
        );
      },
    });

    // 4. Remote DripDB session
    const savedRemoteEngine = env.mockState.remoteEngine;
    const savedLargeRemoteMode = env.mockState.largeRemoteMode;
    env.mockState.remoteEngine = "native";
    env.mockState.largeRemoteMode = true;
    try {
      await runSessionLifecyclePermutations({
        createSession: async () => {
          const mockContext = createMockContext(env.mockVscode);
          const { webview, postedMessages, dispatch } = createMockWebview();
          const session = new DripViewSession(
            mockContext,
            webview,
            env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
          );
          return { session, dispatch, postedMessages };
        },
        verify: async ({ mode, postedMessages }) => {
          assert.ok(
            postedMessages.some((m) => m.type === "engineState"),
            `engineState present in remote/${mode}`
          );
          assert.ok(
            postedMessages.some((m) => m.type === "schemaLoaded"),
            `schemaLoaded present in remote/${mode}`
          );
          assert.equal(
            postedMessages.some((m) => m.type === "queryResult"),
            false,
            `no automatic queryResult in remote/${mode}`
          );
        },
      });
    } finally {
      env.mockState.remoteEngine = savedRemoteEngine;
      env.mockState.largeRemoteMode = savedLargeRemoteMode;
    }
  });

  it("computes batched column sparklines on local tables and avoids scanning remote DBs", async () => {
    const { DripViewSession, computeTableColumnSparklines } = env.exports.ai;
    const { DuckDBProvider } = env.exports;

    // Multi-page DuckDB table (> 500 rows) to force the SQL batched path
    const bigDbPath = join(sessionDir, "sparklines_test.duckdb");
    const inst = await DuckDBInstance.create(bigDbPath);
    const conn = await inst.connect();
    await conn.run(
      `CREATE TABLE events AS
       SELECT i::INTEGER AS id,
              (i % 100)::DOUBLE AS metric,
              CASE WHEN i % 10 = 0 THEN NULL ELSE ('cat_' || (i % 4)) END AS category,
              (i % 3 = 0) AS flag,
              DATE '2025-01-01' + (i % 30)::INTEGER AS event_date
       FROM range(0, 620) t(i)`
    );
    conn.closeSync();
    inst.closeSync();

    // Direct helper test with filter
    const prov = new DuckDBProvider(bigDbPath);
    try {
      await prov.connect();
      const batches = [];
      const results = await computeTableColumnSparklines({
        provider: prov,
        table: "events",
        columns: [
          { name: "metric", type: "DOUBLE" },
          { name: "category", type: "VARCHAR" },
          { name: "flag", type: "BOOLEAN" },
          { name: "event_date", type: "DATE" },
        ],
        filters: [{ id: "f1", column: "flag", op: "eq", value: "true" }],
        totalRows: 207,
        onBatch: (b) => batches.push(b),
      });
      assert.equal(batches.length, 1);
      assert.equal(results.length, 4);
      const metric = results.find((r) => r.column === "metric");
      assert.equal(metric.scope, "filtered_table");
      assert.equal(metric.bins.length, 10);
      assert.ok(metric.totalRows > 0 && metric.totalRows < 620);
      const cat = results.find((r) => r.column === "category");
      assert.ok(cat.nullCount > 0);
      assert.ok(cat.topValues && cat.topValues.length > 0);
      assert.ok(!cat.distinctEstimated, "small table should use exact COUNT(DISTINCT)");

      // Explicit mode: "sampled" forces sampled scope
      const sampledRes = await computeTableColumnSparklines({
        provider: prov,
        table: "events",
        columns: [{ name: "category", type: "VARCHAR" }],
        totalRows: 620,
        mode: "sampled",
      });
      assert.equal(sampledRes[0].scope, "sampled");
      assert.ok(!sampledRes[0].distinctEstimated, "sampled scan should use exact COUNT(DISTINCT)");
      assert.ok(
        sampledRes[0].topValues && sampledRes[0].topValues.length > 0,
        "sampled scan should populate topValues for low-cardinality text"
      );

      // Explicit mode: "full" forces unsampled full-table scope even when totalRows > 100K
      const fullRes = await computeTableColumnSparklines({
        provider: prov,
        table: "events",
        columns: [{ name: "category", type: "VARCHAR" }],
        totalRows: 250_000,
        mode: "full",
      });
      assert.equal(fullRes[0].scope, "table");
      assert.ok(!fullRes[0].distinctEstimated);

      // Wide numeric table (>8 numeric columns in a 12-col chunk): EVERY column gets a histogram
      const wideDbPath = join(sessionDir, "sparklines_wide.duckdb");
      const wInst = await DuckDBInstance.create(wideDbPath);
      const wConn = await wInst.connect();
      const wideColsSql = Array.from({ length: 12 }, (_, i) => `(i + ${i})::DOUBLE AS c${i}`).join(", ");
      await wConn.run(`CREATE TABLE wide_nums AS SELECT ${wideColsSql} FROM range(0, 50) t(i)`);
      wConn.closeSync();
      wInst.closeSync();

      const wProv = new DuckDBProvider(wideDbPath);
      try {
        await wProv.connect();
        const wideCols = Array.from({ length: 12 }, (_, i) => ({ name: `c${i}`, type: "DOUBLE" }));
        const wideRes = await computeTableColumnSparklines({
          provider: wProv,
          table: "wide_nums",
          columns: wideCols,
          totalRows: 50,
        });
        assert.equal(wideRes.length, 12);
        for (const col of wideRes) {
          assert.equal(col.bins?.length, 10, `expected 10-bin histogram on ${col.column}`);
        }
      } finally {
        wProv.dispose();
      }
    } finally {
      prov.dispose();
    }

    // Session getColumnSparklines on multi-page local table
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(bigDbPath)
    );
    try {
      await session.initialize();
      await dispatch({ type: "ready" });
      const qr = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(qr, "expected initial queryResult");
      await dispatch({
        type: "getColumnSparklines",
        resultId: qr.resultId,
      });
      const sparkMsg = postedMessages.find((m) => m.type === "columnSparklines");
      assert.ok(sparkMsg, "expected columnSparklines message");
      assert.equal(sparkMsg.resultId, qr.resultId);
      assert.equal(sparkMsg.sparklines.length, 5);
      const metricSpark = sparkMsg.sparklines.find((s) => s.column === "metric");
      assert.equal(metricSpark.scope, "table");
      assert.equal(metricSpark.totalRows, 620);
      assert.equal(metricSpark.bins.length, 10);

      // Query result uses in-memory query scope
      await dispatch({
        type: "runQuery",
        sql: "SELECT id, metric FROM events LIMIT 10",
      });
      const qr2 = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      await dispatch({ type: "getColumnSparklines", resultId: qr2.resultId });
      const sparkMsg2 = postedMessages
        .filter((m) => m.type === "columnSparklines")
        .at(-1);
      assert.equal(sparkMsg2.resultId, qr2.resultId);
      assert.equal(sparkMsg2.sparklines[0].scope, "query");
    } finally {
      session.dispose();
    }

    // Remote DripDB session summarizes loaded page in memory (no remote background SQL)
    const savedRemoteEngine = env.mockState.remoteEngine;
    const savedLargeRemoteMode = env.mockState.largeRemoteMode;
    env.mockState.remoteEngine = "native";
    env.mockState.largeRemoteMode = true;
    try {
      const mockContext = createMockContext(env.mockVscode);
      const { webview, postedMessages, dispatch } = createMockWebview();
      const remoteSession = new DripViewSession(
        mockContext,
        webview,
        env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
      );
      try {
        await remoteSession.initialize();
        await dispatch({ type: "ready" });
        const schemaMsg = postedMessages.find((m) => m.type === "schemaLoaded");
        assert.ok(schemaMsg?.schema?.tables?.length > 0);
        const firstTable = schemaMsg.schema.tables[0].name;
        await dispatch({ type: "selectTable", table: firstTable, page: 0 });
        const qrRemote = postedMessages.filter((m) => m.type === "queryResult").at(-1);
        assert.ok(qrRemote);
        assert.equal(
          qrRemote.sparklinesAutoPaused,
          "native",
          "remote native multi-page table should auto-pause sparklines"
        );
        const countBefore = postedMessages.length;
        await dispatch({
          type: "getColumnSparklines",
          resultId: qrRemote.resultId,
        });
        assert.equal(
          postedMessages.slice(countBefore).some((m) => m.type === "columnSparklines"),
          false,
          "native multi-page table must not emit misleading page-only sparklines"
        );
      } finally {
        remoteSession.dispose();
      }
    } finally {
      env.mockState.remoteEngine = savedRemoteEngine;
      env.mockState.largeRemoteMode = savedLargeRemoteMode;
    }
  });

  it("emits imageCells badges and returns full PNG data URLs from getCellValue", async () => {
    const { DripViewSession } = env.exports.ai;
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const duckHex = Buffer.from(pngB64, "base64")
      .toString("hex")
      .replace(/(..)/g, "\\x$1");
    const dbPath = join(sessionDir, "images_session.duckdb");

    const inst = await DuckDBInstance.create(dbPath);
    const conn = await inst.connect();
    await conn.run(
      `CREATE TABLE assets AS
       SELECT 1 AS id, '${duckHex}'::BLOB AS raw_img, {'bytes': '${duckHex}'::BLOB, 'path': 'pixel.png'} AS hf_img
       UNION ALL
       SELECT 2 AS id, '\\x01\\x02\\x03\\x04'::BLOB AS raw_img, {'bytes': '\\x01\\x02\\x03\\x04'::BLOB, 'path': 'raw.bin'} AS hf_img`
    );
    conn.closeSync();
    inst.closeSync();

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(dbPath)
    );
    try {
      await session.initialize();
      await dispatch({ type: "ready" });
      const qr = postedMessages.find((m) => m.type === "queryResult");
      assert.ok(qr?.imageCells?.length === 2, "expected 2 imageCells badges");

      const blobBadge = qr.imageCells.find((b) => b.col === 1);
      const structBadge = qr.imageCells.find((b) => b.col === 2);
      assert.equal(blobBadge?.mime, "image/png");
      assert.equal(structBadge?.path, "pixel.png");

      await dispatch({
        type: "getCellValue",
        resultId: qr.resultId,
        row: 0,
        col: 2,
      });
      const cv = postedMessages.filter((m) => m.type === "cellValue").at(-1);
      assert.equal(cv?.image?.mime, "image/png");
      assert.equal(cv?.image?.path, "pixel.png");
      assert.equal(cv?.image?.dataUrl, `data:image/png;base64,${pngB64}`);

      // Verify in-memory sort of query results keeps image mapped to the right row
      await dispatch({
        type: "runQuery",
        sql: "SELECT id, hf_img FROM assets ORDER BY id ASC",
      });
      const qrQ = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      assert.equal(qrQ.imageCells?.length, 1);
      assert.equal(qrQ.imageCells[0].row, 0);

      await dispatch({
        type: "sortQueryResult",
        resultId: qrQ.resultId,
        sortColumn: "id",
        sortDir: "DESC",
      });
      const qrSorted = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      assert.equal(qrSorted.rows[0][0], 2);
      assert.equal(qrSorted.imageCells?.length, 1);
      assert.equal(qrSorted.imageCells[0].row, 1);

      await dispatch({
        type: "getCellValue",
        resultId: qrSorted.resultId,
        row: 1,
        col: 1,
      });
      const cvSorted = postedMessages.filter((m) => m.type === "cellValue").at(-1);
      assert.equal(cvSorted?.image?.dataUrl, `data:image/png;base64,${pngB64}`);

      // Host-routed saveImage writes exact PNG bytes and ignores cancel
      const savedImgPath = join(sessionDir, "saved_pixel.png");
      env.mockState.saveDialogUri = env.mockVscode.Uri.file(savedImgPath);
      await dispatch({
        type: "saveImage",
        fileName: "pixel.png",
        dataUrl: `data:image/png;base64,${pngB64}`,
      });
      assert.deepEqual(
        Array.from(readFileSync(savedImgPath)),
        Array.from(Buffer.from(pngB64, "base64"))
      );
      env.mockState.saveDialogUri = undefined;
      const beforeCancel = postedMessages.length;
      await dispatch({
        type: "saveImage",
        fileName: "pixel.png",
        dataUrl: `data:image/png;base64,${pngB64}`,
      });
      assert.equal(
        postedMessages.slice(beforeCancel).some((m) => m.type === "error"),
        false
      );
    } finally {
      session.dispose();
    }
  });

  it("runs DuckDB-driven charts (grouped bar, date line, scatter sampling, non-wrappable guard) and blocks native mode", async () => {
    const { RemoteDbProvider, ai } = env.exports;
    const { DripViewSession } = ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const session = new DripViewSession(mockContext, webview, tracksUri);

    try {
      await session.initialize();

      // Grouped bar with >6 groups folds extras into "Other"
      await dispatch({
        type: "runQuery",
        sql: `SELECT 'c' || (i % 3) AS cat, 'g' || (i % 8) AS grp, i::DOUBLE AS val FROM range(1, 201) t(i)`,
      });
      const grpQr = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      await dispatch({
        type: "getChartQuery",
        resultId: grpQr.resultId,
        requestKey: "rk-grp",
        request: {
          chartType: "hbar",
          xCol: "cat",
          yCol: "val",
          agg: "sum",
          groupCol: "grp",
          sort: "value_desc",
        },
      });
      const grpMsg = postedMessages.at(-1);
      assert.equal(grpMsg.type, "chartResult");
      assert.equal(grpMsg.error, undefined);
      assert.equal(grpMsg.result.payload.kind, "category");
      assert.equal(grpMsg.result.payload.horizontal, true);
      assert.equal(grpMsg.result.payload.series.length, 7);
      assert.equal(grpMsg.result.payload.series.at(-1).name, "Other");

      // Date line chart with auto granularity
      await dispatch({
        type: "runQuery",
        sql: `SELECT (DATE '2026-01-01' + CAST(i AS INTEGER)) AS dt, (i * 1.5) AS val FROM range(0, 10) t(i)`,
      });
      const dateQr = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      await dispatch({
        type: "getChartQuery",
        resultId: dateQr.resultId,
        requestKey: "rk-date",
        request: {
          chartType: "line",
          xCol: "dt",
          yCol: "val",
          agg: "sum",
          dateGranularity: "auto",
        },
      });
      const dateMsg = postedMessages.at(-1);
      assert.equal(dateMsg.type, "chartResult");
      assert.equal(dateMsg.error, undefined);
      assert.equal(dateMsg.result.payload.kind, "line");
      assert.equal(dateMsg.result.payload.xScale, "date");
      assert.equal(dateMsg.result.payload.dateGranularity, "day");
      assert.equal(dateMsg.result.payload.series[0].points.length, 10);

      // Scatter sampling >2000 rows
      await dispatch({
        type: "runQuery",
        sql: `SELECT i::DOUBLE AS x, (i * 2)::DOUBLE AS y FROM range(1, 2501) t(i)`,
      });
      const scQr = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      await dispatch({
        type: "getChartQuery",
        resultId: scQr.resultId,
        requestKey: "rk-sc",
        request: { chartType: "scatter", xCol: "x", yCol: "y", agg: "none" },
      });
      const scMsg = postedMessages.at(-1);
      assert.equal(scMsg.type, "chartResult");
      assert.equal(scMsg.error, undefined);
      assert.equal(scMsg.result.payload.kind, "scatter");
      assert.equal(scMsg.result.payload.totalPairs, 2500);
      assert.equal(scMsg.result.payload.sampled, true);
      assert.equal(scMsg.result.payload.series[0].points.length, 2000);
      assert.match(scMsg.result.note, /Sampled 2,000 of 2,500/);

      // Non-wrappable statement returns a clean chart error
      await dispatch({ type: "runQuery", sql: "SHOW TABLES" });
      const showQr = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      await dispatch({
        type: "getChartQuery",
        resultId: showQr.resultId,
        requestKey: "rk-show",
        request: { chartType: "bar", xCol: showQr.columns[0].name, agg: "count" },
      });
      const showMsg = postedMessages.at(-1);
      assert.equal(showMsg.type, "chartResult");
      assert.match(showMsg.error, /Charts require a table or SELECT query/);
    } finally {
      session.dispose();
    }

    // Native engine mode rejects getChartQuery cleanly
    const mockCtx2 = createMockContext(env.mockVscode);
    const wv2 = createMockWebview();
    const nativeProvider = new RemoteDbProvider(
      "dripdb://conn-1/mydb",
      { id: "conn-1", uri: "dripdb://conn-1/mydb", name: "mydb", detail: "MySQL", format: "mysql" },
      {
        version: 1,
        async getSchema() {
          return {
            tables: [{ name: "items", columns: [{ name: "id", type: "INT" }], rowCount: 1 }],
          };
        },
        async getTableData() {
          return { columns: [{ name: "id", type: "INT" }], rows: [[1]], totalRows: 1, timeMs: 1 };
        },
        async runReadOnlyQuery() {
          return { columns: [{ name: "id", type: "INT" }], rows: [[1]], timeMs: 1 };
        },
      }
    );
    const nativeSession = new DripViewSession(
      mockCtx2,
      wv2.webview,
      env.mockVscode.Uri.parse("dripdb://conn-1/mydb"),
      { provider: nativeProvider }
    );
    try {
      await nativeSession.initialize();
      await wv2.dispatch({ type: "ready" });
      await wv2.dispatch({ type: "selectTable", table: "items", page: 0, pageSize: 10 });
      const qr = wv2.postedMessages.filter((m) => m.type === "queryResult").at(-1);
      assert.ok(qr);
      await wv2.dispatch({
        type: "getChartQuery",
        resultId: qr.resultId,
        requestKey: "rk-native",
        request: { chartType: "bar", xCol: "id", agg: "count" },
      });
      const errMsg = wv2.postedMessages.at(-1);
      assert.equal(errMsg.type, "chartResult");
      assert.equal(errMsg.error, "Charts require the DuckDB engine.");
    } finally {
      nativeSession.dispose();
    }
  });

  it("raceWithTimeout resolves promptly and rejects stalled promises", async () => {
    const { raceWithTimeout } = env.exports;
    assert.equal(
      await raceWithTimeout(Promise.resolve(42), 500, "should not timeout"),
      42
    );
    await assert.rejects(
      () => raceWithTimeout(new Promise(() => {}), 80, "Remote row estimate lookup timed out"),
      /Remote row estimate lookup timed out/
    );
  });

  it("foreground navigation preempts and interrupts active background sparkline scans without posting errors", async () => {
    const { ai } = env.exports;
    const { DripViewSession } = ai;
    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();

    let interruptCalls = 0;
    let resolveSparkline;
    let rejectSparkline;
    const fakeProvider = {
      sourceLabel: "fake.parquet",
      sourceTooltip: "fake.parquet",
      engineKind: "duckdb",
      canAttachFiles: true,
      async connect() {},
      async reconnect() {},
      async getSchema() {
        return {
          tables: [
            {
              name: "events",
              rowCount: 100000,
              rowCountEstimated: true,
              columns: [{ name: "id", type: "BIGINT" }],
            },
            {
              name: "users",
              rowCount: 10,
              rowCountEstimated: false,
              columns: [{ name: "id", type: "BIGINT" }],
            },
          ],
        };
      },
      async getTableData(table) {
        return {
          columns: [{ name: "id", type: "BIGINT" }],
          rows: [[table === "events" ? 1 : 2]],
          totalRows: table === "events" ? 100000 : 10,
          totalRowsEstimated: table === "events",
          hasMore: table === "events",
          timeMs: 1,
        };
      },
      runQuery() {
        return new Promise((resolve, reject) => {
          resolveSparkline = resolve;
          rejectSparkline = reject;
        });
      },
      interrupt() {
        interruptCalls += 1;
        rejectSparkline?.(new Error("INTERRUPT Error: Interrupted!"));
      },
      async attachFile() {
        throw new Error("unused");
      },
      async attachDatabase() {
        throw new Error("unused");
      },
      async attachRemoteDatabase() {
        throw new Error("unused");
      },
      dispose() {},
    };

    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.file(join(sessionDir, "fake.parquet")),
      undefined,
      undefined
    );
    session.provider = fakeProvider;
    session.initState = {
      kind: "ready",
      gen: 0,
      schema: await fakeProvider.getSchema(),
    };
    session.webviewReady = true;
    session.initialStateSent = true;

    try {
      await dispatch({ type: "selectTable", table: "events", page: 0, pageSize: 100 });
      const qr = postedMessages.filter((m) => m.type === "queryResult").at(-1);
      assert.ok(qr);

      // Start a slow background sparkline scan without awaiting it
      const sparkPromise = dispatch({
        type: "getColumnSparklines",
        resultId: qr.resultId,
        mode: "auto",
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(rejectSparkline, "background sparkline query should be in flight");

      const beforeSwitch = postedMessages.length;
      await dispatch({ type: "selectTable", table: "users", page: 0, pageSize: 100 });
      await sparkPromise;

      assert.equal(interruptCalls, 1, "foreground selectTable must interrupt active sparkline scan");
      const afterSlice = postedMessages.slice(beforeSwitch);
      assert.equal(
        afterSlice.some((m) => m.type === "error"),
        false,
        "preempted sparkline scan must not emit an error"
      );
      assert.equal(
        afterSlice.some((m) => m.type === "columnSparklines"),
        false,
        "stale sparkline batches must not be posted after preemption"
      );
      resolveSparkline?.({ columns: [], rows: [], totalRows: 0, timeMs: 0 });
    } finally {
      session.dispose();
    }
  });
});
