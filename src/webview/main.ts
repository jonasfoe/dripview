import {
  removeColumnFilter,
  removeColumnFiltersForColumn,
  upsertColumnFilter,
  type ColumnFilter,
  type ColumnFilterOp,
  type DatasetStateMsg,
  type QueryResultMsg,
  type StatusResultMsg,
  type WebviewIncomingMessage,
} from "../shared/types";
import { getHostBridge } from "./bridge";
import { createCellPreviewController } from "./cellPreview";
import { createChartsController } from "./charts";
import { createDiagramController } from "./diagram";
import { createDiffController } from "./diff";
import { createUiChrome, getElements } from "./dom";
import { createEditor, type EditorController } from "./editor";
import { createFiltersController, type FiltersController } from "./filters";
import { createGridController, type GridController } from "./grid";
import {
  createInspectorController,
  type InspectorController,
} from "./inspector";
import { createSelectionController } from "./selection";
import { createSidebarController, type SidebarController } from "./sidebar";
import { createSparklinesController } from "./sparklines";
import {
  applyQueryResultToState,
  buildMirroredTableSql,
  canExportSource,
  clearHighlightTarget,
  createInitialState,
  createViewHistory,
  getActiveFilters,
  getActiveTable,
  getContextTable,
  getResultId,
  isDefaultTableView,
  popViewRedo,
  popViewUndo,
  pushViewHistory,
  type ViewSnapshot,
} from "./state";

const bridge = getHostBridge();
const els = getElements();
const state = createInitialState();
const viewHistory = createViewHistory(50);
const ui = createUiChrome(state, els);

const isMac = navigator.userAgent.includes("Mac");
const modKey = isMac ? "Cmd" : "Ctrl";

let nextFilterId = 1;
let isRestoringHistory = false;
let focusEditorAfterResult = false;
let pendingHistoryTransition: ViewSnapshot | null = null;
let pendingHistoryOp: {
  direction: "undo" | "redo";
  current: ViewSnapshot;
  notice: string;
} | null = null;
let pendingResetEditorDirty = false;
let pendingRestoreEditor: { sql: string; editorDirty: boolean } | null = null;
let companionActive = false;
let companionSqlExpanded = false;
let companionReadOnly = true;
let companionMultiStatement = false;
let companionCanToggleWrite = false;

function openCompanionOptionsMenu(anchorEl: HTMLElement): void {
  ui.closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  const es = state.engineState;
  const dialectLabel = es.remoteDialect === "postgres" ? "PostgreSQL" : "MySQL";

  if (es.isRemote && es.canSwitchEngine) {
    ui.addContextMenuItem(
      menu,
      es.engineKind === "native"
        ? "Switch to DuckDB ATTACH"
        : `Switch to Native ${dialectLabel}`,
      () => {
        bridge.postMessage({ type: "companionAction", action: "toggleEngine" });
      }
    );
  }
  if (companionCanToggleWrite || es.isRemote) {
    ui.addContextMenuItem(
      menu,
      companionReadOnly
        ? "Access: Read-Only → Switch to Read/Write"
        : "Access: Read/Write → Switch to Read-Only",
      () => {
        bridge.postMessage({ type: "companionAction", action: "toggleAccess" });
      }
    );
  }
  ui.addContextMenuItem(
    menu,
    companionMultiStatement
      ? "Statements: Multi-statement → Switch to Single"
      : "Statements: Single → Switch to Multi-statement",
    () => {
      bridge.postMessage({ type: "companionAction", action: "toggleMulti" });
    }
  );
  ui.addContextMenuSeparator(menu);
  ui.addContextMenuItem(menu, "Change SQL Target…", () => {
    bridge.postMessage({ type: "companionAction", action: "selectTarget" });
  });

  const rect = anchorEl.getBoundingClientRect();
  ui.mountContextMenu(menu, { x: rect.left, y: rect.bottom + 4 }, true);
}

function syncCompanionChrome(): void {
  if (!els.companionBar) return;
  els.companionBar.style.display = companionActive ? "flex" : "none";
  const hideEditor = companionActive && !companionSqlExpanded;
  if (els.queryBar) {
    els.queryBar.style.display = hideEditor ? "none" : "";
  }
  els.queryResizer.style.display = hideEditor ? "none" : "";
  if (els.companionExpandBtn) {
    els.companionExpandBtn.textContent = companionSqlExpanded
      ? "Hide SQL"
      : "Expand SQL";
  }
  if (els.companionSidebarExpandBtn) {
    els.companionSidebarExpandBtn.style.display =
      hideEditor && state.sidebarCollapsed ? "flex" : "none";
  }
}

const editor: EditorController = createEditor(els.queryEditorEl, {
  onRun: () => runQuery(),
  onExplain: runExplain,
  onUserEdit: (isEmpty) => {
    state.editorDirty = !isEmpty;
    updateResetButtonVisibility();
  },
  placeholder: `Write SQL and press ${modKey}+Enter to run...`,
});

let grid!: GridController;
let sidebar!: SidebarController;
let filtersCtrl!: FiltersController;
let inspector!: InspectorController;

function updateResetButtonVisibility(): void {
  const hasAnyTable = Boolean(
    getContextTable(state.source) ?? state.schemaTables[0]?.name
  );
  const showReset =
    hasAnyTable &&
    state.source.kind !== "empty" &&
    !isDefaultTableView(state, editor.getValue());
  els.editorResetBtn.style.display = showReset ? "flex" : "none";
  els.queryEditorWrapper.classList.toggle("has-reset-btn", showReset);
}

function captureCurrentSnapshot(label: string): ViewSnapshot | null {
  if (state.source.kind === "empty") return null;
  if (state.source.kind === "table") {
    return {
      label,
      kind: "table",
      table: state.source.table,
      filters: state.source.filters.map((f) => ({ ...f })),
      sortColumn: state.source.sortColumn,
      sortDir: state.source.sortDir,
      sql: editor.getValue(),
      editorDirty: state.editorDirty,
      baseSql: null,
    };
  }
  return {
    label,
    kind: "query",
    table: state.source.contextTable,
    filters: state.source.filters.map((f) => ({ ...f })),
    sortColumn: state.source.sortColumn,
    sortDir: state.source.sortDir,
    sql: editor.getValue(),
    editorDirty: state.editorDirty,
    baseSql: state.source.activeSql,
  };
}

function recordViewTransition(label: string): void {
  if (isRestoringHistory) return;
  const snap = captureCurrentSnapshot(label);
  if (snap) {
    pendingHistoryTransition = snap;
  }
}

function isRestorableSnapshot(snap: ViewSnapshot): boolean {
  return (
    (snap.kind === "table" && Boolean(snap.table)) ||
    (snap.kind === "query" && Boolean(snap.baseSql))
  );
}

function restoreViewSnapshot(snap: ViewSnapshot): boolean {
  if (!isRestorableSnapshot(snap)) {
    return false;
  }
  pendingColumnFocus = null;
  pendingInspectorColumn = null;
  pendingResetEditorDirty = false;
  pendingRestoreEditor = { sql: snap.sql, editorDirty: snap.editorDirty };
  isRestoringHistory = true;
  try {
    clearHighlightTarget(state);
    ui.showLoading();
    ui.clearError();
    if (snap.kind === "table" && snap.table) {
      state.pendingTable = snap.table;
      state.isLoadingResult = true;
      sidebar.syncExpandedForActiveTable(snap.table);
      sidebar.syncSidebarActiveState();
      bridge.postMessage({
        type: "selectTable",
        table: snap.table,
        page: 0,
        pageSize: state.pageSize,
        sortColumn: snap.sortColumn,
        sortDir: snap.sortDir,
        filters: snap.filters,
      });
    } else if (snap.kind === "query" && snap.baseSql) {
      state.pendingTable = null;
      state.isLoadingResult = true;
      bridge.postMessage({
        type: "runQuery",
        sql: snap.baseSql,
        filters: snap.filters,
        sortColumn: snap.sortColumn,
        sortDir: snap.sortDir,
        contextTable: snap.table ?? undefined,
        skipHistory: true,
      });
    }
    return true;
  } finally {
    isRestoringHistory = false;
  }
}

function undoView(): boolean {
  if (pendingHistoryOp !== null) return false;
  while (viewHistory.undoStack.length > 0) {
    const candidate = viewHistory.undoStack[viewHistory.undoStack.length - 1];
    if (isRestorableSnapshot(candidate)) break;
    viewHistory.undoStack.pop();
  }
  const top = viewHistory.undoStack[viewHistory.undoStack.length - 1];
  const cur = captureCurrentSnapshot("Undo");
  if (!top || !cur) return false;
  pendingHistoryTransition = null;
  pendingHistoryOp = {
    direction: "undo",
    current: cur,
    notice: `Undid ${top.label}`,
  };
  if (!restoreViewSnapshot(top)) {
    pendingHistoryOp = null;
    return false;
  }
  return true;
}

function redoView(): boolean {
  if (pendingHistoryOp !== null) return false;
  while (viewHistory.redoStack.length > 0) {
    const candidate = viewHistory.redoStack[viewHistory.redoStack.length - 1];
    if (isRestorableSnapshot(candidate)) break;
    viewHistory.redoStack.pop();
  }
  const top = viewHistory.redoStack[viewHistory.redoStack.length - 1];
  const cur = captureCurrentSnapshot("Redo");
  if (!top || !cur) return false;
  pendingHistoryTransition = null;
  pendingHistoryOp = {
    direction: "redo",
    current: cur,
    notice: `Redid ${top.label}`,
  };
  if (!restoreViewSnapshot(top)) {
    pendingHistoryOp = null;
    return false;
  }
  return true;
}

function appendUndoRedoMenu(menu: HTMLElement): void {
  const undoSnap = viewHistory.undoStack[viewHistory.undoStack.length - 1];
  const redoSnap = viewHistory.redoStack[viewHistory.redoStack.length - 1];
  ui.addContextMenuSeparator(menu);
  ui.addContextMenuItem(
    menu,
    undoSnap ? `Undo: ${undoSnap.label}` : "Undo",
    () => {
      undoView();
    },
    undoSnap ? `Undo ${undoSnap.label}` : "Nothing to undo",
    { disabled: !undoSnap, shortcut: `${modKey}+Z` }
  );
  ui.addContextMenuItem(
    menu,
    redoSnap ? `Redo: ${redoSnap.label}` : "Redo",
    () => {
      redoView();
    },
    redoSnap ? `Redo ${redoSnap.label}` : "Nothing to redo",
    { disabled: !redoSnap, shortcut: `${modKey}+Shift+Z` }
  );
}

function applyFilters(nextFilters: ColumnFilter[], label: string): void {
  if (state.source.kind === "empty") return;
  recordViewTransition(label);
  clearHighlightTarget(state);
  ui.showLoading();
  ui.clearError();

  if (state.source.kind === "table") {
    state.isLoadingResult = true;
    bridge.postMessage({
      type: "selectTable",
      table: state.source.table,
      page: 0,
      pageSize: state.pageSize,
      sortColumn: state.source.sortColumn,
      sortDir: state.source.sortDir,
      filters: nextFilters,
    });
  } else if (state.source.resultId !== null) {
    state.isLoadingResult = true;
    bridge.postMessage({
      type: "filterQueryResult",
      resultId: state.source.resultId,
      filters: nextFilters,
    });
  }
}

function handleApplyFilterInput(input: {
  id?: string;
  column: string;
  op: ColumnFilterOp;
  value?: string;
  columnType?: string;
}): void {
  const current = getActiveFilters(state.source);
  const nextFilter: ColumnFilter = {
    id: input.id ?? `f_${nextFilterId++}`,
    column: input.column,
    op: input.op,
    value: input.value,
    columnType: input.columnType,
  };
  const nextFilters = upsertColumnFilter(current, nextFilter);
  const label = input.id
    ? `edit filter ${input.column}`
    : `filter ${input.column}`;
  applyFilters(nextFilters, label);
}

function handleApplyFilterBatch(
  inputs: {
    id?: string;
    column: string;
    op: ColumnFilterOp;
    value?: string;
    columnType?: string;
  }[],
  label: string
): void {
  let nextFilters = getActiveFilters(state.source);
  for (const input of inputs) {
    nextFilters = upsertColumnFilter(nextFilters, {
      id: input.id ?? `f_${nextFilterId++}`,
      column: input.column,
      op: input.op,
      value: input.value,
      columnType: input.columnType,
    });
  }
  applyFilters(nextFilters, label);
}

function handleRemoveFilter(id: string): void {
  const current = getActiveFilters(state.source);
  const target = current.find((f) => f.id === id);
  const nextFilters = removeColumnFilter(current, id);
  applyFilters(
    nextFilters,
    target ? `remove filter ${target.column}` : "remove filter"
  );
}

function handleClearColumnFilters(column: string): void {
  const current = getActiveFilters(state.source);
  const nextFilters = removeColumnFiltersForColumn(current, column);
  applyFilters(nextFilters, `clear filter ${column}`);
}

function handleClearAllFilters(): void {
  if (getActiveFilters(state.source).length === 0) return;
  applyFilters([], "clear filters");
}

function editFiltersInSql(): void {
  if (state.source.kind === "empty") return;
  const filters = getActiveFilters(state.source);
  if (filters.length === 0) return;
  recordViewTransition("edit filters in SQL");

  if (state.source.kind === "table") {
    const sql = buildMirroredTableSql(
      state.source.table,
      state.schemaTables,
      filters,
      state.source.sortColumn,
      state.source.sortDir,
      state.engineState.sqlDialect
    );
    editor.setValue(sql);
    state.editorDirty = true;
    updateResetButtonVisibility();
    focusEditorAfterResult = true;
    runQuery({ skipHistoryRecord: true });
  } else if (state.source.resultId !== null) {
    clearHighlightTarget(state);
    ui.showLoading();
    ui.clearError();
    focusEditorAfterResult = true;
    bridge.postMessage({
      type: "filterQueryResult",
      resultId: state.source.resultId,
      filters,
      applyToSql: true,
    });
  }
}

function resetToDefaultTable(): void {
  const targetTable =
    getContextTable(state.source) ?? state.schemaTables[0]?.name;
  if (!targetTable) return;
  if (isDefaultTableView(state, editor.getValue())) return;
  recordViewTransition("reset query");
  pendingResetEditorDirty = true;
  selectTable(targetTable, undefined, { skipHistory: true });
}

const cellPreview = createCellPreviewController({
  state,
  els,
  bridge,
  onFilterCellValue: (column, op, value, columnType) => {
    handleApplyFilterInput({ column, op, value, columnType });
  },
});

const selection = createSelectionController({
  state,
  els,
  bridge,
  ui,
  onOpenCellPreview: (ri, ci) => cellPreview.openCellPreview(ri, ci),
  onShowCellContextMenu: (e, ri, ci) => grid.showCellContextMenu(e, ri, ci),
  onShowRowContextMenu: (e, ri) => grid.showRowContextMenu(e, ri),
});

filtersCtrl = createFiltersController({
  state,
  els,
  ui,
  onApplyFilter: handleApplyFilterInput,
  onRemoveFilter: handleRemoveFilter,
  onClearFilters: handleClearAllFilters,
  onEditFiltersInSql: editFiltersInSql,
  onAppendUndoRedoMenu: appendUndoRedoMenu,
});

inspector = createInspectorController({
  state,
  els,
  bridge,
  onApplyFilter: handleApplyFilterInput,
  onApplyFilterBatch: handleApplyFilterBatch,
  onOpenFilterPopover: (opts) => filtersCtrl.openFilterPopover(opts),
  onSortColumn: (colName, dir) => grid.applyColumnSort(colName, dir),
  onToggleVisual: (colName, mode) => grid.toggleColumnVisual(colName, mode),
  onValueCounts: (colName) => grid.runValueCountsForColumn(colName),
  onInspectorChanged: () => grid.syncInspectedColumnHeader(),
});

const sparklines = createSparklinesController({
  state,
  els,
  bridge,
  ui,
  onInspectColumn: (colName, colIdx) => inspector.openColumn(colName, colIdx),
  onRerenderGrid: () => grid.rerenderPreservingScroll(),
});

grid = createGridController({
  state,
  els,
  bridge,
  editor,
  ui,
  selection,
  cellPreview,
  sparklines,
  modKey,
  onSelectTable: (table) => selectTable(table),
  onRunQuery: () => runQuery(),
  onApplyFilter: handleApplyFilterInput,
  onClearColumnFilters: handleClearColumnFilters,
  onOpenFilterPopover: (opts) => filtersCtrl.openFilterPopover(opts),
  onBeforeSort: (colName, nextDir) => {
    recordViewTransition(nextDir ? `sort ${colName}` : "clear sort");
  },
  onInspectColumn: (colName, tableName, colIdx) =>
    inspectColumn(colName, tableName, colIdx),
  onAppendUndoRedoMenu: appendUndoRedoMenu,
});

sidebar = createSidebarController({
  state,
  els,
  bridge,
  ui,
  onSelectTable: (tableName) => {
    if (state.activeView === "diagram") {
      diagram.focusTable(tableName);
      return;
    }
    selectTable(tableName);
  },
  onSelectColumn: (tableName, colName) => {
    if (state.activeView === "diagram") {
      diagram.focusColumn(tableName, colName);
      return;
    }
    selectColumn(tableName, colName);
  },
  onOpenTableDiff: (tableName) => {
    if (
      state.diff.hasDiff &&
      state.diff.pageState?.activeTable === tableName
    ) {
      switchView("diff");
      return;
    }
    ui.showLoading();
    bridge.postMessage({
      type: "updateDiffOptions",
      table: tableName,
      onlyChanges: state.diff.pageState?.onlyChanges ?? true,
    });
  },
  onShowColumnContextMenu: (pos, colName, colIdx, tableName) =>
    grid.showColumnContextMenu(pos, colName, colIdx, tableName),
  onCollapsedChanged: () => syncCompanionChrome(),
});

const charts = createChartsController({
  state,
  els,
  bridge,
  onOpenChartSql: (sql) => {
    switchView("table");
    editor.setValue(sql);
    state.editorDirty = true;
    updateResetButtonVisibility();
    editor.focus();
    runQuery();
  },
});

const diagram = createDiagramController({
  state,
  els,
  bridge,
  ui,
  onOpenTable: (tableName) => {
    switchView("table");
    selectTable(tableName);
  },
  onOpenJoinSql: (sql) => {
    switchView("table");
    editor.setValue(sql);
    state.editorDirty = true;
    updateResetButtonVisibility();
    editor.focus();
    runQuery();
  },
  onSelectionChanged: () => sidebar.syncSidebarActiveState(),
});

const diff = createDiffController({
  state,
  els,
  bridge,
  ui,
  onRenderPagination: () => grid.renderPagination(),
  onDiffTablesUpdated: () => sidebar.renderSchemaTree(),
  onViewChanged: (view) => {
    inspector.syncVisibilityForActiveView(view);
    syncTableActionButtons();
  },
  onCompareClick: () => handleUnifiedCompareClick(),
});

function isResultStoreBackedQuery(): boolean {
  return (
    state.source.kind === "query" && Boolean(state.source.backedByResultStore)
  );
}

function syncCompareButtonVisibility(): void {
  const hasMultipleTabs = state.resultTabs.tabs.length >= 2;
  const visible = state.diff.hasSnapshot || hasMultipleTabs;
  els.compareBtn.style.display = visible ? "" : "none";
  if (hasMultipleTabs && !state.diff.hasSnapshot) {
    els.compareBtn.title = "Compare result tabs using DuckDB diff";
  }
}

function handleUnifiedCompareClick(): boolean {
  const tabs = state.resultTabs.tabs;
  if (tabs.length < 2) {
    return false;
  }
  const activeTab = tabs.find((t) => t.active) ?? tabs[tabs.length - 1];
  const others = tabs.filter((t) => t.id !== activeTab.id);
  if (others.length === 1 && !state.diff.hasSnapshot) {
    ui.showLoading();
    bridge.postMessage({
      type: "compareResultTabs",
      leftTabId: others[0].id,
      rightTabId: activeTab.id,
    });
    return true;
  }
  ui.closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  if (state.diff.hasSnapshot) {
    ui.addContextMenuItem(menu, "Compare with saved Snapshot", () => {
      diff.showDiffView();
    });
    ui.addContextMenuSeparator(menu);
  }
  for (const tab of others) {
    const label = `${tab.pinned ? "📌 " : ""}${tab.label} (${tab.rowCount.toLocaleString()} rows)`;
    ui.addContextMenuItem(menu, `Compare with ${label}`, () => {
      ui.showLoading();
      bridge.postMessage({
        type: "compareResultTabs",
        leftTabId: tab.id,
        rightTabId: activeTab.id,
      });
    });
  }
  const rect = els.compareBtn.getBoundingClientRect();
  ui.mountContextMenu(menu, { x: rect.left, y: rect.bottom + 4 }, true);
  return true;
}

function renderResultTabs(): void {
  const rt = state.resultTabs;
  if (els.pinResultBtn) {
    els.pinResultBtn.style.display = rt.canPinActive ? "" : "none";
    els.pinResultBtn.classList.toggle("active", rt.activePinned);
    els.pinResultBtn.setAttribute("aria-pressed", rt.activePinned ? "true" : "false");
    els.pinResultBtn.textContent = rt.activePinned ? "Pinned" : "Pin";
    els.pinResultBtn.title = rt.activePinned
      ? "Unpin this query result"
      : "Pin this query result to keep it across runs and compare tabs";
  }
  syncCompareButtonVisibility();
  const bar = els.resultTabsBar;
  if (!bar) return;
  if (!rt.showBar || rt.tabs.length === 0) {
    bar.style.display = "none";
    bar.replaceChildren();
    return;
  }
  bar.replaceChildren();
  for (const tab of rt.tabs) {
    const tabEl = document.createElement("div");
    tabEl.className =
      "result-tab" +
      (tab.active ? " active" : "") +
      (tab.pinned ? " is-pinned" : "");
    tabEl.dataset.tabId = String(tab.id);
    tabEl.setAttribute("role", "tab");
    tabEl.setAttribute("aria-selected", tab.active ? "true" : "false");
    tabEl.addEventListener("mousedown", (e) => {
      if (e.button === 1) {
        e.preventDefault();
      }
    });
    tabEl.addEventListener("auxclick", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        bridge.postMessage({ type: "closeResultTab", tabId: tab.id });
      }
    });

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "result-tab-main";
    mainBtn.title = `${tab.label} (${tab.rowCount.toLocaleString()} rows${tab.truncated ? ", capped" : ""})`;
    if (tab.pinned) {
      const pinSpan = document.createElement("span");
      pinSpan.className = "result-tab-pin-icon";
      pinSpan.textContent = "📌";
      mainBtn.appendChild(pinSpan);
    }
    const labelSpan = document.createElement("span");
    labelSpan.className = "result-tab-label";
    labelSpan.textContent =
      tab.kind === "status" ? `✓ ${tab.label}` : tab.label;
    mainBtn.appendChild(labelSpan);
    const badge = document.createElement("span");
    badge.className = "result-tab-badge";
    badge.textContent =
      tab.kind === "status"
        ? `${tab.statusSummary?.timeMs ?? 0}ms`
        : `${tab.rowCount.toLocaleString()}${tab.truncated ? "+" : ""}`;
    mainBtn.appendChild(badge);
    mainBtn.addEventListener("click", () => {
      if (!tab.active) {
        ui.showLoading();
        bridge.postMessage({ type: "selectResultTab", tabId: tab.id });
      }
    });
    tabEl.appendChild(mainBtn);

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "result-tab-action" + (tab.pinned ? " is-active" : "");
    pinBtn.title = tab.pinned ? "Unpin result tab" : "Pin result tab";
    pinBtn.setAttribute("aria-label", tab.pinned ? "Unpin result tab" : "Pin result tab");
    pinBtn.textContent = tab.pinned ? "★" : "☆";
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      bridge.postMessage({
        type: "pinResultTab",
        tabId: tab.id,
        pinned: !tab.pinned,
      });
    });
    tabEl.appendChild(pinBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "result-tab-action result-tab-close";
    closeBtn.title = "Close result tab";
    closeBtn.setAttribute("aria-label", `Close ${tab.label}`);
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      bridge.postMessage({ type: "closeResultTab", tabId: tab.id });
    });
    tabEl.appendChild(closeBtn);

    bar.appendChild(tabEl);
  }
  bar.style.display = "flex";
}

// ─── Core orchestration ───

let pendingColumnFocus: { table: string; column: string } | null = null;
let pendingInspectorColumn: { table: string; column: string } | null = null;

function inspectColumn(
  colName: string,
  tableName?: string,
  colIdx?: number
): void {
  if (tableName) {
    const activeTable = getActiveTable(state.source);
    const contextTable = getContextTable(state.source);
    const hasCol = state.columns.some((c) => c.name === colName);
    if (
      !state.isLoadingResult &&
      hasCol &&
      (activeTable === tableName ||
        (activeTable === null && contextTable === tableName))
    ) {
      pendingInspectorColumn = null;
      if (state.activeView !== "table") {
        switchView("table");
      }
      grid.focusColumn(colName);
      inspector.openColumn(colName, colIdx);
      return;
    }
    pendingInspectorColumn = { table: tableName, column: colName };
    selectTable(tableName, colName);
    return;
  }
  if (state.activeView !== "table") {
    switchView("table");
  }
  inspector.openColumn(colName, colIdx);
}

function runQuery(opts?: { skipHistoryRecord?: boolean }): void {
  const selected = editor.getSelectedText().trim();
  const sql = selected || editor.getValue().trim();
  const nonCommentSql = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .trim();
  if (!nonCommentSql) return;
  if (!opts?.skipHistoryRecord) {
    recordViewTransition("run query");
  }
  pendingColumnFocus = null;
  pendingInspectorColumn = null;
  state.editorDirty = true;
  updateResetButtonVisibility();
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
  recordViewTransition("explain query");
  pendingColumnFocus = null;
  pendingInspectorColumn = null;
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

function selectTable(
  name: string,
  focusCol?: string,
  opts?: { skipHistory?: boolean }
): void {
  if (!opts?.skipHistory) {
    recordViewTransition(`switch to ${name}`);
  }
  pendingColumnFocus = focusCol ? { table: name, column: focusCol } : null;
  state.pendingTable = name;
  state.isLoadingResult = true;
  clearHighlightTarget(state);
  ui.showLoading();
  ui.clearError();
  sidebar.syncExpandedForActiveTable(name);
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
    if (state.inspector.open) {
      inspector.openColumn(colName);
    }
    return;
  }
  pendingInspectorColumn = state.inspector.open
    ? { table: tableName, column: colName }
    : null;
  selectTable(tableName, colName);
}

function renderResult(result: QueryResultMsg): void {
  const focusTarget = pendingColumnFocus;
  const inspectTarget = pendingInspectorColumn;
  const historyOp = pendingHistoryOp;
  const historyTransition = pendingHistoryTransition;
  const restoreEditor = pendingRestoreEditor;
  const resetEditorDirty = pendingResetEditorDirty;
  pendingColumnFocus = null;
  pendingInspectorColumn = null;
  pendingHistoryOp = null;
  pendingHistoryTransition = null;
  pendingRestoreEditor = null;
  pendingResetEditorDirty = false;
  state.pendingTable = null;
  state.isLoadingResult = false;

  let historyNotice: string | null = null;
  if (historyOp) {
    if (historyOp.direction === "undo") {
      popViewUndo(viewHistory, historyOp.current);
    } else {
      popViewRedo(viewHistory, historyOp.current);
    }
    historyNotice = historyOp.notice;
  } else if (historyTransition) {
    pushViewHistory(viewHistory, historyTransition);
  }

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
  sidebar.syncExpandedForActiveTable(getActiveTable(state.source));
  sidebar.syncSidebarActiveState();

  if (restoreEditor) {
    state.editorDirty = restoreEditor.editorDirty;
    editor.setValue(restoreEditor.sql, undefined, { addToHistory: false });
  } else if (resetEditorDirty) {
    state.editorDirty = false;
    if (state.source.kind === "table") {
      editor.setValue(
        buildMirroredTableSql(
          state.source.table,
          state.schemaTables,
          state.source.filters,
          state.source.sortColumn,
          state.source.sortDir,
          state.engineState.sqlDialect
        ),
        undefined,
        { addToHistory: false }
      );
    }
  } else if (result.executedSql) {
    editor.setValue(result.executedSql, undefined, { addToHistory: false });
    state.editorDirty = !result.table;
  } else if (state.source.kind === "table" && !state.editorDirty) {
    editor.setValue(
      buildMirroredTableSql(
        state.source.table,
        state.schemaTables,
        state.source.filters,
        state.source.sortColumn,
        state.source.sortDir,
        state.engineState.sqlDialect
      ),
      undefined,
      { addToHistory: false }
    );
  }

  filtersCtrl.renderFilterBar();
  updateResetButtonVisibility();
  grid.renderStatusBar();
  if (historyNotice) {
    ui.showStatusNotice(historyNotice);
  }

  if (focusEditorAfterResult) {
    focusEditorAfterResult = false;
    editor.focus();
  }

  els.emptyState.style.display = "none";
  ui.clearError();
  els.csvBtn.disabled = state.rows.length === 0;
  els.jsonBtn.disabled = state.rows.length === 0;
  els.profileBtn.disabled = !getContextTable(state.source);
  const canExport = canExportSource(state.source);
  const allowNativeGuidedExport =
    state.engineState.engineKind === "native" &&
    state.source.kind !== "empty" &&
    (state.source.kind === "table" || Boolean(state.source.activeSql));
  const exportEnabled = canExport || allowNativeGuidedExport;
  els.exportCsvBtn.disabled = !exportEnabled;
  els.exportParquetBtn.disabled = !exportEnabled;
  els.exportJsonBtn.disabled = !exportEnabled;
  syncActionTooltipsForEngine();

  ui.setViewControlsVisible(state.columns.length > 0);
  els.diffViewBtn.style.display = state.diff.hasDiff ? "" : "none";
  syncChartAvailability();

  if (state.activeView === "chart" && (state.engineState.engineKind !== "native" || isResultStoreBackedQuery())) {
    applyActiveViewDom("chart");
    sparklines.syncButton();
    charts.populateChartControls();
    charts.ensureChartData();
  } else if (state.activeView === "diagram" && result.preserveView) {
    applyActiveViewDom("diagram");
    grid.renderGrid();
    sparklines.syncButton();
  } else if (state.activeView === "diff" || state.activeView === "diagram") {
    applyActiveViewDom("table");
    inspector.syncVisibilityForActiveView("table");
    sidebar.syncSidebarActiveState();
    sparklines.syncTableView();
    grid.renderGrid();
  } else {
    applyActiveViewDom("table");
    grid.renderGrid();
    sparklines.requestForCurrentResult();
  }

  syncTableActionButtons();
  grid.renderPagination();
  editor.scheduleIdleHydration?.();
  if (
    inspectTarget &&
    result.table === inspectTarget.table &&
    state.columns.some((c) => c.name === inspectTarget.column)
  ) {
    inspector.openColumn(inspectTarget.column);
  } else {
    inspector.syncForNewResult();
  }
}

function syncTableActionButtons(): void {
  const notTable = state.activeView !== "table";
  els.snapshotBtn.disabled = notTable;
  els.compareBtn.disabled = notTable;
  if (els.pinResultBtn) {
    els.pinResultBtn.disabled = notTable;
  }
}

function syncChartAvailability(): void {
  const isNative = state.engineState.engineKind === "native";
  const allowLocalChart = isResultStoreBackedQuery();
  const blocked = isNative && !allowLocalChart;
  els.chartViewBtn.disabled = blocked;
  if (blocked) {
    els.chartViewBtn.title = state.engineState.canSwitchEngine
      ? "Charts require the DuckDB engine — switch to DuckDB in the toolbar to enable charts"
      : "Charts require the DuckDB engine (unavailable on direct native database connections)";
    if (state.activeView === "chart") {
      switchView("table");
    }
  } else {
    els.chartViewBtn.title = allowLocalChart && isNative
      ? "Chart view (local DuckDB snapshot)"
      : "Chart view";
  }
  const disableEditInSql =
    state.source.kind === "query" && Boolean(state.source.disableEditInSql);
  els.chartEditSqlBtn.style.display = disableEditInSql ? "none" : "";
  if (disableEditInSql) {
    els.chartEditSqlBtn.disabled = true;
    els.chartEditSqlBtn.title =
      "Charts run locally on the retrieved result snapshot";
  }
}

function isDiagramDisabledByEmbed(): boolean {
  return document.documentElement.classList.contains("pg-no-diagram");
}

function syncDiagramAvailability(): void {
  const available =
    !isDiagramDisabledByEmbed() && state.schemaTables.length > 0;
  els.diagramViewBtn.style.display = available ? "" : "none";
  if (!available && state.activeView === "diagram") {
    switchView("table");
  }
}

function hideStatusResultCard(): void {
  if (els.statusResultCard) {
    els.statusResultCard.style.display = "none";
    els.statusResultCard.replaceChildren();
  }
}

function renderStatusResultCard(msg: StatusResultMsg): void {
  const card = els.statusResultCard;
  if (!card) return;
  els.emptyState.style.display = "none";
  els.gridWrapper.style.display = "none";
  els.chartPanel.style.display = "none";
  els.diagramPanel.style.display = "none";
  els.diffPanel.style.display = "none";
  card.replaceChildren();

  const header = document.createElement("div");
  header.className = "status-card-header";
  const badge = document.createElement("span");
  badge.className = "status-card-badge";
  badge.textContent = msg.status.command || "OK";
  const title = document.createElement("span");
  title.className = "status-card-title";
  title.textContent = msg.label;
  const time = document.createElement("span");
  time.className = "status-card-time";
  time.textContent = `${msg.status.timeMs} ms`;
  header.append(badge, title, time);
  card.appendChild(header);

  const metrics = document.createElement("div");
  metrics.className = "status-card-metrics";
  const addMetric = (k: string, v: string) => {
    const row = document.createElement("div");
    row.className = "status-card-metric";
    const keyEl = document.createElement("span");
    keyEl.className = "status-card-metric-key";
    keyEl.textContent = k;
    const valEl = document.createElement("span");
    valEl.className = "status-card-metric-val";
    valEl.textContent = v;
    row.append(keyEl, valEl);
    metrics.appendChild(row);
  };
  addMetric("Affected rows", msg.status.affectedRows.toLocaleString());
  if (msg.status.changedRows !== undefined) {
    addMetric("Changed rows", msg.status.changedRows.toLocaleString());
  }
  if (msg.status.insertId !== undefined) {
    addMetric("Insert ID", String(msg.status.insertId));
  }
  if (msg.status.warningCount !== undefined && msg.status.warningCount > 0) {
    addMetric("Warnings", String(msg.status.warningCount));
  }
  card.appendChild(metrics);

  if (msg.status.info) {
    const infoEl = document.createElement("div");
    infoEl.className = "status-card-info";
    infoEl.textContent = msg.status.info;
    card.appendChild(infoEl);
  }
  card.style.display = "flex";
}

function applyActiveViewDom(
  view: "table" | "chart" | "diagram" | "diff"
): void {
  hideStatusResultCard();
  state.activeView = view;
  els.tableViewBtn.classList.toggle("active", view === "table");
  els.chartViewBtn.classList.toggle("active", view === "chart");
  els.diagramViewBtn.classList.toggle("active", view === "diagram");
  els.diffViewBtn.classList.toggle("active", view === "diff");
  if (view === "diagram") {
    els.emptyState.style.display = "none";
  }
  els.gridWrapper.style.display = view === "table" ? "flex" : "none";
  els.chartPanel.style.display = view === "chart" ? "flex" : "none";
  els.diagramPanel.style.display = view === "diagram" ? "flex" : "none";
  els.diffPanel.style.display = view === "diff" ? "flex" : "none";
}

function switchView(
  view: "table" | "chart" | "diagram" | "diff",
  opts?: { skipAutoSelect?: boolean }
): void {
  if (
    view === "chart" &&
    state.engineState.engineKind === "native" &&
    !isResultStoreBackedQuery()
  ) {
    return;
  }
  if (view === "diagram" && isDiagramDisabledByEmbed()) {
    return;
  }
  if (
    !opts?.skipAutoSelect &&
    view === "table" &&
    state.source.kind === "empty" &&
    state.schemaTables.length > 0 &&
    !state.isLoadingResult
  ) {
    selectTable(state.schemaTables[0].name, undefined, { skipHistory: true });
    return;
  }
  applyActiveViewDom(view);
  inspector.syncVisibilityForActiveView(view);

  if (view === "chart") {
    charts.populateChartControls();
    charts.ensureChartData();
  } else if (view === "diagram") {
    diagram.ensureDiagramLoaded();
  }
  sidebar.syncSidebarActiveState();
  sparklines.syncTableView();
  syncTableActionButtons();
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
        updateResetButtonVisibility();
        editor.focus();
        els.historyDropdown.style.display = "none";
      });
      els.historyDropdown.appendChild(item);
    });
  }
  els.historyDropdown.style.display = "block";
}

function syncActionTooltipsForEngine(): void {
  const isNative = state.engineState.engineKind === "native";
  if (!isNative) {
    els.attachFileBtn.title = "Attach a data file, database, or remote URL";
    els.profileBtn.title = "Profile table with DuckDB SUMMARIZE";
    els.exportCsvBtn.title = "";
    els.exportParquetBtn.title = "";
    els.exportJsonBtn.title = "";
    return;
  }
  const suffix = state.engineState.canSwitchEngine
    ? " (switches tab to DuckDB)"
    : ` (requires DuckDB: ${state.engineState.switchBlockedReason ?? "unavailable"})`;
  els.attachFileBtn.title = `Attach a data file, database, or remote URL${suffix}`;
  els.profileBtn.title = `Profile table${suffix}`;
  if (isResultStoreBackedQuery()) {
    els.exportCsvBtn.title = "Export retrieved query result as CSV";
    els.exportParquetBtn.title = "Export retrieved query result as Parquet";
    els.exportJsonBtn.title = "Export retrieved query result as JSON";
  } else {
    els.exportCsvBtn.title = `Export as CSV${suffix}`;
    els.exportParquetBtn.title = `Export as Parquet${suffix}`;
    els.exportJsonBtn.title = `Export as JSON${suffix}`;
  }
}

function syncEmptyState(): void {
  if (
    document.documentElement.classList.contains("pg-embed") &&
    state.schemaTables.length === 0 &&
    state.source.kind === "empty"
  ) {
    if (els.emptyStateTitle) {
      els.emptyStateTitle.textContent = "Waiting for dataset…";
    }
    if (els.emptyStateHint) {
      els.emptyStateHint.style.display = "none";
    }
    if (els.emptyStateActions) {
      els.emptyStateActions.style.display = "none";
    }
    return;
  }
  const isEmptyScratchpad =
    state.schemaTables.length === 0 &&
    state.source.kind === "empty" &&
    state.engineState.engineKind === "duckdb";
  if (els.emptyStateTitle) {
    els.emptyStateTitle.textContent = isEmptyScratchpad
      ? "SQL Scratchpad ready"
      : "Select a table or run a query";
  }
  if (els.emptyStateHint) {
    els.emptyStateHint.style.display = isEmptyScratchpad ? "block" : "none";
  }
  if (els.emptyStateActions) {
    els.emptyStateActions.style.display = isEmptyScratchpad ? "flex" : "none";
  }
}

function renderDatasetState(ds: DatasetStateMsg): void {
  els.datasetBadge.style.display = "inline-flex";
  els.datasetBadge.textContent = ds.badgeLabel;
  els.datasetBadge.title = ds.badgeTooltip;

  const select = els.snapshotSelect;
  if (ds.datasetKind === "iceberg" && ds.snapshots && ds.snapshots.length > 0) {
    select.replaceChildren();
    const latestOpt = document.createElement("option");
    latestOpt.value = "";
    latestOpt.textContent = "Latest";
    select.appendChild(latestOpt);

    for (const snap of ds.snapshots) {
      const opt = document.createElement("option");
      opt.value = snap.snapshotId;
      const d = snap.timestampMs ? new Date(snap.timestampMs) : null;
      const tsStr =
        d && Number.isFinite(d.getTime())
          ? d.toISOString().slice(0, 16).replace("T", " ") + " UTC"
          : "";
      const shortId =
        snap.snapshotId.length > 8
          ? snap.snapshotId.slice(0, 8) + "…"
          : snap.snapshotId;
      opt.textContent = tsStr
        ? `#${snap.sequenceNumber} · ${tsStr} · ${shortId}`
        : `#${snap.sequenceNumber} · ${shortId}`;
      opt.title = `Snapshot ${snap.snapshotId}`;
      select.appendChild(opt);
    }
    select.value = ds.activeSnapshotId ?? "";
    select.style.display = "inline-flex";
  } else {
    select.style.display = "none";
    select.replaceChildren();
  }
}

function renderEngineModeButton(): void {
  const es = state.engineState;
  const btn = els.engineModeBtn;
  if (!es.isRemote) {
    btn.style.display = "none";
    btn.className = "engine-mode-btn";
    btn.textContent = "";
    btn.title = "";
    syncActionTooltipsForEngine();
    return;
  }

  const dialectLabel = es.remoteDialect === "postgres" ? "PostgreSQL" : "MySQL";
  btn.style.display = "inline-flex";
  if (es.engineKind === "native") {
    btn.className =
      "engine-mode-btn is-native" + (es.canSwitchEngine ? "" : " is-blocked");
    btn.textContent = es.canSwitchEngine
      ? `Native ${dialectLabel} ⇄`
      : `Native ${dialectLabel} · TLS`;
    const parts = [
      `Connected directly via DripDB's native ${dialectLabel} driver (runs ${dialectLabel} SQL).`,
    ];
    if (es.fallbackReason) {
      parts.push(`Reason: ${es.fallbackReason}`);
    }
    if (es.canSwitchEngine) {
      parts.push(
        "Click to switch to DuckDB engine mode (enables DuckDB SQL, Attach, Profile/SUMMARIZE, and Export)."
      );
    } else if (es.switchBlockedReason) {
      parts.push(`DuckDB switch unavailable: ${es.switchBlockedReason}`);
    }
    btn.title = parts.join("\n");
  } else {
    btn.className = "engine-mode-btn is-duckdb";
    btn.textContent = `DuckDB · ${dialectLabel} ⇄`;
    btn.title =
      `Running in DuckDB engine mode with ${dialectLabel} attached (supports DuckDB SQL, Attach, Profile/SUMMARIZE, and Export).\nClick to switch to Native ${dialectLabel} mode.`;
  }
  syncActionTooltipsForEngine();
}

function triggerExport(format: "csv" | "parquet" | "json"): void {
  const canTrigger =
    canExportSource(state.source) ||
    (state.engineState.engineKind === "native" &&
      state.source.kind !== "empty" &&
      (state.source.kind === "table" || Boolean(state.source.activeSql)));
  if (!canTrigger) return;
  ui.showLoading(false);
  bridge.postMessage({
    type: "exportToFile",
    format,
    resultId: getResultId(state.source) ?? undefined,
  });
}

function syncAskAiButtonVisibility(): void {
  const visible =
    state.hasAiChat && state.settings.showAskAiButton !== false;
  els.askAiBtn.style.display = visible ? "" : "none";
}

// ─── Message handler ───

bridge.onMessage((msg: WebviewIncomingMessage) => {
  switch (msg.type) {
    case "capabilities":
      state.hasDripGrep = msg.hasDripGrep;
      state.hasAiChat = Boolean(msg.hasAiChat);
      syncAskAiButtonVisibility();
      break;
    case "engineState":
      state.engineState = {
        engineKind: msg.engineKind,
        sqlDialect: msg.sqlDialect,
        isRemote: msg.isRemote,
        remoteDialect: msg.remoteDialect,
        canSwitchEngine: msg.canSwitchEngine,
        switchTarget: msg.switchTarget,
        switchBlockedReason: msg.switchBlockedReason,
        fallbackReason: msg.fallbackReason,
      };
      renderEngineModeButton();
      syncChartAvailability();
      syncEmptyState();
      if (state.schemaTables.length > 0) {
        editor.updateSchema(state.schemaTables, state.engineState.sqlDialect);
      }
      if (state.source.kind === "table" && !state.editorDirty) {
        editor.setValue(
          buildMirroredTableSql(
            state.source.table,
            state.schemaTables,
            state.source.filters,
            state.source.sortColumn,
            state.source.sortDir,
            state.engineState.sqlDialect
          ),
          undefined,
          { addToHistory: false }
        );
      }
      break;
    case "datasetState":
      renderDatasetState(msg);
      break;
    case "gitContext":
      state.gitContext = {
        ref: msg.ref,
        displayRef: msg.displayRef,
        workingFilePath: msg.workingFilePath,
      };
      els.gitUnifiedDiffBtn.style.display = "inline-flex";
      els.gitUnifiedDiffBtn.title = `Open unified DripView tabular diff (${msg.displayRef} ↔ Working Tree)`;
      break;
    case "companionMode": {
      const wasActive = companionActive;
      companionActive = msg.active;
      companionReadOnly = msg.active ? msg.readOnly !== false : true;
      companionMultiStatement = msg.active ? Boolean(msg.multiStatement) : false;
      companionCanToggleWrite = msg.active
        ? Boolean(msg.canToggleWrite ?? state.engineState.isRemote)
        : false;
      if (!msg.active) {
        companionSqlExpanded = false;
      } else if (!wasActive) {
        companionSqlExpanded = false;
      }
      if (els.companionSourceName) {
        els.companionSourceName.textContent = msg.sourceFileName ?? "";
        els.companionSourceName.title = msg.sourceFilePath ?? "";
      }
      if (els.companionTargetLabel) {
        const label = msg.targetLabel ?? "";
        els.companionTargetLabel.textContent = label ? `${label} ▾` : "";
        els.companionTargetLabel.style.display = label ? "inline-flex" : "none";
      }
      if (els.companionRwBadge) {
        els.companionRwBadge.style.display =
          msg.active && msg.readOnly === false ? "inline-flex" : "none";
      }
      if (els.companionMultiBadge) {
        els.companionMultiBadge.style.display =
          msg.active && msg.multiStatement ? "inline-flex" : "none";
      }
      syncCompanionChrome();
      break;
    }
    case "settingsUpdated":
      grid.applySettings(msg.settings);
      syncAskAiButtonVisibility();
      break;
    case "sessionReset":
      viewHistory.undoStack.length = 0;
      viewHistory.redoStack.length = 0;
      pendingHistoryOp = null;
      pendingHistoryTransition = null;
      pendingColumnFocus = null;
      pendingInspectorColumn = null;
      pendingRestoreEditor = null;
      pendingResetEditorDirty = false;
      state.pendingTable = null;
      state.isLoadingResult = false;
      state.expandedTables.clear();
      state.autoExpandedTable = null;
      state.lastActiveTable = null;
      state.schemaFilterText = "";
      els.schemaFilterInput.value = "";
      state.editorDirty = false;
      state.diff.hasSnapshot = false;
      state.diff.hasDiff = false;
      state.diff.pageState = null;
      state.diff.tables = [];
      els.diffViewBtn.style.display = "none";
      inspector.close();
      state.chart.result = null;
      state.chart.error = null;
      state.chart.loading = false;
      state.chart.requestKey = null;
      state.chart.pendingRequestKey = null;
      diagram.reset();
      els.diagramViewBtn.style.display = "none";
      state.sparklines.requestGen++;
      state.sparklines.byColumn.clear();
      state.sparklines.requestedColumns.clear();
      state.sparklines.activeScope = null;
      state.sparklines.activeRowCount = null;
      state.sparklines.loading = false;
      state.sparklines.resultId = null;
      state.source = { kind: "empty" };
      state.columns = [];
      state.rows = [];
      state.schemaTables = [];
      sidebar.renderSchemaTree();
      if (state.activeView !== "table") {
        switchView("table", { skipAutoSelect: true });
      }
      ui.clearError();
      hideStatusResultCard();
      ui.showLoading();
      break;
    case "schemaLoaded": {
      state.schemaTables = msg.schema.tables;
      const validNames = new Set(state.schemaTables.map((t) => t.name));
      if (state.autoExpandedTable && !validNames.has(state.autoExpandedTable)) {
        state.autoExpandedTable = null;
      }
      if (state.lastActiveTable && !validNames.has(state.lastActiveTable)) {
        state.lastActiveTable = null;
      }
      const activeTable = state.pendingTable ?? getActiveTable(state.source);
      if (activeTable) {
        if (!sidebar.syncExpandedForActiveTable(activeTable)) {
          sidebar.renderSchemaTree();
        }
      } else if (state.schemaTables.length === 1) {
        const single = state.schemaTables[0].name;
        if (!state.expandedTables.has(single) && state.lastActiveTable !== single) {
          state.expandedTables.add(single);
          state.autoExpandedTable = single;
          state.lastActiveTable = single;
        }
        sidebar.renderSchemaTree();
      } else {
        sidebar.renderSchemaTree();
      }
      editor.updateSchema(state.schemaTables, state.engineState.sqlDialect);
      syncDiagramAvailability();
      diagram.markDirty();
      syncEmptyState();
      if (!state.isLoadingResult) {
        ui.hideLoading();
      }
      break;
    }
    case "diagramSchema":
      diagram.handleDiagramSchema(msg);
      break;
    case "queryResult":
      renderResult(msg);
      ui.hideLoading();
      break;
    case "tableCountUpdated":
      grid.handleTableCountUpdated(msg);
      break;
    case "chartResult":
      charts.handleChartResult(msg);
      break;
    case "columnSummary":
      inspector.handleColumnSummary(msg);
      break;
    case "columnSparklines":
      sparklines.handleMessage(msg);
      break;
    case "snapshotSaved":
      diff.handleSnapshotSaved(msg);
      syncCompareButtonVisibility();
      break;
    case "resultTabs":
      state.resultTabs = {
        tabs: msg.tabs,
        showBar: msg.showBar,
        canPinActive: msg.canPinActive,
        activePinned: msg.activePinned,
        activeTabId: msg.activeTabId,
      };
      renderResultTabs();
      break;
    case "statusResult":
      ui.clearError();
      ui.hideLoading();
      renderStatusResultCard(msg);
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
    case "queryStarted":
      state.isLoadingResult = true;
      ui.clearError();
      ui.showLoading(true);
      break;
    case "queryCancelled":
      pendingColumnFocus = null;
      pendingInspectorColumn = null;
      pendingHistoryOp = null;
      pendingHistoryTransition = null;
      pendingRestoreEditor = null;
      pendingResetEditorDirty = false;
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
      pendingInspectorColumn = null;
      pendingHistoryOp = null;
      pendingHistoryTransition = null;
      pendingRestoreEditor = null;
      pendingResetEditorDirty = false;
      state.pendingTable = null;
      state.isLoadingResult = false;
      sidebar.syncSidebarActiveState();
      ui.showError(msg.message);
      ui.hideLoading();
      break;
  }
});

// ─── Toolbar & global event listeners ───

els.runBtn.addEventListener("click", () => runQuery());
els.companionExpandBtn?.addEventListener("click", () => {
  companionSqlExpanded = !companionSqlExpanded;
  syncCompanionChrome();
  if (companionSqlExpanded) {
    editor.focus();
  }
});
els.companionDetachBtn?.addEventListener("click", () => {
  companionActive = false;
  companionSqlExpanded = false;
  companionReadOnly = true;
  companionMultiStatement = false;
  companionCanToggleWrite = false;
  syncCompanionChrome();
  bridge.postMessage({ type: "detachCompanion" });
});
for (const pill of [
  els.companionTargetLabel,
  els.companionRwBadge,
  els.companionMultiBadge,
]) {
  pill?.addEventListener("click", (e) => {
    e.stopPropagation();
    openCompanionOptionsMenu(pill);
  });
}
els.editorResetBtn.addEventListener("click", resetToDefaultTable);
els.emptyAttachBtn?.addEventListener("click", () => {
  bridge.postMessage({ type: "requestAttachFile" });
});

els.queryEditorEl.addEventListener("contextmenu", (e) => {
  const me = e as MouseEvent;
  me.preventDefault();
  me.stopPropagation();
  ui.closeContextMenu();

  const menu = document.createElement("div");
  menu.className = "context-menu";
  const selectedText = editor.getSelectedText();
  const hasSelection = selectedText.length > 0;

  ui.addContextMenuItem(
    menu,
    "Undo",
    () => {
      editor.undo();
      editor.focus();
    },
    "Undo SQL edit",
    { disabled: !editor.canUndo(), shortcut: `${modKey}+Z` }
  );
  ui.addContextMenuItem(
    menu,
    "Redo",
    () => {
      editor.redo();
      editor.focus();
    },
    "Redo SQL edit",
    { disabled: !editor.canRedo(), shortcut: `${modKey}+Shift+Z` }
  );
  ui.addContextMenuSeparator(menu);
  ui.addContextMenuItem(
    menu,
    "Cut",
    () => {
      if (!selectedText) return;
      void navigator.clipboard.writeText(selectedText);
      editor.replaceSelection("");
    },
    undefined,
    { disabled: !hasSelection, shortcut: `${modKey}+X` }
  );
  ui.addContextMenuItem(
    menu,
    "Copy",
    () => {
      if (!selectedText) return;
      void navigator.clipboard.writeText(selectedText);
    },
    undefined,
    { disabled: !hasSelection, shortcut: `${modKey}+C` }
  );
  ui.addContextMenuItem(
    menu,
    "Paste",
    () => {
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (text) editor.replaceSelection(text);
        })
        .catch(() => {
          editor.focus();
        });
    },
    undefined,
    { shortcut: `${modKey}+V` }
  );
  ui.addContextMenuItem(
    menu,
    "Select All",
    () => {
      editor.selectAll();
    },
    undefined,
    { shortcut: `${modKey}+A` }
  );
  ui.addContextMenuSeparator(menu);
  ui.addContextMenuItem(
    menu,
    "Run Query",
    () => runQuery(),
    undefined,
    { shortcut: `${modKey}+Enter` }
  );
  const resetTarget =
    getContextTable(state.source) ?? state.schemaTables[0]?.name;
  if (
    resetTarget &&
    state.source.kind !== "empty" &&
    !isDefaultTableView(state, editor.getValue())
  ) {
    ui.addContextMenuItem(menu, "Reset to default table", () => {
      resetToDefaultTable();
    });
  }

  ui.mountContextMenu(menu, { x: me.clientX, y: me.clientY }, true);
});
els.askAiBtn.addEventListener("click", () => {
  bridge.postMessage({ type: "openAiChat" });
});
els.askAiBtn.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  e.stopPropagation();
  ui.closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  ui.addContextMenuItem(menu, "Hide Ask AI button", () => {
    state.settings.showAskAiButton = false;
    syncAskAiButtonVisibility();
    bridge.postMessage({ type: "hideAskAiButton" });
  });
  ui.mountContextMenu(menu, { x: e.clientX, y: e.clientY }, true);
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
  pendingInspectorColumn = null;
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
els.diagramViewBtn.addEventListener("click", () => switchView("diagram"));
els.diffViewBtn.addEventListener("click", () => switchView("diff"));
els.sparklinesBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  sparklines.openMenu();
});
els.pinResultBtn?.addEventListener("click", () => {
  bridge.postMessage({
    type: "pinResultTab",
    tabId: state.resultTabs.activeTabId ?? undefined,
  });
});
els.gitUnifiedDiffBtn.addEventListener("click", () => {
  bridge.postMessage({ type: "openUnifiedGitDiff" });
});
els.engineModeBtn.addEventListener("click", () => {
  if (companionActive) {
    bridge.postMessage({ type: "companionAction", action: "toggleEngine" });
    return;
  }
  const target =
    state.engineState.switchTarget ??
    (state.engineState.engineKind === "native" ? "duckdb" : "native");
  bridge.postMessage({ type: "switchEngine", target });
});
els.snapshotSelect.addEventListener("change", () => {
  const val = els.snapshotSelect.value;
  ui.showLoading(true);
  bridge.postMessage({
    type: "selectDatasetSnapshot",
    snapshotId: val ? val : null,
  });
});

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
  const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
  if (mod && e.key.toLowerCase() === "l") {
    if (
      document.documentElement.classList.contains("pg-embed-table") ||
      document.documentElement.classList.contains("pg-embed-browser")
    ) {
      return;
    }
    e.preventDefault();
    editor.focus();
    return;
  }
  if (mod && (e.key.toLowerCase() === "z" || (e.key.toLowerCase() === "y" && !e.shiftKey))) {
    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      targetEl?.closest(
        'input, textarea, select, [contenteditable="true"], .cm-editor'
      )
    ) {
      return;
    }
    const isRedo = e.key.toLowerCase() === "y" || e.shiftKey;
    const handled = isRedo ? redoView() : undoView();
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (e.key === "Escape") {
    const hadOverlay =
      els.cellPreview.style.display !== "none" ||
      els.historyDropdown.style.display !== "none" ||
      els.actionsDropdown.style.display !== "none" ||
      document.querySelector(".context-menu") !== null ||
      document.querySelector(".filter-popover") !== null ||
      document.querySelector(".diff-key-popover") !== null;
    cellPreview.closeCellPreview();
    filtersCtrl.closeFilterPopover();
    ui.closeTransientPopovers();
    if (
      !hadOverlay &&
      state.selection.anchor &&
      document.activeElement === els.gridContainer
    ) {
      selection.clearCellSelection();
    } else if (!hadOverlay && state.highlight) {
      grid.clearHighlight();
    } else if (!hadOverlay && state.activeView === "diagram") {
      diagram.clearSelection();
    } else if (!hadOverlay && state.inspector.open) {
      inspector.close();
    }
  }
});

document.addEventListener("click", () => {
  els.historyDropdown.style.display = "none";
  els.actionsDropdown.style.display = "none";
});

syncChartAvailability();
syncTableActionButtons();
bridge.postMessage({ type: "ready" });
