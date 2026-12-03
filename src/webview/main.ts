import {
  type QueryResultMsg,
  type WebviewIncomingMessage,
} from "../shared/types";
import { getHostBridge } from "./bridge";
import { createCellPreviewController } from "./cellPreview";
import { createChartsController } from "./charts";
import { createDiffController } from "./diff";
import { createUiChrome, getElements } from "./dom";
import { createEditor, type EditorController } from "./editor";
import { createGridController, type GridController } from "./grid";
import { createSelectionController } from "./selection";
import { createSidebarController, type SidebarController } from "./sidebar";
import {
  applyQueryResultToState,
  canExportSource,
  clearHighlightTarget,
  createInitialState,
  getActiveTable,
  getContextTable,
  getResultId,
  quoteTableSql,
} from "./state";

const bridge = getHostBridge();
const els = getElements();
const state = createInitialState();
const ui = createUiChrome(state, els);

const isMac = navigator.userAgent.includes("Mac");
const modKey = isMac ? "Cmd" : "Ctrl";

const editor: EditorController = createEditor(els.queryEditorEl, {
  onRun: runQuery,
  onExplain: runExplain,
  onUserEdit: (isEmpty) => {
    state.editorDirty = !isEmpty;
  },
  placeholder: `Write SQL and press ${modKey}+Enter to run...`,
});

let grid!: GridController;
let sidebar!: SidebarController;

const cellPreview = createCellPreviewController({ state, els, bridge });

const selection = createSelectionController({
  state,
  els,
  bridge,
  ui,
  onOpenCellPreview: (ri, ci) => cellPreview.openCellPreview(ri, ci),
  onShowCellContextMenu: (e, ri, ci) => grid.showCellContextMenu(e, ri, ci),
});

grid = createGridController({
  state,
  els,
  bridge,
  editor,
  ui,
  selection,
  cellPreview,
  onSelectTable: selectTable,
  onRunQuery: runQuery,
});

sidebar = createSidebarController({
  state,
  els,
  bridge,
  ui,
  onSelectTable: selectTable,
  onSelectColumn: selectColumn,
  onShowColumnContextMenu: (pos, colName, colIdx) =>
    grid.showColumnContextMenu(pos, colName, colIdx),
});

const charts = createChartsController({ state, els, bridge });

const diff = createDiffController({
  state,
  els,
  bridge,
  ui,
  onRenderPagination: () => grid.renderPagination(),
});

// ─── Core orchestration ───

let pendingColumnFocus: { table: string; column: string } | null = null;

function runQuery(): void {
  const selected = editor.getSelectedText().trim();
  const sql = selected || editor.getValue().trim();
  const nonCommentSql = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .trim();
  if (!nonCommentSql) return;
  pendingColumnFocus = null;
  state.editorDirty = true;
  state.pendingTable = null;
  state.isLoadingResult = true;
  clearHighlightTarget(state);
  ui.showLoading();
  ui.clearError();
  document.querySelectorAll(".tree-table").forEach((el) => {
    el.classList.remove("active", "context-active");
    const nameEl = el.querySelector(".tree-table-name");
    if (nameEl instanceof HTMLElement && el instanceof HTMLElement) {
      el.title = nameEl.title || el.getAttribute("data-table") || "";
    }
  });
  bridge.postMessage({ type: "runQuery", sql });
}

function runExplain(): void {
  const selected = editor.getSelectedText().trim();
  const sql = selected || editor.getValue().trim();
  if (!sql) return;
  pendingColumnFocus = null;
  state.pendingTable = null;
  state.isLoadingResult = true;
  clearHighlightTarget(state);
  ui.showLoading();
  ui.clearError();
  document.querySelectorAll(".tree-table").forEach((el) => {
    el.classList.remove("active", "context-active");
  });
  bridge.postMessage({ type: "runQuery", sql: "EXPLAIN " + sql });
}

function selectTable(name: string, focusCol?: string): void {
  pendingColumnFocus = focusCol ? { table: name, column: focusCol } : null;
  state.page = 0;
  state.pendingTable = name;
  state.isLoadingResult = true;
  clearHighlightTarget(state);
  const quoted = quoteTableSql(name, state.schemaTables);
  if (!state.editorDirty) {
    editor.setValue(`SELECT * FROM ${quoted} LIMIT ${state.pageSize}`);
  }
  ui.showLoading();
  ui.clearError();
  sidebar.syncSidebarActiveState();
  bridge.postMessage({
    type: "selectTable",
    table: name,
    page: 0,
    pageSize: state.pageSize,
  });
}

function selectColumn(tableName: string, colName: string): void {
  const activeTable = getActiveTable(state.source);
  const contextTable = getContextTable(state.source);
  const hasCol = state.columns.some((c) => c.name === colName);
  if (
    !state.isLoadingResult &&
    hasCol &&
    (activeTable === tableName ||
      (activeTable === null && contextTable === tableName))
  ) {
    pendingColumnFocus = null;
    if (state.activeView !== "table") {
      switchView("table");
    }
    grid.focusColumn(colName);
    return;
  }
  selectTable(tableName, colName);
}

function renderResult(result: QueryResultMsg): void {
  const focusTarget = pendingColumnFocus;
  pendingColumnFocus = null;
  state.pendingTable = null;
  state.isLoadingResult = false;
  applyQueryResultToState(state, result);
  if (
    focusTarget &&
    result.table === focusTarget.table &&
    !result.highlightColumn &&
    (result.highlightRow === undefined || result.highlightRow === null) &&
    state.columns.some((c) => c.name === focusTarget.column)
  ) {
    state.highlight = {
      row: null,
      column: focusTarget.column,
      fieldPath: null,
      search: null,
    };
  }
  sidebar.syncSidebarActiveState();

  if (result.executedSql) {
    editor.setValue(result.executedSql);
    state.editorDirty = !result.table;
  }

  grid.renderStatusBar();

  els.emptyState.style.display = "none";
  ui.clearError();
  els.csvBtn.disabled = state.rows.length === 0;
  els.jsonBtn.disabled = state.rows.length === 0;
  els.profileBtn.disabled = !getContextTable(state.source);
  const canExport = canExportSource(state.source);
  els.exportCsvBtn.disabled = !canExport;
  els.exportParquetBtn.disabled = !canExport;
  els.exportJsonBtn.disabled = !canExport;

  ui.setViewControlsVisible(state.columns.length > 0);

  if (state.activeView === "chart") {
    els.gridWrapper.style.display = "none";
    els.chartPanel.style.display = "flex";
    els.diffPanel.style.display = "none";
    charts.populateChartControls();
    charts.ensureChartData();
  } else if (state.activeView === "diff") {
    state.activeView = "table";
    els.tableViewBtn.classList.add("active");
    els.chartViewBtn.classList.remove("active");
    els.gridWrapper.style.display = "flex";
    els.chartPanel.style.display = "none";
    els.diffPanel.style.display = "none";
    grid.renderGrid();
  } else {
    els.gridWrapper.style.display = "flex";
    els.chartPanel.style.display = "none";
    els.diffPanel.style.display = "none";
    grid.renderGrid();
  }

  grid.renderPagination();
}

function switchView(view: "table" | "chart" | "diff"): void {
  state.activeView = view;
  els.tableViewBtn.classList.toggle("active", view === "table");
  els.chartViewBtn.classList.toggle("active", view === "chart");

  els.gridWrapper.style.display = view === "table" ? "flex" : "none";
  els.chartPanel.style.display = view === "chart" ? "flex" : "none";
  els.diffPanel.style.display = view === "diff" ? "flex" : "none";

  if (view === "chart") {
    charts.populateChartControls();
    charts.ensureChartData();
  }
  grid.renderPagination();
}

function copyAsCsv(): void {
  if (!state.columns.length || !state.rows.length) return;
  bridge.postMessage({
    type: "copyPage",
    resultId: getResultId(state.source) ?? undefined,
    format: "csv",
  });
}

function copyAsJson(): void {
  if (!state.columns.length || !state.rows.length) return;
  bridge.postMessage({
    type: "copyPage",
    resultId: getResultId(state.source) ?? undefined,
    format: "json",
  });
}

function renderHistory(history: string[]): void {
  els.historyDropdown.innerHTML = "";
  if (history.length === 0) {
    els.historyDropdown.innerHTML =
      '<div class="history-empty">No queries yet</div>';
  } else {
    history.forEach((sql) => {
      const item = document.createElement("div");
      item.className = "history-item";
      item.textContent =
        sql.length > 100 ? sql.substring(0, 100) + "..." : sql;
      item.title = sql;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        editor.setValue(sql);
        state.editorDirty = true;
        editor.focus();
        els.historyDropdown.style.display = "none";
      });
      els.historyDropdown.appendChild(item);
    });
  }
  els.historyDropdown.style.display = "block";
}

function triggerExport(format: "csv" | "parquet" | "json"): void {
  if (!canExportSource(state.source)) return;
  ui.showLoading(false);
  bridge.postMessage({
    type: "exportToFile",
    format,
    resultId: getResultId(state.source) ?? undefined,
  });
}

// ─── Message handler ───

bridge.onMessage((msg: WebviewIncomingMessage) => {
  switch (msg.type) {
    case "capabilities":
      state.hasDripGrep = msg.hasDripGrep;
      els.askAiBtn.style.display = msg.hasAiChat ? "" : "none";
      break;
    case "settingsUpdated":
      grid.applySettings(msg.settings);
      break;
    case "schemaLoaded":
      state.schemaTables = msg.schema.tables;
      sidebar.renderSchemaTree();
      editor.updateSchema(state.schemaTables);
      if (!state.isLoadingResult) {
        ui.hideLoading();
      }
      break;
    case "queryResult":
      renderResult(msg);
      ui.hideLoading();
      break;
    case "tableCountUpdated":
      grid.handleTableCountUpdated(msg);
      break;
    case "chartData":
      charts.handleChartData(msg);
      break;
    case "snapshotSaved":
      diff.handleSnapshotSaved(msg);
      break;
    case "diffResult":
      ui.hideLoading();
      diff.renderDiffResult(msg);
      break;
    case "cellValue":
      cellPreview.handleCellValueResponse(msg);
      break;
    case "historyLoaded":
      renderHistory(msg.history);
      break;
    case "exportComplete":
      ui.showStatusNotice(`Exported to ${msg.path}`);
      ui.hideLoading();
      break;
    case "exportCancelled":
      ui.hideLoading();
      break;
    case "queryCancelled":
      pendingColumnFocus = null;
      state.pendingTable = null;
      state.isLoadingResult = false;
      sidebar.syncSidebarActiveState();
      ui.hideLoading();
      ui.showStatusNotice("Query cancelled");
      break;
    case "copied":
      ui.showStatusNotice(msg.message);
      break;
    case "error":
      pendingColumnFocus = null;
      state.pendingTable = null;
      state.isLoadingResult = false;
      sidebar.syncSidebarActiveState();
      ui.showError(msg.message);
      ui.hideLoading();
      break;
  }
});

// ─── Toolbar & global event listeners ───

els.runBtn.addEventListener("click", runQuery);
els.askAiBtn.addEventListener("click", () => {
  bridge.postMessage({ type: "openAiChat" });
});
els.csvBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  copyAsCsv();
});
els.jsonBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  copyAsJson();
});
els.refreshBtn.addEventListener("click", () => {
  pendingColumnFocus = null;
  state.pendingTable = null;
  state.isLoadingResult = true;
  ui.showLoading();
  bridge.postMessage({ type: "refresh" });
});
els.moreBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.historyDropdown.style.display = "none";
  els.actionsDropdown.style.display =
    els.actionsDropdown.style.display === "block" ? "none" : "block";
});
els.historyBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  bridge.postMessage({ type: "getHistory" });
});
els.profileBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  const targetTable = getContextTable(state.source);
  if (!targetTable) return;
  state.pendingTable = null;
  state.isLoadingResult = true;
  clearHighlightTarget(state);
  ui.showLoading();
  ui.clearError();
  bridge.postMessage({ type: "summarize", table: targetTable });
});
els.exportCsvBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  triggerExport("csv");
});
els.exportParquetBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  triggerExport("parquet");
});
els.exportJsonBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  els.actionsDropdown.style.display = "none";
  triggerExport("json");
});
els.cancelQueryBtn.addEventListener("click", () => {
  els.cancelQueryBtn.disabled = true;
  els.cancelQueryBtn.textContent = "Cancelling…";
  bridge.postMessage({ type: "cancelQuery" });
});

els.tableViewBtn.addEventListener("click", () => switchView("table"));
els.chartViewBtn.addEventListener("click", () => switchView("chart"));

els.queryResizer.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startHeight = els.queryEditorWrapper.offsetHeight;
  els.queryEditorWrapper.classList.add("resized");
  els.queryResizer.classList.add("active");

  function onMove(ev: MouseEvent): void {
    const maxH = Math.max(180, Math.floor(window.innerHeight * 0.65));
    const newHeight = Math.max(
      36,
      Math.min(maxH, startHeight + (ev.clientY - startY))
    );
    els.queryEditorWrapper.style.height = `${newHeight}px`;
  }
  function onUp(): void {
    els.queryResizer.classList.remove("active");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  }
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
});

els.queryResizer.addEventListener("dblclick", () => {
  els.queryEditorWrapper.classList.remove("resized");
  els.queryEditorWrapper.style.height = "";
});

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "l") {
    e.preventDefault();
    editor.focus();
  }
  if (e.key === "Escape") {
    const hadOverlay =
      els.cellPreview.style.display !== "none" ||
      els.historyDropdown.style.display !== "none" ||
      els.actionsDropdown.style.display !== "none" ||
      document.querySelector(".context-menu") !== null;
    cellPreview.closeCellPreview();
    ui.closeTransientPopovers();
    if (
      !hadOverlay &&
      state.selection.anchor &&
      document.activeElement === els.gridContainer
    ) {
      selection.clearCellSelection();
    } else if (!hadOverlay && state.highlight) {
      grid.clearHighlight();
    }
  }
});

document.addEventListener("click", () => {
  els.historyDropdown.style.display = "none";
  els.actionsDropdown.style.display = "none";
});

bridge.postMessage({ type: "ready" });
