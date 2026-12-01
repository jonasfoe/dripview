import { createEditor, type EditorController } from "./editor";
import { getHostBridge } from "./bridge";
import {
  PAGE_SIZE,
  PAGE_SIZE_OPTIONS,
  computeSelectionStats,
  isNumericColumnType,
  normalizeSqlForCopy,
  parseChartNumber,
  type CellRange,
  type CellValueMsg,
  type ChartDataMsg,
  type ColumnInfo,
  type DiffResultMsg,
  type HighlightSearch,
  type QueryResultMsg,
  type SchemaTable,
  type SnapshotSavedMsg,
  type TableCountUpdatedMsg,
  type WebviewIncomingMessage,
  type SortDir,
} from "../shared/types";
import { renderCellInspectHtml } from "../shared/cellInspect";

const bridge = getHostBridge();

// ─── State ───
let currentTable: string | null = null;
let currentPage = 0;
let currentPageSize = PAGE_SIZE;
let totalRows = 0;
let totalPages = 0;
let currentTotalRowsEstimated = false;
let currentHasMore: boolean | undefined = undefined;
let lastResultTimeMs: number | undefined = undefined;
let currentColumns: ColumnInfo[] = [];
let currentRows: unknown[][] = [];
let sortColumn: string | null = null;
let sortDir: SortDir = "ASC";
let expandedTables = new Set<string>();
let schemaTables: SchemaTable[] = [];
let schemaFilterText = "";
let sidebarCollapsed = false;
let lastExecutedSql: string | null = null;
let highlightRow: number | null = null;
let highlightColumn: string | null = null;
let highlightFieldPath: string | null = null;
let highlightSearch: HighlightSearch | null = null;
let hasDripGrep = false;

function clearHighlightTarget(): void {
  highlightRow = null;
  highlightColumn = null;
  highlightFieldPath = null;
  highlightSearch = null;
}

function isHighlightedCell(ri: number, ci: number): boolean {
  return (
    highlightColumn !== null &&
    currentColumns[ci]?.name === highlightColumn &&
    (highlightRow === null || highlightRow === ri)
  );
}
let previewColumn: string | null = null;
let previewRawValue: string | null = null;
let currentContextTable: string | null = null;
let currentResultId: number | null = null;
let currentResultTruncated = false;
let currentCanExport = false;
let truncatedCellSet = new Set<string>();
const manualColWidths = new Map<string, number>();
let currentColWidths: number[] = [];
let currentRowNumWidth = 44;
let editorDirty = false;
let justResizedColumn = false;
let statusNoticeTimer: ReturnType<typeof setTimeout> | null = null;
let cancelBtnTimer: ReturnType<typeof setTimeout> | null = null;
let selAnchor: { row: number; col: number } | null = null;
let selFocus: { row: number; col: number } | null = null;
let isSelectingCells = false;
let isSelectingRows = false;
let touchedSelectionEls: HTMLElement[] = [];
let pendingCellRequest: {
  resultId: number;
  row: number;
  col: number;
  columnName: string;
  action: "preview" | "copy" | "copyPair" | "search";
} | null = null;

// ─── Chart State ───
let activeView: "table" | "chart" | "diff" = "table";
let chartType: "bar" | "line" | "scatter" = "bar";
let chartXCol = 0;
let chartYCol = 1;
let chartXColName: string | null = null;
let chartYColName: string | null = null;
let chartDataKey: string | null = null;
let chartRows: unknown[][] = [];
let chartTotalRows = 0;
let chartTruncated = false;
let chartLoading = false;
let chartResizeLastWidth = 0;
let chartResizeRaf: number | null = null;

// ─── Diff State ───
let hasSnapshot = false;
let diffState: {
  totalRows: number;
  page: number;
  pageSize: number;
  onlyChanges: boolean;
} | null = null;

// ─── Elements ───
const $ = (id: string) => document.getElementById(id)!;
const tableList = $("table-list");
const runBtn = $("run-btn");
const askAiBtn = $("ask-ai-btn") as HTMLButtonElement;
const csvBtn = $("csv-btn") as HTMLButtonElement;
const jsonBtn = $("json-btn") as HTMLButtonElement;
const historyBtn = $("history-btn");
const moreBtn = $("more-btn");
const actionsDropdown = $("actions-dropdown");
const profileBtn = $("profile-btn") as HTMLButtonElement;
const exportCsvBtn = $("export-csv-btn") as HTMLButtonElement;
const exportParquetBtn = $("export-parquet-btn") as HTMLButtonElement;
const exportJsonBtn = $("export-json-btn") as HTMLButtonElement;
const refreshBtn = $("refresh-btn");
const statusBar = $("status-bar");
const emptyState = $("empty-state");
const gridWrapper = $("grid-wrapper");
const gridContainer = $("grid-container");
const dataGrid = $("data-grid");
const errorBanner = $("error-banner");
const errorBannerText = $("error-banner-text");
const errorBannerClose = $("error-banner-close");
const pagination = $("pagination");
const loading = $("loading");
const cancelQueryBtn = $("cancel-query-btn") as HTMLButtonElement;
const cellPreview = $("cell-preview");
const cellPreviewTitle = $("cell-preview-title");
const cellPreviewBadge = $("cell-preview-badge");
const cellPreviewBody = $("cell-preview-body");
const cellPreviewSearchBtn = $("cell-preview-search") as HTMLButtonElement;
const historyDropdown = $("history-dropdown");

// New feature elements
const sidebar = $("sidebar");
const sidebarResizer = $("sidebar-resizer");
const sidebarCollapseBtn = $("sidebar-collapse-btn");
const sidebarExpandBtn = $("sidebar-expand-btn");
const schemaFilterInput = $("schema-filter") as HTMLInputElement;
const queryEditorWrapper = $("query-editor-wrapper");
const queryResizer = $("query-resizer");
const attachFileBtn = $("attach-file-btn");
const viewToggleLeft = $("view-toggle-left");
const viewToggleRight = $("view-toggle-right");
const tableViewBtn = $("table-view-btn");
const chartViewBtn = $("chart-view-btn");
const snapshotBtn = $("snapshot-btn");
const compareBtn = $("compare-btn");
const chartPanel = $("chart-panel");
const chartTypeSelect = $("chart-type") as HTMLSelectElement;
const chartXColSelect = $("chart-x-col") as HTMLSelectElement;
const chartYColSelect = $("chart-y-col") as HTMLSelectElement;
const chartCanvas = $("chart-canvas");
const diffPanel = $("diff-panel");
const diffSummary = $("diff-summary");
const diffGrid = $("diff-grid");

// ─── Editor ───
const isMac = navigator.userAgent.includes("Mac");
const modKey = isMac ? "Cmd" : "Ctrl";

const editor: EditorController = createEditor($("query-editor"), {
  onRun: runQuery,
  onExplain: runExplain,
  onUserEdit: (isEmpty) => {
    editorDirty = !isEmpty;
  },
  placeholder: `Write SQL and press ${modKey}+Enter to run...`,
});

// ─── Message handler ───
bridge.onMessage((msg: WebviewIncomingMessage) => {
  switch (msg.type) {
    case "capabilities":
      hasDripGrep = msg.hasDripGrep;
      askAiBtn.style.display = msg.hasAiChat ? "" : "none";
      break;
    case "schemaLoaded":
      schemaTables = msg.schema.tables;
      renderSchemaTree();
      editor.updateSchema(schemaTables);
      hideLoading();
      break;
    case "queryResult":
      renderResult(msg);
      hideLoading();
      break;
    case "tableCountUpdated":
      handleTableCountUpdated(msg);
      break;
    case "chartData":
      handleChartData(msg);
      break;
    case "snapshotSaved":
      handleSnapshotSaved(msg);
      break;
    case "diffResult":
      hideLoading();
      renderDiffResult(msg);
      break;
    case "cellValue":
      handleCellValueResponse(msg);
      break;
    case "historyLoaded":
      renderHistory(msg.history);
      break;
    case "exportComplete":
      showStatusNotice(`Exported to ${msg.path}`);
      hideLoading();
      break;
    case "exportCancelled":
      hideLoading();
      break;
    case "queryCancelled":
      hideLoading();
      showStatusNotice("Query cancelled");
      break;
    case "copied":
      showStatusNotice(msg.message);
      break;
    case "error":
      showError(msg.message);
      hideLoading();
      break;
  }
});

// ─── Event listeners ───
runBtn.addEventListener("click", runQuery);
askAiBtn.addEventListener("click", () => {
  bridge.postMessage({ type: "openAiChat" });
});
csvBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  copyAsCsv();
});
jsonBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  copyAsJson();
});
refreshBtn.addEventListener("click", () => {
  showLoading();
  bridge.postMessage({ type: "refresh" });
});
moreBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  historyDropdown.style.display = "none";
  actionsDropdown.style.display =
    actionsDropdown.style.display === "block" ? "none" : "block";
});
historyBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  bridge.postMessage({ type: "getHistory" });
});
profileBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  const targetTable = currentTable ?? currentContextTable;
  if (!targetTable) return;
  clearHighlightTarget();
  showLoading();
  clearError();
  bridge.postMessage({ type: "summarize", table: targetTable });
});
exportCsvBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  if (lastExecutedSql) {
    showLoading(false);
    bridge.postMessage({ type: "exportToFile", format: "csv", sql: lastExecutedSql });
  }
});
exportParquetBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  if (lastExecutedSql) {
    showLoading(false);
    bridge.postMessage({ type: "exportToFile", format: "parquet", sql: lastExecutedSql });
  }
});
exportJsonBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  actionsDropdown.style.display = "none";
  if (lastExecutedSql) {
    showLoading(false);
    bridge.postMessage({ type: "exportToFile", format: "json", sql: lastExecutedSql });
  }
});
cancelQueryBtn.addEventListener("click", () => {
  cancelQueryBtn.disabled = true;
  cancelQueryBtn.textContent = "Cancelling…";
  bridge.postMessage({ type: "cancelQuery" });
});

// Global keyboard shortcuts
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "l") {
    e.preventDefault();
    editor.focus();
  }
  if (e.key === "Escape") {
    const hadOverlay =
      cellPreview.style.display !== "none" ||
      historyDropdown.style.display !== "none" ||
      actionsDropdown.style.display !== "none" ||
      document.querySelector(".context-menu") !== null;
    closeCellPreview();
    historyDropdown.style.display = "none";
    actionsDropdown.style.display = "none";
    closeContextMenu();
    if (!hadOverlay && selAnchor && document.activeElement === gridContainer) {
      clearCellSelection();
    }
  }
});

document.addEventListener("mouseup", () => {
  isSelectingCells = false;
  isSelectingRows = false;
});

gridContainer.addEventListener("keydown", (e) => {
  if (
    activeView !== "table" ||
    cellPreview.style.display !== "none" ||
    currentRows.length === 0 ||
    currentColumns.length === 0
  ) {
    return;
  }

  const maxRow = currentRows.length - 1;
  const maxCol = currentColumns.length - 1;
  const mod = e.ctrlKey || e.metaKey;

  if (mod && e.key.toLowerCase() === "a") {
    e.preventDefault();
    selAnchor = { row: 0, col: 0 };
    selFocus = { row: maxRow, col: maxCol };
    applySelectionVisuals();
    return;
  }

  if (mod && e.key.toLowerCase() === "c") {
    if (getSelectionRange()) {
      e.preventDefault();
      copySelectedRange(false);
    }
    return;
  }

  if (e.key === "Enter" || e.key === " ") {
    if (selFocus) {
      e.preventDefault();
      openCellPreview(selFocus.row, selFocus.col);
    }
    return;
  }

  let dRow = 0;
  let dCol = 0;
  let jumpEdge: "home" | "end" | null = null;
  switch (e.key) {
    case "ArrowUp":
      dRow = -1;
      break;
    case "ArrowDown":
      dRow = 1;
      break;
    case "ArrowLeft":
      dCol = -1;
      break;
    case "ArrowRight":
      dCol = 1;
      break;
    case "Home":
      jumpEdge = "home";
      break;
    case "End":
      jumpEdge = "end";
      break;
    default:
      return;
  }

  e.preventDefault();
  if (!selFocus || !selAnchor) {
    selAnchor = { row: 0, col: 0 };
    selFocus = { row: 0, col: 0 };
  } else {
    const nextRow = Math.max(0, Math.min(maxRow, selFocus.row + dRow));
    const nextCol =
      jumpEdge === "home"
        ? 0
        : jumpEdge === "end"
          ? maxCol
          : Math.max(0, Math.min(maxCol, selFocus.col + dCol));
    selFocus = { row: nextRow, col: nextCol };
    if (!e.shiftKey) {
      selAnchor = { ...selFocus };
    }
  }
  applySelectionVisuals();
  const tbody = dataGrid.querySelector("tbody");
  const targetCell = tbody?.rows[selFocus.row]?.cells[selFocus.col + 1];
  targetCell?.scrollIntoView({ block: "nearest", inline: "nearest" });
});

document.addEventListener("click", () => {
  historyDropdown.style.display = "none";
  actionsDropdown.style.display = "none";
});

// Cell preview close
$("cell-preview-close").addEventListener("click", () => {
  closeCellPreview();
});
$("cell-preview-copy").addEventListener("click", () => {
  navigator.clipboard.writeText(cellPreviewBody.textContent ?? "");
  const btn = $("cell-preview-copy");
  btn.textContent = "Copied!";
  setTimeout(() => {
    btn.textContent = "Copy";
  }, 1200);
});
cellPreview.addEventListener("click", (e) => {
  if (e.target === cellPreview) closeCellPreview();
});
cellPreviewSearchBtn.addEventListener("click", () => {
  if (!previewColumn || previewRawValue === null) return;
  const col = previewColumn;
  const val = previewRawValue;
  closeCellPreview();
  bridge.postMessage({
    type: "searchInDripGrep",
    column: col,
    value: val,
  });
});

errorBannerClose.addEventListener("click", clearError);

// ─── Sidebar collapse, resize & filter ───
function setSidebarCollapsed(collapsed: boolean): void {
  sidebarCollapsed = collapsed;
  sidebar.style.display = collapsed ? "none" : "flex";
  sidebarResizer.style.display = collapsed ? "none" : "block";
  sidebarExpandBtn.style.display = collapsed ? "flex" : "none";
}

sidebarCollapseBtn.addEventListener("click", () => setSidebarCollapsed(true));
sidebarExpandBtn.addEventListener("click", () => setSidebarCollapsed(false));

sidebarResizer.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const startX = e.clientX;
  const startWidth = sidebar.offsetWidth;
  sidebarResizer.classList.add("active");

  function onMove(ev: MouseEvent): void {
    const newWidth = Math.max(150, Math.min(480, startWidth + (ev.clientX - startX)));
    sidebar.style.width = `${newWidth}px`;
  }
  function onUp(): void {
    sidebarResizer.classList.remove("active");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  }
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
});

sidebarResizer.addEventListener("dblclick", () => {
  sidebar.style.width = "240px";
});

schemaFilterInput.addEventListener("input", () => {
  schemaFilterText = schemaFilterInput.value;
  renderSchemaTree();
});

// ─── Query editor vertical resize ───
queryResizer.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startHeight = queryEditorWrapper.offsetHeight;
  queryEditorWrapper.classList.add("resized");
  queryResizer.classList.add("active");

  function onMove(ev: MouseEvent): void {
    const maxH = Math.max(180, Math.floor(window.innerHeight * 0.65));
    const newHeight = Math.max(36, Math.min(maxH, startHeight + (ev.clientY - startY)));
    queryEditorWrapper.style.height = `${newHeight}px`;
  }
  function onUp(): void {
    queryResizer.classList.remove("active");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  }
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
});

queryResizer.addEventListener("dblclick", () => {
  queryEditorWrapper.classList.remove("resized");
  queryEditorWrapper.style.height = "";
});

// ─── Attach file ───
attachFileBtn.addEventListener("click", () => {
  bridge.postMessage({ type: "requestAttachFile" });
});

// ─── View toggles ───
function setViewControlsVisible(visible: boolean): void {
  viewToggleLeft.style.display = visible ? "flex" : "none";
  viewToggleRight.style.display = visible ? "flex" : "none";
}

tableViewBtn.addEventListener("click", () => switchView("table"));
chartViewBtn.addEventListener("click", () => switchView("chart"));

// ─── Snapshot & Compare ───
snapshotBtn.addEventListener("click", takeSnapshot);
compareBtn.addEventListener("click", showDiffView);

// ─── Chart controls ───
chartTypeSelect.addEventListener("change", () => {
  chartType = chartTypeSelect.value as "bar" | "line" | "scatter";
  renderChart();
});
chartXColSelect.addEventListener("change", () => {
  chartXCol = parseInt(chartXColSelect.value, 10);
  chartXColName = currentColumns[chartXCol]?.name ?? null;
  renderChart();
});
chartYColSelect.addEventListener("change", () => {
  chartYCol = parseInt(chartYColSelect.value, 10);
  chartYColName = currentColumns[chartYCol]?.name ?? null;
  renderChart();
});

if (typeof ResizeObserver !== "undefined") {
  const chartResizeObserver = new ResizeObserver((entries) => {
    if (activeView !== "chart") return;
    const width = Math.round(entries[0]?.contentRect.width ?? chartCanvas.clientWidth);
    if (Math.abs(width - chartResizeLastWidth) < 4) return;
    chartResizeLastWidth = width;
    if (chartResizeRaf !== null) cancelAnimationFrame(chartResizeRaf);
    chartResizeRaf = requestAnimationFrame(() => {
      chartResizeRaf = null;
      if (activeView === "chart" && !chartLoading) {
        renderChart();
      }
    });
  });
  chartResizeObserver.observe(chartCanvas);
}

// ─── Core functions ───

function runQuery(): void {
  const selected = editor.getSelectedText().trim();
  const sql = selected || editor.getValue().trim();
  const nonCommentSql = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .trim();
  if (!nonCommentSql) return;
  editorDirty = true;
  lastExecutedSql = sql;
  clearHighlightTarget();
  showLoading();
  clearError();
  currentTable = null;
  currentContextTable = null;
  sortColumn = null;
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
  clearHighlightTarget();
  showLoading();
  clearError();
  currentTable = null;
  currentContextTable = null;
  sortColumn = null;
  document.querySelectorAll(".tree-table").forEach((el) => {
    el.classList.remove("active", "context-active");
  });
  bridge.postMessage({ type: "runQuery", sql: "EXPLAIN " + sql });
}

function quoteIdentSql(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteTableSql(name: string): string {
  const entry = schemaTables.find((t) => t.name === name);
  if (entry?.catalog && entry.tableName) {
    if (entry.catalog === "temp") {
      return `${quoteIdentSql("temp")}.${quoteIdentSql("main")}.${quoteIdentSql(entry.tableName)}`;
    }
    if (entry.schema && entry.schema !== "main") {
      return `${quoteIdentSql(entry.catalog)}.${quoteIdentSql(entry.schema)}.${quoteIdentSql(entry.tableName)}`;
    }
    return `${quoteIdentSql(entry.catalog)}.${quoteIdentSql(entry.tableName)}`;
  }
  if (entry && entry.schema && entry.schema !== "main" && entry.tableName) {
    return `${quoteIdentSql(entry.schema)}.${quoteIdentSql(entry.tableName)}`;
  }
  return quoteIdentSql(entry?.tableName ?? name);
}

function selectTable(name: string): void {
  currentTable = name;
  currentContextTable = name;
  currentPage = 0;
  sortColumn = null;
  clearHighlightTarget();
  const quoted = quoteTableSql(name);
  lastExecutedSql = `SELECT * FROM ${quoted}`;
  if (!editorDirty) {
    editor.setValue(`SELECT * FROM ${quoted} LIMIT ${currentPageSize}`);
  }
  showLoading();
  clearError();
  document.querySelectorAll(".tree-table").forEach((el) => {
    el.classList.remove("context-active");
    el.classList.toggle("active", el.getAttribute("data-table") === name);
  });
  bridge.postMessage({
    type: "selectTable",
    table: name,
    page: 0,
    pageSize: currentPageSize,
  });
}

// ─── Schema tree ───

function createSchemaTableItem(
  t: SchemaTable,
  displayLabel: string,
  filterNeedle?: string
): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "tree-item";

  const isActive = currentTable === t.name;
  const isContextActive = !currentTable && currentContextTable === t.name;
  const row = document.createElement("div");
  row.className =
    "tree-table" +
    (isActive ? " active" : isContextActive ? " context-active" : "");
  row.setAttribute("data-table", t.name);
  if (isContextActive) {
    row.title = `Showing query results from ${t.name} — click to browse full table`;
  }

  const matchingCols = filterNeedle
    ? t.columns.filter((c) => c.name.toLowerCase().includes(filterNeedle))
    : t.columns;
  const tableMatches = filterNeedle
    ? t.name.toLowerCase().includes(filterNeedle) ||
      (t.catalog?.toLowerCase().includes(filterNeedle) ?? false) ||
      (t.schema?.toLowerCase().includes(filterNeedle) ?? false)
    : true;
  const isExpanded =
    expandedTables.has(t.name) ||
    Boolean(filterNeedle && !tableMatches && matchingCols.length > 0);

  const toggle = document.createElement("span");
  toggle.className = "tree-toggle" + (isExpanded ? " expanded" : "");
  toggle.textContent = "▶";
  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    if (expandedTables.has(t.name)) {
      expandedTables.delete(t.name);
    } else {
      expandedTables.add(t.name);
    }
    renderSchemaTree();
  });

  const name = document.createElement("span");
  name.className = "tree-table-name";
  name.textContent = displayLabel;
  name.title = t.name;

  const badge = document.createElement("span");
  badge.className = "table-badge";
  if (t.rowCount < 0) {
    badge.textContent = "";
    badge.title = "Row count loads when opened";
  } else if (t.rowCountEstimated) {
    badge.textContent = `~${formatNumber(t.rowCount)}`;
    badge.title = `~${t.rowCount.toLocaleString()} rows (estimated)`;
  } else {
    badge.textContent = formatNumber(t.rowCount);
    badge.title = t.rowCount.toLocaleString() + " rows";
  }

  row.appendChild(toggle);
  row.appendChild(name);
  row.appendChild(badge);
  row.addEventListener("click", () => selectTable(t.name));
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    showTableContextMenu(e as MouseEvent, t.name);
  });
  li.appendChild(row);

  if (isExpanded) {
    const colsToShow =
      filterNeedle && !tableMatches && matchingCols.length > 0
        ? matchingCols
        : t.columns;
    const colList = document.createElement("ul");
    colList.className = "tree-columns";
    colsToShow.forEach((col) => {
      const colItem = document.createElement("li");
      colItem.className = "tree-column";

      const colName = document.createElement("span");
      colName.className = "tree-col-name";
      colName.textContent = col.name;
      colName.title = `Click to insert ${quoteIdentSql(col.name)} into editor`;
      colName.addEventListener("click", (e) => {
        e.stopPropagation();
        editor.insertAtCursor(quoteIdentSql(col.name));
      });

      colItem.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const me = e as MouseEvent;
        showColumnContextMenu({ x: me.clientX, y: me.clientY }, col.name);
      });

      const colType = document.createElement("span");
      colType.className = "tree-col-type";
      colType.textContent = col.type.toLowerCase();

      colItem.appendChild(colName);
      colItem.appendChild(colType);
      colList.appendChild(colItem);
    });
    li.appendChild(colList);
  }

  return li;
}

function renderSchemaTree(): void {
  tableList.innerHTML = "";
  if (schemaTables.length === 0) {
    const li = document.createElement("li");
    li.className = "table-empty";
    li.textContent = "No tables found";
    tableList.appendChild(li);
    return;
  }

  const needle = schemaFilterText.trim().toLowerCase();
  const filteredTables = needle
    ? schemaTables.filter(
        (t) =>
          t.name.toLowerCase().includes(needle) ||
          (t.catalog?.toLowerCase().includes(needle) ?? false) ||
          (t.schema?.toLowerCase().includes(needle) ?? false) ||
          t.columns.some((c) => c.name.toLowerCase().includes(needle))
      )
    : schemaTables;

  if (filteredTables.length === 0) {
    const li = document.createElement("li");
    li.className = "table-empty";
    li.textContent = "No matching tables or columns";
    tableList.appendChild(li);
    return;
  }

  const hasGroups = filteredTables.some((t) =>
    Boolean(t.catalog || (t.schema && t.schema !== "main"))
  );
  if (!hasGroups) {
    filteredTables.forEach((t) => {
      tableList.appendChild(createSchemaTableItem(t, t.name, needle || undefined));
    });
    return;
  }

  const groups = new Map<string, SchemaTable[]>();
  for (const t of filteredTables) {
    const groupName =
      t.catalog === "temp"
        ? "attached"
        : t.catalog
          ? t.schema && t.schema !== "main"
            ? `${t.catalog}.${t.schema}`
            : t.catalog
          : t.schema ?? "main";
    if (!groups.has(groupName)) groups.set(groupName, []);
    groups.get(groupName)!.push(t);
  }

  for (const [groupName, tables] of groups) {
    const header = document.createElement("li");
    header.className = "tree-schema-header";
    header.textContent = groupName;
    header.title = `Schema: ${groupName}`;
    tableList.appendChild(header);
    for (const t of tables) {
      tableList.appendChild(
        createSchemaTableItem(t, t.tableName ?? t.name, needle || undefined)
      );
    }
  }
}

// ─── Table context menu ───

function showTableContextMenu(e: MouseEvent, tableName: string): void {
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = e.clientX + "px";
  menu.style.top = e.clientY + "px";

  const describeItem = document.createElement("button");
  describeItem.className = "dropdown-item";
  describeItem.textContent = "Describe";
  describeItem.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeContextMenu();
    clearHighlightTarget();
    showLoading();
    clearError();
    bridge.postMessage({ type: "describeTable", table: tableName });
  });

  const profileItem = document.createElement("button");
  profileItem.className = "dropdown-item";
  profileItem.textContent = "Profile";
  profileItem.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeContextMenu();
    clearHighlightTarget();
    showLoading();
    clearError();
    bridge.postMessage({ type: "summarize", table: tableName });
  });

  menu.appendChild(describeItem);
  menu.appendChild(profileItem);
  document.body.appendChild(menu);

  setTimeout(() => {
    const close = () => { closeContextMenu(); document.removeEventListener("click", close); };
    document.addEventListener("click", close);
  }, 0);
}

function closeContextMenu(): void {
  document.querySelectorAll(".context-menu").forEach((el) => el.remove());
}

function closeTransientPopovers(): void {
  closeContextMenu();
  historyDropdown.style.display = "none";
  actionsDropdown.style.display = "none";
}

window.addEventListener("blur", closeTransientPopovers);
window.addEventListener("resize", closeContextMenu);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) closeTransientPopovers();
});
document.addEventListener(
  "mousedown",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest(".context-menu")) return;
    closeContextMenu();
  },
  true
);
gridContainer.addEventListener("scroll", closeContextMenu, { passive: true });

// ─── Result rendering ───

function renderResult(result: QueryResultMsg): void {
  selAnchor = null;
  selFocus = null;
  isSelectingCells = false;
  isSelectingRows = false;
  touchedSelectionEls = [];

  currentColumns = result.columns ?? [];
  currentRows = result.rows ?? [];
  diffState = null;
  if (typeof result.pageSize === "number" && result.pageSize > 0) {
    currentPageSize = result.pageSize;
  }
  totalRows = result.totalRows ?? currentRows.length;
  currentTotalRowsEstimated = Boolean(result.totalRowsEstimated);
  currentHasMore = result.hasMore;
  lastResultTimeMs = result.timeMs;
  totalPages = totalRows >= 0
    ? Math.max(1, Math.ceil(totalRows / currentPageSize))
    : currentPage + 1 + (currentHasMore ? 1 : 0);
  currentPage = result.page ?? 0;
  currentResultId = result.resultId ?? null;
  currentResultTruncated = Boolean(result.truncated);
  truncatedCellSet = new Set(
    (result.truncatedCells ?? []).map(([r, c]) => `${r}:${c}`)
  );

  if (result.table) {
    currentTable = result.table;
    currentContextTable = result.table;
  } else {
    currentTable = null;
    sortColumn = null;
    currentContextTable = result.contextTable ?? null;
  }
  let sidebarTargetEl: Element | null = null;
  document.querySelectorAll(".tree-table").forEach((el) => {
    const tName = el.getAttribute("data-table");
    const isActive = Boolean(currentTable && tName === currentTable);
    const isContextActive = Boolean(
      !currentTable && currentContextTable && tName === currentContextTable
    );
    el.classList.toggle("active", isActive);
    el.classList.toggle("context-active", isContextActive);
    if (el instanceof HTMLElement) {
      if (isContextActive && tName) {
        el.title = `Showing query results from ${tName} — click to browse full table`;
      } else {
        el.removeAttribute("title");
      }
    }
    if (isActive || isContextActive) {
      sidebarTargetEl = el;
    }
  });
  if (sidebarTargetEl) {
    (sidebarTargetEl as HTMLElement).scrollIntoView({ block: "nearest" });
  }
  if (result.sortColumn !== undefined) {
    sortColumn = result.sortColumn || null;
  } else if (!result.table) {
    sortColumn = null;
  }
  if (result.sortDir) sortDir = result.sortDir as SortDir;
  if (result.executedSql) {
    editor.setValue(result.executedSql);
    editorDirty = !result.table;
    lastExecutedSql = result.executedSql;
  }
  if (result.exportSql) {
    lastExecutedSql = result.exportSql;
  }
  highlightRow = result.highlightRow ?? null;
  highlightColumn = result.highlightColumn ?? null;
  highlightFieldPath = result.highlightFieldPath ?? null;
  highlightSearch = result.highlightSearch ?? null;

  const canExport = result.canExport ?? Boolean(lastExecutedSql);
  currentCanExport = canExport;

  renderStatusBar();

  emptyState.style.display = "none";
  clearError();
  csvBtn.disabled = currentRows.length === 0;
  jsonBtn.disabled = currentRows.length === 0;
  profileBtn.disabled = !(currentTable ?? currentContextTable);
  exportCsvBtn.disabled = !canExport;
  exportParquetBtn.disabled = !canExport;
  exportJsonBtn.disabled = !canExport;

  // Show view toggle when we have data
  setViewControlsVisible(currentColumns.length > 0);

  if (activeView === "chart") {
    gridWrapper.style.display = "none";
    chartPanel.style.display = "flex";
    diffPanel.style.display = "none";
    populateChartControls();
    ensureChartData();
  } else if (activeView === "diff") {
    activeView = "table";
    tableViewBtn.classList.add("active");
    chartViewBtn.classList.remove("active");
    gridWrapper.style.display = "flex";
    chartPanel.style.display = "none";
    diffPanel.style.display = "none";
    renderGrid();
  } else {
    gridWrapper.style.display = "flex";
    chartPanel.style.display = "none";
    diffPanel.style.display = "none";
    renderGrid();
  }

  renderPagination();
}

function colWidthKey(colName: string): string {
  return `${currentTable ?? "__query__"}::${colName}`;
}

function updateGridTotalWidth(): void {
  let total = currentRowNumWidth;
  for (const w of currentColWidths) {
    total += w;
  }
  dataGrid.style.setProperty("--grid-cols-w", `${total}px`);
}

function renderGrid(): void {
  if (currentColumns.length === 0) {
    dataGrid.style.removeProperty("--grid-cols-w");
    dataGrid.innerHTML =
      '<tbody><tr><td style="padding:20px;color:var(--vscode-descriptionForeground)">Query returned no columns.</td></tr></tbody>';
    return;
  }

  const rowOffset = currentPage * currentPageSize;
  const maxRowNumDigits = String(
    rowOffset + Math.max(currentRows.length, 1)
  ).length;
  currentRowNumWidth = Math.max(48, maxRowNumDigits * 9 + 26);
  dataGrid.style.setProperty("--row-num-w", `${currentRowNumWidth}px`);
  gridContainer.style.setProperty("--row-num-w", `${currentRowNumWidth}px`);

  currentColWidths = currentColumns.map((col, i) => {
    const w = manualColWidths.get(colWidthKey(col.name)) ?? calcColWidth(col, i);
    dataGrid.style.setProperty(`--col-w-${i}`, `${w}px`);
    return w;
  });
  updateGridTotalWidth();

  let html = "<colgroup>";
  html += '<col style="width:var(--row-num-w)" />';
  currentColumns.forEach((_, i) => {
    html += `<col style="width:var(--col-w-${i})" />`;
  });
  html += '<col class="col-spacer-col" />';
  html += "</colgroup><thead><tr>";
  html += '<th class="row-num-header" title="Select all rows on page">#</th>';

  const canSort = Boolean(currentTable) || currentResultId !== null;
  const thTitle = canSort
    ? "Click to sort · Right-click for column actions"
    : "Right-click for column actions";
  currentColumns.forEach((col, i) => {
    const isSorted = canSort && sortColumn === col.name;
    const arrow = isSorted
      ? `<span class="sort-arrow">${sortDir === "ASC" ? "▲" : "▼"}</span>`
      : "";
    const sortClass = canSort ? " col-sortable" : "";
    const sortedClass = isSorted ? " col-sorted" : "";

    html += `<th class="${sortClass}${sortedClass}" data-col-idx="${i}" title="${thTitle}">`;
    html += `<div class="th-top"><span class="col-name">${esc(col.name)}</span>${arrow}</div>`;
    html += `<span class="col-type">${esc(col.type)}</span>`;
    html += `<div class="col-resizer" data-col="${i}"></div>`;
    html += "</th>";
  });
  html += '<th class="col-spacer" aria-hidden="true"></th>';
  html += "</tr></thead><tbody>";

  currentRows.forEach((row, ri) => {
    const isHighlightedRow = highlightRow !== null && ri === highlightRow;
    html += `<tr${isHighlightedRow ? ' class="row-highlight"' : ""}>`;
    html += `<td class="row-num" data-row="${ri}">${rowOffset + ri + 1}</td>`;
    (row as unknown[]).forEach((cell, ci) => {
      const dataAttrs = `data-row="${ri}" data-col="${ci}"`;
      const isHighlightedCol = isHighlightedCell(ri, ci);
      const hiClass = isHighlightedCol ? " cell-highlight" : "";
      const truncated = isCellTruncated(ri, ci);
      const truncClass = truncated ? " cell-truncated" : "";
      const truncTitle = truncated
        ? ' title="Truncated — double-click to inspect full value"'
        : "";
      if (cell === null || cell === undefined) {
        html += `<td class="cell-null cell-clickable${hiClass}" ${dataAttrs}>NULL</td>`;
      } else {
        const cls = getCellClass(cell, currentColumns[ci]);
        html += `<td class="${cls} cell-clickable${hiClass}${truncClass}" ${dataAttrs}${truncTitle}>${esc(String(cell))}</td>`;
      }
    });
    html += '<td class="col-spacer" aria-hidden="true"></td>';
    html += "</tr>";
  });
  html += "</tbody>";

  dataGrid.innerHTML = html;
  initColumnResize();
  initSortHeaders();
  initColumnHeaderContextMenu();
  initGridSelection();

  const highlightedCell = dataGrid.querySelector("td.cell-highlight");
  const highlightedRow = dataGrid.querySelector("tr.row-highlight");
  if (highlightedCell) {
    if (highlightRow === null) {
      gridContainer.scrollTop = 0;
    } else {
      highlightedCell.scrollIntoView({ block: "center", inline: "nearest" });
    }
    const cellEl = highlightedCell as HTMLElement;
    const visibleWidth = Math.max(0, gridContainer.clientWidth - currentRowNumWidth);
    const cellLeft = cellEl.offsetLeft;
    const cellWidth = cellEl.offsetWidth;
    if (cellWidth >= visibleWidth) {
      gridContainer.scrollLeft = Math.max(0, cellLeft - currentRowNumWidth - 8);
    } else {
      const centered =
        cellLeft - currentRowNumWidth - Math.floor((visibleWidth - cellWidth) / 2);
      gridContainer.scrollLeft = Math.max(0, centered);
    }
  } else if (highlightedRow) {
    highlightedRow.scrollIntoView({ block: "center" });
  } else {
    gridContainer.scrollTop = 0;
  }
}

function handleTableCountUpdated(msg: TableCountUpdatedMsg): void {
  hideLoading();
  if (msg.table === currentTable) {
    totalRows = msg.rowCount;
    currentTotalRowsEstimated = Boolean(msg.rowCountEstimated);
    totalPages = Math.max(1, Math.ceil(totalRows / currentPageSize));
    currentHasMore = (currentPage + 1) * currentPageSize < totalRows;
    renderStatusBar();
    renderPagination();
  }
}

function renderStatusBar(): void {
  const parts: string[] = [];
  if (lastResultTimeMs !== undefined) {
    parts.push(`<span class="status-item">${formatTime(lastResultTimeMs)}</span>`);
  }

  let rowSummary: string;
  if (currentTotalRowsEstimated && currentTable) {
    const countLabel =
      totalRows >= 0
        ? `~${totalRows.toLocaleString()} rows`
        : `${currentRows.length.toLocaleString()}${currentHasMore ? "+" : ""} rows`;
    rowSummary =
      `<span class="status-item" title="Estimated row count to avoid expensive COUNT(*) scans on large tables">` +
      `${countLabel} <button type="button" class="status-link-btn" id="exact-count-btn" title="Run SELECT COUNT(*) on this table">Exact count</button>` +
      `</span>`;
  } else {
    rowSummary = `<span class="status-item">${totalRows.toLocaleString()} row${totalRows !== 1 ? "s" : ""}</span>`;
  }
  parts.push(rowSummary);

  parts.push(
    `<span class="status-item">${currentColumns.length} col${currentColumns.length !== 1 ? "s" : ""}</span>`
  );
  if (!currentTable && currentContextTable) {
    parts.push(
      `<span class="status-item status-context">From <strong>${esc(currentContextTable)}</strong> <button type="button" class="status-link-btn" id="browse-context-table-btn" title="Browse all rows of ${esc(currentContextTable)}">Browse full table</button></span>`
    );
  }
  if (currentResultTruncated) {
    const sortUpgradeBtn =
      sortColumn && currentCanExport && currentResultId !== null
        ? ` <button type="button" class="status-link-btn" id="sort-full-sql-btn" title="Re-run the full query in DuckDB with ORDER BY to sort across all rows beyond the 10,000-row cap">Sort full query in SQL</button>`
        : "";
    parts.push(
      `<span class="status-item status-warning" title="Result reached the safety row cap; add a LIMIT/WHERE clause or export to file for full results">capped at ${totalRows.toLocaleString()} rows${sortUpgradeBtn}</span>`
    );
  }
  statusBar.innerHTML = parts.join('<span style="opacity:0.3">|</span>');

  if (currentTotalRowsEstimated && currentTable) {
    const tbl = currentTable;
    const rid = currentResultId ?? undefined;
    document.getElementById("exact-count-btn")?.addEventListener("click", () => {
      showLoading();
      bridge.postMessage({ type: "countTableRows", table: tbl, resultId: rid });
    });
  }
  if (!currentTable && currentContextTable) {
    const ctxTable = currentContextTable;
    document
      .getElementById("browse-context-table-btn")
      ?.addEventListener("click", () => selectTable(ctxTable));
  }
  if (currentResultTruncated && sortColumn && currentCanExport && currentResultId !== null) {
    const rid = currentResultId;
    const col = sortColumn;
    const dir = sortDir;
    document
      .getElementById("sort-full-sql-btn")
      ?.addEventListener("click", () => {
        clearHighlightTarget();
        showLoading();
        bridge.postMessage({
          type: "sortQueryResult",
          resultId: rid,
          sortColumn: col,
          sortDir: dir,
          wrapInSql: true,
        });
      });
  }
}

function shouldShowPagination(): boolean {
  if (activeView === "diff" && diffState) {
    const pages = Math.max(1, Math.ceil(diffState.totalRows / diffState.pageSize));
    return pages > 1 || diffState.totalRows > PAGE_SIZE_OPTIONS[0];
  }
  const canPaginate = Boolean(currentTable) || currentResultId !== null;
  return (
    activeView === "table" &&
    canPaginate &&
    (totalPages > 1 ||
      totalRows > PAGE_SIZE_OPTIONS[0] ||
      Boolean(currentHasMore) ||
      currentPage > 0)
  );
}

function renderPagination(): void {
  if (!shouldShowPagination()) {
    pagination.style.display = "none";
    return;
  }
  const isDiff = activeView === "diff" && diffState !== null;
  const viewPageSize = isDiff ? diffState!.pageSize : currentPageSize;
  const viewTotalRows = isDiff ? diffState!.totalRows : totalRows;
  const unknownTotal = !isDiff && viewTotalRows < 0;
  const isEstimated = !isDiff && currentTotalRowsEstimated;
  const viewTotalPages = unknownTotal
    ? (isDiff ? 1 : currentPage + 1 + (currentHasMore ? 1 : 0))
    : Math.max(1, Math.ceil(viewTotalRows / viewPageSize));
  const viewPage = unknownTotal
    ? Math.max(0, currentPage)
    : Math.max(0, Math.min(isDiff ? diffState!.page : currentPage, viewTotalPages - 1));

  pagination.style.display = "flex";

  let infoText: string;
  if (unknownTotal) {
    const start = currentRows.length > 0 ? viewPage * viewPageSize + 1 : 0;
    const end = viewPage * viewPageSize + currentRows.length;
    infoText = `Rows ${start.toLocaleString()} – ${end.toLocaleString()}${currentHasMore ? "+" : ""}`;
  } else {
    const start = viewTotalRows === 0 ? 0 : viewPage * viewPageSize + 1;
    const end = Math.min((viewPage + 1) * viewPageSize, viewTotalRows);
    const totalLabel = isEstimated ? `~${viewTotalRows.toLocaleString()}` : viewTotalRows.toLocaleString();
    infoText = `Rows ${start.toLocaleString()} – ${end.toLocaleString()} of ${totalLabel}`;
  }

  const nextDisabled = !isDiff && isEstimated && currentHasMore !== undefined
    ? !currentHasMore
    : viewPage >= viewTotalPages - 1;
  const lastDisabled = (!isDiff && isEstimated) || viewPage >= viewTotalPages - 1;
  const lastTitle = !isDiff && isEstimated
    ? "Run Exact count to jump to the last page"
    : "Last page";

  const pageIndicatorHtml = unknownTotal
    ? `<span class="page-indicator">Page <input type="number" class="page-jump-input" id="page-jump-input" min="1" value="${viewPage + 1}" title="Jump to page"></span>`
    : `<span class="page-indicator">Page <input type="number" class="page-jump-input" id="page-jump-input" min="1" max="${viewTotalPages}" value="${viewPage + 1}" title="Jump to page"> of ${isEstimated ? `~${viewTotalPages.toLocaleString()}` : viewTotalPages.toLocaleString()}</span>`;

  const sizeOptions = PAGE_SIZE_OPTIONS.map(
    (sz) =>
      `<option value="${sz}"${sz === viewPageSize ? " selected" : ""}>${sz} / page</option>`
  ).join("");

  pagination.innerHTML =
    `<span class="pagination-info">${infoText}</span>` +
    `<div class="pagination-controls">` +
    `<select class="page-size-select" id="page-size-select" title="Rows per page">${sizeOptions}</select>` +
    `<button class="page-btn" id="first-btn" title="First page"${viewPage === 0 ? " disabled" : ""}>⟪</button>` +
    `<button class="page-btn" id="prev-btn"${viewPage === 0 ? " disabled" : ""}>← Prev</button>` +
    pageIndicatorHtml +
    `<button class="page-btn" id="next-btn"${nextDisabled ? " disabled" : ""}>Next →</button>` +
    `<button class="page-btn" id="last-btn" title="${lastTitle}"${lastDisabled ? " disabled" : ""}>⟫</button>` +
    `</div>`;

  const requestPage = (targetPage: number, targetSize = viewPageSize) => {
    if (isDiff && diffState) {
      showLoading();
      bridge.postMessage({
        type: "getDiffPage",
        page: targetPage,
        pageSize: targetSize,
        onlyChanges: diffState.onlyChanges,
      });
      return;
    }
    currentPage = targetPage;
    currentPageSize = targetSize;
    clearHighlightTarget();
    showLoading();
    if (currentTable) {
      bridge.postMessage({
        type: "selectTable",
        table: currentTable,
        page: currentPage,
        pageSize: currentPageSize,
        sortColumn,
        sortDir,
      });
    } else if (currentResultId !== null) {
      bridge.postMessage({
        type: "getQueryPage",
        resultId: currentResultId,
        page: currentPage,
        pageSize: currentPageSize,
      });
    }
  };

  $("first-btn")?.addEventListener("click", () => {
    if (viewPage > 0) requestPage(0);
  });
  $("prev-btn")?.addEventListener("click", () => {
    if (viewPage > 0) requestPage(viewPage - 1);
  });
  $("next-btn")?.addEventListener("click", () => {
    if (!nextDisabled) requestPage(viewPage + 1);
  });
  $("last-btn")?.addEventListener("click", () => {
    if (!lastDisabled && viewPage < viewTotalPages - 1) requestPage(viewTotalPages - 1);
  });

  const pageSizeSelect = $("page-size-select") as HTMLSelectElement | null;
  pageSizeSelect?.addEventListener("change", () => {
    const nextSize = parseInt(pageSizeSelect.value, 10);
    if (!Number.isFinite(nextSize) || nextSize <= 0) return;
    currentPageSize = nextSize;
    if (!isDiff && currentTable && !editorDirty) {
      const quoted = quoteTableSql(currentTable);
      const orderClause = sortColumn
        ? ` ORDER BY ${quoteIdentSql(sortColumn)} ${sortDir}`
        : "";
      editor.setValue(`SELECT * FROM ${quoted}${orderClause} LIMIT ${currentPageSize}`);
    }
    requestPage(0, nextSize);
  });

  const jumpInput = $("page-jump-input") as HTMLInputElement | null;
  const commitJump = () => {
    if (!jumpInput) return;
    const raw = parseInt(jumpInput.value, 10);
    if (!Number.isFinite(raw)) {
      jumpInput.value = String(viewPage + 1);
      return;
    }
    const targetPage = unknownTotal
      ? Math.max(0, raw - 1)
      : Math.max(0, Math.min(viewTotalPages - 1, raw - 1));
    if (targetPage !== viewPage) {
      requestPage(targetPage);
    } else {
      jumpInput.value = String(viewPage + 1);
    }
  };
  jumpInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitJump();
    }
  });
  jumpInput?.addEventListener("blur", commitJump);
}

// ─── Column sorting ───

function applyColumnSort(colName: string, nextDir: SortDir | null): void {
  if (!currentTable && currentResultId === null) return;
  sortColumn = nextDir ? colName : null;
  sortDir = nextDir ?? "ASC";
  currentPage = 0;
  clearHighlightTarget();
  showLoading();

  if (currentTable) {
    const quoted = quoteTableSql(currentTable);
    const orderClause = sortColumn
      ? ` ORDER BY ${quoteIdentSql(sortColumn)} ${sortDir}`
      : "";
    lastExecutedSql = `SELECT * FROM ${quoted}${orderClause}`;
    if (!editorDirty) {
      editor.setValue(`SELECT * FROM ${quoted}${orderClause} LIMIT ${currentPageSize}`);
    }
    bridge.postMessage({
      type: "selectTable",
      table: currentTable,
      page: 0,
      pageSize: currentPageSize,
      sortColumn,
      sortDir,
    });
  } else if (currentResultId !== null) {
    bridge.postMessage({
      type: "sortQueryResult",
      resultId: currentResultId,
      sortColumn,
      sortDir,
    });
  }
}

function initSortHeaders(): void {
  if (!currentTable && currentResultId === null) return;
  dataGrid.querySelectorAll("th.col-sortable").forEach((th) => {
    th.addEventListener("click", (e) => {
      if (justResizedColumn) return;
      const target = e.target as HTMLElement;
      if (target.closest(".col-resizer")) {
        return;
      }

      const idx = parseInt(th.getAttribute("data-col-idx") ?? "0", 10);
      const colName = currentColumns[idx]?.name;
      if (!colName) return;

      let nextDir: SortDir | null;
      if (sortColumn === colName) {
        nextDir = sortDir === "ASC" ? "DESC" : null;
      } else {
        nextDir = "ASC";
      }
      applyColumnSort(colName, nextDir);
    });
  });
}

// ─── Cell preview & context menu ───

function canSearchCell(col: ColumnInfo | undefined, value: unknown): boolean {
  return (
    hasDripGrep &&
    Boolean(col?.name) &&
    col!.name !== "_row" &&
    value !== null &&
    value !== undefined
  );
}

function isCellTruncated(ri: number, ci: number): boolean {
  return truncatedCellSet.has(`${ri}:${ci}`);
}

function renderCellPreviewContent(
  rawValue: string | null,
  useHighlight: boolean
): void {
  const rendered = renderCellInspectHtml(
    rawValue,
    useHighlight
      ? {
          fieldPath: highlightFieldPath ?? undefined,
          search: highlightSearch ?? undefined,
        }
      : undefined
  );
  cellPreviewBody.innerHTML = rendered.html;

  const badgeParts: string[] = [];
  if (useHighlight && highlightFieldPath && rendered.fieldMatchCount > 0) {
    badgeParts.push(highlightFieldPath);
  }
  if (useHighlight && rendered.searchMatchCount > 0) {
    badgeParts.push(
      `${rendered.searchMatchCount} match${rendered.searchMatchCount === 1 ? "" : "es"}`
    );
  }
  if (badgeParts.length > 0) {
    cellPreviewBadge.textContent = badgeParts.join(" · ");
    cellPreviewBadge.style.display = "";
  } else {
    cellPreviewBadge.textContent = "";
    cellPreviewBadge.style.display = "none";
  }

  if (useHighlight) {
    const primaryHit = cellPreviewBody.querySelector(
      '[data-primary-hit="true"], .inspect-search-hit, .inspect-field-hit'
    );
    if (primaryHit instanceof HTMLElement) {
      primaryHit.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }
}

function closeCellPreview(): void {
  cellPreview.style.display = "none";
  if (pendingCellRequest?.action === "preview") {
    pendingCellRequest = null;
  }
}

function handleCellValueResponse(msg: CellValueMsg): void {
  const req = pendingCellRequest;
  if (
    !req ||
    req.resultId !== msg.resultId ||
    req.row !== msg.row ||
    req.col !== msg.col
  ) {
    return;
  }
  pendingCellRequest = null;
  const rawValue = msg.value;

  if (req.action === "preview") {
    if (cellPreview.style.display === "none") return;
    const col = currentColumns[req.col];
    cellPreviewTitle.textContent = col ? `${col.name} (${col.type})` : "";
    previewColumn = col?.name ?? null;
    previewRawValue = rawValue;
    if (col && rawValue !== null && canSearchCell(col, rawValue)) {
      cellPreviewSearchBtn.style.display = "";
      cellPreviewSearchBtn.title = `Search ${col.name}:${rawValue} in DripGrep`;
    } else {
      cellPreviewSearchBtn.style.display = "none";
    }
    renderCellPreviewContent(rawValue, isHighlightedCell(req.row, req.col));
    return;
  }

  if (req.action === "copy") {
    void navigator.clipboard.writeText(rawValue ?? "NULL");
    return;
  }

  if (req.action === "copyPair") {
    if (rawValue !== null) {
      void navigator.clipboard.writeText(`${req.columnName}:${rawValue}`);
    }
    return;
  }

  if (req.action === "search" && rawValue !== null) {
    bridge.postMessage({
      type: "searchInDripGrep",
      column: req.columnName,
      value: rawValue,
    });
  }
}

function openCellPreview(ri: number, ci: number): void {
  const value = currentRows[ri]?.[ci];
  const col = currentColumns[ci];
  const truncated = isCellTruncated(ri, ci) && currentResultId !== null;

  cellPreviewTitle.textContent = col
    ? truncated
      ? `${col.name} (${col.type}) — loading full value…`
      : `${col.name} (${col.type})`
    : truncated
      ? "Loading full value…"
      : "";

  const isNull = value === null || value === undefined;
  const rawValue = isNull ? null : String(value);
  previewColumn = col?.name ?? null;
  previewRawValue = rawValue;

  if (canSearchCell(col, value) && col && rawValue !== null) {
    cellPreviewSearchBtn.style.display = "";
    cellPreviewSearchBtn.title = `Search ${col.name}:${rawValue} in DripGrep`;
  } else {
    cellPreviewSearchBtn.style.display = "none";
  }

  cellPreview.style.display = "flex";
  renderCellPreviewContent(rawValue, isHighlightedCell(ri, ci));
  ($("cell-preview-close") as HTMLElement).focus();

  if (truncated && currentResultId !== null) {
    pendingCellRequest = {
      resultId: currentResultId,
      row: ri,
      col: ci,
      columnName: col?.name ?? "",
      action: "preview",
    };
    bridge.postMessage({
      type: "getCellValue",
      resultId: currentResultId,
      row: ri,
      col: ci,
    });
  }
}

function buildQueryFromClause(): string | null {
  if (currentTable) {
    return quoteTableSql(currentTable);
  }
  if (!lastExecutedSql) return null;
  const clean = normalizeSqlForCopy(lastExecutedSql);
  if (!clean) return null;
  const stripped = clean
    .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    .trimStart();
  if (!/^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i.test(stripped)) {
    return null;
  }
  return `(\n${clean}\n) AS _q`;
}

function addContextMenuItem(
  menu: HTMLElement,
  label: string,
  onClick: () => void,
  title?: string
): void {
  const item = document.createElement("button");
  item.className = "dropdown-item";
  item.textContent = label;
  if (title) item.title = title;
  item.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeContextMenu();
    onClick();
  });
  menu.appendChild(item);
}

function addContextMenuSeparator(menu: HTMLElement): void {
  const sep = document.createElement("div");
  sep.className = "dropdown-separator";
  menu.appendChild(sep);
}

function showColumnContextMenu(
  pos: { x: number; y: number },
  colName: string,
  colIdx?: number
): void {
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  const qCol = quoteIdentSql(colName);

  if (colIdx !== undefined) {
    const isSortedCol = sortColumn === colName;
    addContextMenuItem(
      menu,
      `${isSortedCol && sortDir === "ASC" ? "✓ " : ""}Sort ascending`,
      () => applyColumnSort(colName, "ASC")
    );
    addContextMenuItem(
      menu,
      `${isSortedCol && sortDir === "DESC" ? "✓ " : ""}Sort descending`,
      () => applyColumnSort(colName, "DESC")
    );
    if (isSortedCol) {
      addContextMenuItem(menu, "Clear sort", () =>
        applyColumnSort(colName, null)
      );
    }

    const fromClause = buildQueryFromClause();
    if (fromClause) {
      addContextMenuSeparator(menu);
      addContextMenuItem(menu, "Value counts (GROUP BY)", () => {
        editor.setValue(
          `SELECT ${qCol}, COUNT(*) AS count\nFROM ${fromClause}\nGROUP BY ${qCol}\nORDER BY count DESC`
        );
        editorDirty = true;
        runQuery();
      });
      addContextMenuItem(menu, "Filter: Exclude NULLs", () => {
        editor.setValue(`SELECT *\nFROM ${fromClause}\nWHERE ${qCol} IS NOT NULL`);
        editorDirty = true;
        runQuery();
      });
      addContextMenuItem(menu, "Filter: Only NULLs", () => {
        editor.setValue(`SELECT *\nFROM ${fromClause}\nWHERE ${qCol} IS NULL`);
        editorDirty = true;
        runQuery();
      });
      const colType = currentColumns[colIdx]?.type ?? "";
      addContextMenuItem(menu, "Filter by value…", () => {
        if (isNumericColumnType(colType)) {
          const sql = `SELECT *\nFROM ${fromClause}\nWHERE ${qCol} = `;
          editor.setValue(sql, sql.length);
        } else {
          const sql = `SELECT *\nFROM ${fromClause}\nWHERE ${qCol} = ''`;
          editor.setValue(sql, sql.length - 1);
        }
        editorDirty = true;
        editor.focus();
      });
    }

    addContextMenuSeparator(menu);
    addContextMenuItem(menu, "Copy column values (page)", () => {
      bridge.postMessage({
        type: "copyColumn",
        resultId: currentResultId ?? undefined,
        col: colIdx,
        unique: false,
      });
    });
    addContextMenuItem(menu, "Copy unique values (page)", () => {
      bridge.postMessage({
        type: "copyColumn",
        resultId: currentResultId ?? undefined,
        col: colIdx,
        unique: true,
      });
    });
    addContextMenuSeparator(menu);
  }

  addContextMenuItem(menu, `Insert ${qCol} in editor`, () => {
    editor.insertAtCursor(qCol);
  });
  addContextMenuItem(menu, "Copy column name", () => {
    void navigator.clipboard.writeText(colName);
  });

  if (hasDripGrep) {
    addContextMenuSeparator(menu);
    const preview = colName.length > 28 ? colName.slice(0, 28) + "…" : colName;
    addContextMenuItem(
      menu,
      `Search column ${preview} in DripGrep`,
      () => {
        bridge.postMessage({
          type: "searchColumnInDripGrep",
          column: colName,
        });
      },
      `Search schema for column "${colName}" across workspace datasets in DripGrep`
    );
  }

  menu.style.left = "0px";
  menu.style.top = "0px";
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(pos.x, window.innerWidth - rect.width - 8));
  const top = Math.max(4, Math.min(pos.y, window.innerHeight - rect.height - 8));
  menu.style.left = left + "px";
  menu.style.top = top + "px";

  setTimeout(() => {
    const close = () => {
      closeContextMenu();
      document.removeEventListener("click", close);
    };
    document.addEventListener("click", close);
  }, 0);
}

function initColumnHeaderContextMenu(): void {
  dataGrid.querySelectorAll("th[data-col-idx]").forEach((th) => {
    th.addEventListener("contextmenu", (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains("col-resizer")) return;
      const me = e as MouseEvent;
      me.preventDefault();
      me.stopPropagation();
      const idx = parseInt(th.getAttribute("data-col-idx") ?? "-1", 10);
      const colName = currentColumns[idx]?.name;
      if (!colName) return;
      showColumnContextMenu({ x: me.clientX, y: me.clientY }, colName, idx);
    });
  });
}

function getSelectionRange(): CellRange | null {
  if (!selAnchor || !selFocus) return null;
  if (currentRows.length === 0 || currentColumns.length === 0) return null;
  const maxR = currentRows.length - 1;
  const maxC = currentColumns.length - 1;
  return {
    minRow: Math.max(0, Math.min(selAnchor.row, selFocus.row, maxR)),
    maxRow: Math.max(0, Math.min(Math.max(selAnchor.row, selFocus.row), maxR)),
    minCol: Math.max(0, Math.min(selAnchor.col, selFocus.col, maxC)),
    maxCol: Math.max(0, Math.min(Math.max(selAnchor.col, selFocus.col), maxC)),
  };
}

function isCellInSelection(ri: number, ci: number): boolean {
  const range = getSelectionRange();
  if (!range) return false;
  return (
    ri >= range.minRow &&
    ri <= range.maxRow &&
    ci >= range.minCol &&
    ci <= range.maxCol
  );
}

function clearCellSelection(): void {
  selAnchor = null;
  selFocus = null;
  isSelectingCells = false;
  isSelectingRows = false;
  applySelectionVisuals();
}

function updateSelectionStatusBar(range: CellRange | null): void {
  statusBar
    .querySelectorAll(".status-selection-sep, .status-selection")
    .forEach((el) => el.remove());
  if (!range) return;

  const stats = computeSelectionStats(currentRows, currentColumns, range);
  if (stats.cellCount <= 1) return;

  const fmt = (n: number) =>
    n.toLocaleString(undefined, { maximumFractionDigits: 4 });

  const noticeSep = statusBar.querySelector(".status-notice-sep");
  const sep = document.createElement("span");
  sep.className = "status-selection-sep";
  sep.style.opacity = "0.3";
  sep.textContent = "|";

  const item = document.createElement("span");
  item.className = "status-item status-selection";
  if (stats.numericCount > 0) {
    item.textContent = `Selected: ${stats.cellCount.toLocaleString()} cells · Sum: ${fmt(stats.sum)} · Avg: ${fmt(stats.avg)}`;
    item.title = `Non-null: ${stats.nonNullCount.toLocaleString()} | Numeric: ${stats.numericCount.toLocaleString()} | Min: ${fmt(stats.min)} | Max: ${fmt(stats.max)}`;
  } else {
    item.textContent =
      stats.nonNullCount !== stats.cellCount
        ? `Selected: ${stats.cellCount.toLocaleString()} cells (${stats.nonNullCount.toLocaleString()} non-null)`
        : `Selected: ${stats.cellCount.toLocaleString()} cells`;
  }

  if (noticeSep) {
    statusBar.insertBefore(sep, noticeSep);
    statusBar.insertBefore(item, noticeSep);
  } else {
    statusBar.appendChild(sep);
    statusBar.appendChild(item);
  }
}

function applySelectionVisuals(): void {
  for (const el of touchedSelectionEls) {
    el.classList.remove(
      "cell-selected",
      "cell-active",
      "cell-sel-top",
      "cell-sel-bottom",
      "cell-sel-left",
      "cell-sel-right",
      "row-num-selected",
      "col-header-selected"
    );
  }
  touchedSelectionEls = [];

  const range = getSelectionRange();
  if (!range) {
    updateSelectionStatusBar(null);
    return;
  }

  const tbody = dataGrid.querySelector("tbody");
  const theadRow = dataGrid.querySelector("thead tr") as HTMLTableRowElement | null;
  if (!tbody) {
    updateSelectionStatusBar(null);
    return;
  }

  for (let r = range.minRow; r <= range.maxRow; r++) {
    const tr = tbody.rows[r];
    if (!tr) continue;
    const rowNumTd = tr.cells[0];
    if (rowNumTd) {
      rowNumTd.classList.add("row-num-selected");
      touchedSelectionEls.push(rowNumTd);
    }
    for (let c = range.minCol; c <= range.maxCol; c++) {
      const td = tr.cells[c + 1];
      if (!td) continue;
      td.classList.add("cell-selected");
      if (r === range.minRow) td.classList.add("cell-sel-top");
      if (r === range.maxRow) td.classList.add("cell-sel-bottom");
      if (c === range.minCol) td.classList.add("cell-sel-left");
      if (c === range.maxCol) td.classList.add("cell-sel-right");
      if (selFocus && r === selFocus.row && c === selFocus.col) {
        td.classList.add("cell-active");
      }
      touchedSelectionEls.push(td);
    }
  }

  if (theadRow) {
    for (let c = range.minCol; c <= range.maxCol; c++) {
      const th = theadRow.cells[c + 1];
      if (th) {
        th.classList.add("col-header-selected");
        touchedSelectionEls.push(th);
      }
    }
  }

  updateSelectionStatusBar(range);
}

function copySelectedRange(includeHeaders = false): void {
  const range = getSelectionRange();
  if (!range) return;
  bridge.postMessage({
    type: "copyRange",
    resultId: currentResultId ?? undefined,
    range,
    includeHeaders,
  });
}

function showCellContextMenu(e: MouseEvent, ri: number, ci: number): void {
  closeContextMenu();
  const value = currentRows[ri]?.[ci];
  const col = currentColumns[ci];
  const isNull = value === null || value === undefined;
  const rawValue = isNull ? "NULL" : String(value);
  const truncated = isCellTruncated(ri, ci) && currentResultId !== null;

  const menu = document.createElement("div");
  menu.className = "context-menu";

  const range = getSelectionRange();
  const hasMultiSelection = Boolean(
    range &&
      (range.maxRow > range.minRow || range.maxCol > range.minCol) &&
      isCellInSelection(ri, ci)
  );
  if (hasMultiSelection) {
    addContextMenuItem(menu, "Copy selection as TSV", () => {
      copySelectedRange(false);
    });
    addContextMenuItem(menu, "Copy selection with headers (TSV)", () => {
      copySelectedRange(true);
    });
    addContextMenuSeparator(menu);
  }

  const copyValItem = document.createElement("button");
  copyValItem.className = "dropdown-item";
  copyValItem.textContent = "Copy value";
  copyValItem.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeContextMenu();
    if (truncated && currentResultId !== null) {
      pendingCellRequest = {
        resultId: currentResultId,
        row: ri,
        col: ci,
        columnName: col?.name ?? "",
        action: "copy",
      };
      bridge.postMessage({
        type: "getCellValue",
        resultId: currentResultId,
        row: ri,
        col: ci,
      });
    } else {
      void navigator.clipboard.writeText(rawValue);
    }
  });
  menu.appendChild(copyValItem);

  if (col?.name && !isNull) {
    const copyPairItem = document.createElement("button");
    copyPairItem.className = "dropdown-item";
    copyPairItem.textContent = "Copy column:value";
    copyPairItem.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeContextMenu();
      if (truncated && currentResultId !== null) {
        pendingCellRequest = {
          resultId: currentResultId,
          row: ri,
          col: ci,
          columnName: col.name,
          action: "copyPair",
        };
        bridge.postMessage({
          type: "getCellValue",
          resultId: currentResultId,
          row: ri,
          col: ci,
        });
      } else {
        void navigator.clipboard.writeText(`${col.name}:${rawValue}`);
      }
    });
    menu.appendChild(copyPairItem);
  }

  const inspectItem = document.createElement("button");
  inspectItem.className = "dropdown-item";
  inspectItem.textContent = "Inspect value";
  inspectItem.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeContextMenu();
    openCellPreview(ri, ci);
  });
  menu.appendChild(inspectItem);

  if (hasDripGrep && col?.name) {
    const sep = document.createElement("div");
    sep.className = "dropdown-separator";
    menu.appendChild(sep);

    if (canSearchCell(col, value)) {
      const preview =
        rawValue.length > 24 ? rawValue.slice(0, 24) + "…" : rawValue;
      const searchItem = document.createElement("button");
      searchItem.className = "dropdown-item";
      searchItem.textContent = `Search ${col.name}:${preview} in DripGrep`;
      searchItem.title = `Search ${col.name}:${rawValue} across workspace datasets in DripGrep`;
      searchItem.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        if (truncated && currentResultId !== null) {
          pendingCellRequest = {
            resultId: currentResultId,
            row: ri,
            col: ci,
            columnName: col.name,
            action: "search",
          };
          bridge.postMessage({
            type: "getCellValue",
            resultId: currentResultId,
            row: ri,
            col: ci,
          });
        } else {
          bridge.postMessage({
            type: "searchInDripGrep",
            column: col.name,
            value: rawValue,
          });
        }
      });
      menu.appendChild(searchItem);
    }

    const colPreview =
      col.name.length > 24 ? col.name.slice(0, 24) + "…" : col.name;
    const schemaItem = document.createElement("button");
    schemaItem.className = "dropdown-item";
    schemaItem.textContent = `Search column ${colPreview} in DripGrep`;
    schemaItem.title = `Search schema for column "${col.name}" across workspace datasets in DripGrep`;
    schemaItem.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeContextMenu();
      bridge.postMessage({
        type: "searchColumnInDripGrep",
        column: col.name,
      });
    });
    menu.appendChild(schemaItem);
  }

  menu.style.left = "0px";
  menu.style.top = "0px";
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left =
    Math.max(4, Math.min(e.clientX, window.innerWidth - rect.width - 8)) + "px";
  menu.style.top =
    Math.max(4, Math.min(e.clientY, window.innerHeight - rect.height - 8)) + "px";

  setTimeout(() => {
    const close = () => {
      closeContextMenu();
      document.removeEventListener("click", close);
    };
    document.addEventListener("click", close);
  }, 0);
}

function initGridSelection(): void {
  const tbody = dataGrid.querySelector("tbody");
  if (!tbody) return;

  const cornerHeader = dataGrid.querySelector("th.row-num-header");
  cornerHeader?.addEventListener("click", () => {
    if (currentRows.length === 0 || currentColumns.length === 0) return;
    closeContextMenu();
    historyDropdown.style.display = "none";
    actionsDropdown.style.display = "none";
    gridContainer.focus({ preventScroll: true });
    selAnchor = { row: 0, col: 0 };
    selFocus = {
      row: currentRows.length - 1,
      col: currentColumns.length - 1,
    };
    applySelectionVisuals();
  });

  tbody.addEventListener("mousedown", (e) => {
    const me = e as MouseEvent;
    if (me.button !== 0) return;
    closeContextMenu();
    historyDropdown.style.display = "none";
    actionsDropdown.style.display = "none";

    const td = (me.target as HTMLElement).closest(
      ".cell-clickable"
    ) as HTMLElement | null;
    if (td) {
      me.preventDefault();
      gridContainer.focus({ preventScroll: true });
      const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
      const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
      if (me.shiftKey && selAnchor) {
        selFocus = { row: ri, col: ci };
      } else {
        selAnchor = { row: ri, col: ci };
        selFocus = { row: ri, col: ci };
      }
      isSelectingCells = true;
      isSelectingRows = false;
      applySelectionVisuals();
      return;
    }

    const rowNumTd = (me.target as HTMLElement).closest(
      "td.row-num"
    ) as HTMLElement | null;
    if (rowNumTd && currentColumns.length > 0) {
      me.preventDefault();
      gridContainer.focus({ preventScroll: true });
      const ri = parseInt(rowNumTd.getAttribute("data-row") ?? "0", 10);
      const maxCol = currentColumns.length - 1;
      if (me.shiftKey && selAnchor) {
        selAnchor = { row: selAnchor.row, col: 0 };
        selFocus = { row: ri, col: maxCol };
      } else {
        selAnchor = { row: ri, col: 0 };
        selFocus = { row: ri, col: maxCol };
      }
      isSelectingRows = true;
      isSelectingCells = false;
      applySelectionVisuals();
    }
  });

  tbody.addEventListener("mouseover", (e) => {
    if (!isSelectingCells && !isSelectingRows) return;
    if (isSelectingCells) {
      const td = (e.target as HTMLElement).closest(
        ".cell-clickable"
      ) as HTMLElement | null;
      if (!td) return;
      const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
      const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
      if (!selFocus || selFocus.row !== ri || selFocus.col !== ci) {
        selFocus = { row: ri, col: ci };
        applySelectionVisuals();
      }
      return;
    }

    if (isSelectingRows && currentColumns.length > 0) {
      const target = (e.target as HTMLElement).closest(
        "td.row-num, td.cell-clickable"
      ) as HTMLElement | null;
      if (!target) return;
      const ri = parseInt(target.getAttribute("data-row") ?? "0", 10);
      const maxCol = currentColumns.length - 1;
      if (!selFocus || selFocus.row !== ri || selFocus.col !== maxCol) {
        selFocus = { row: ri, col: maxCol };
        applySelectionVisuals();
      }
    }
  });

  tbody.addEventListener("dblclick", (e) => {
    const td = (e.target as HTMLElement).closest(
      ".cell-clickable"
    ) as HTMLElement | null;
    if (!td) return;
    const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
    const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
    openCellPreview(ri, ci);
  });

  tbody.addEventListener("contextmenu", (e) => {
    const me = e as MouseEvent;
    const td = (me.target as HTMLElement).closest(
      ".cell-clickable"
    ) as HTMLElement | null;
    if (!td) return;
    me.preventDefault();
    me.stopPropagation();
    const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
    const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
    if (!isCellInSelection(ri, ci)) {
      selAnchor = { row: ri, col: ci };
      selFocus = { row: ri, col: ci };
      applySelectionVisuals();
    }
    showCellContextMenu(me, ri, ci);
  });
}

// ─── Export ───

function copyAsCsv(): void {
  if (!currentColumns.length || !currentRows.length) return;
  bridge.postMessage({
    type: "copyPage",
    resultId: currentResultId ?? undefined,
    format: "csv",
  });
}

function copyAsJson(): void {
  if (!currentColumns.length || !currentRows.length) return;
  bridge.postMessage({
    type: "copyPage",
    resultId: currentResultId ?? undefined,
    format: "json",
  });
}

// ─── Query history ───

function renderHistory(history: string[]): void {
  historyDropdown.innerHTML = "";
  if (history.length === 0) {
    historyDropdown.innerHTML = '<div class="history-empty">No queries yet</div>';
  } else {
    history.forEach((sql) => {
      const item = document.createElement("div");
      item.className = "history-item";
      item.textContent = sql.length > 100 ? sql.substring(0, 100) + "..." : sql;
      item.title = sql;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        editor.setValue(sql);
        editorDirty = true;
        editor.focus();
        historyDropdown.style.display = "none";
      });
      historyDropdown.appendChild(item);
    });
  }
  historyDropdown.style.display = "block";
}

// ─── Column resize ───

function fitColWidth(col: ColumnInfo, colIdx: number): number {
  return computeColWidth(col, colIdx, 720);
}

function initColumnResize(): void {
  dataGrid.querySelectorAll(".col-resizer").forEach((resizer) => {
    resizer.addEventListener("mousedown", (e: Event) => {
      const me = e as MouseEvent;
      me.preventDefault();
      me.stopPropagation();
      const th = (resizer as HTMLElement).parentElement!;
      const colIdx = th.getAttribute("data-col-idx");
      const parsedIdx = colIdx !== null ? parseInt(colIdx, 10) : -1;
      const colName = parsedIdx >= 0 ? currentColumns[parsedIdx]?.name : undefined;
      const startX = me.pageX;
      const startWidth = th.offsetWidth;
      justResizedColumn = true;
      (resizer as HTMLElement).classList.add("active");

      function onMove(ev: MouseEvent): void {
        const newWidth = Math.max(50, startWidth + (ev.pageX - startX));
        if (colIdx !== null && parsedIdx >= 0) {
          dataGrid.style.setProperty(`--col-w-${colIdx}`, `${newWidth}px`);
          currentColWidths[parsedIdx] = newWidth;
          updateGridTotalWidth();
          if (colName) {
            manualColWidths.set(colWidthKey(colName), newWidth);
          }
        } else {
          th.style.width = newWidth + "px";
          th.style.minWidth = newWidth + "px";
          th.style.maxWidth = newWidth + "px";
        }
      }
      function onUp(): void {
        (resizer as HTMLElement).classList.remove("active");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        setTimeout(() => {
          justResizedColumn = false;
        }, 0);
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    resizer.addEventListener("dblclick", (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      const th = (resizer as HTMLElement).parentElement!;
      const colIdxAttr = th.getAttribute("data-col-idx");
      const idx = colIdxAttr !== null ? parseInt(colIdxAttr, 10) : -1;
      const col = idx >= 0 ? currentColumns[idx] : undefined;
      if (!col || colIdxAttr === null) return;
      const fitted = fitColWidth(col, idx);
      dataGrid.style.setProperty(`--col-w-${colIdxAttr}`, `${fitted}px`);
      currentColWidths[idx] = fitted;
      updateGridTotalWidth();
      manualColWidths.set(colWidthKey(col.name), fitted);
    });
  });
}

// ─── View switching ───

function switchView(view: "table" | "chart" | "diff"): void {
  activeView = view;
  tableViewBtn.classList.toggle("active", view === "table");
  chartViewBtn.classList.toggle("active", view === "chart");

  gridWrapper.style.display = view === "table" ? "flex" : "none";
  chartPanel.style.display = view === "chart" ? "flex" : "none";
  diffPanel.style.display = view === "diff" ? "flex" : "none";

  if (view === "chart") {
    populateChartControls();
    ensureChartData();
  }
  renderPagination();
}

// ─── Charts ───

const CHART_COLORS = [
  "var(--vscode-charts-blue, var(--vscode-textLink-foreground, #4fc1ff))",
  "var(--vscode-charts-red, #f14c4c)",
  "var(--vscode-charts-green, #89d185)",
  "var(--vscode-charts-yellow, #cca700)",
  "var(--vscode-charts-purple, #b180d7)",
  "var(--vscode-charts-orange, #e8ab53)",
];

function isNumericType(type: string): boolean {
  return isNumericColumnType(type);
}

function currentChartDataKey(): string {
  return `${currentResultId ?? ""}|${currentTable ?? ""}|${sortColumn ?? ""}|${sortDir}`;
}

function populateChartControls(): void {
  chartXColSelect.innerHTML = "";
  chartYColSelect.innerHTML = "";
  chartTypeSelect.value = chartType;

  currentColumns.forEach((col, i) => {
    const xOpt = document.createElement("option");
    xOpt.value = String(i);
    xOpt.textContent = col.name;
    chartXColSelect.appendChild(xOpt);

    const yOpt = document.createElement("option");
    yOpt.value = String(i);
    yOpt.textContent = col.name;
    chartYColSelect.appendChild(yOpt);
  });

  const savedXIdx = chartXColName
    ? currentColumns.findIndex((c) => c.name === chartXColName)
    : -1;
  const savedYIdx = chartYColName
    ? currentColumns.findIndex((c) => c.name === chartYColName)
    : -1;

  const firstStringIdx = currentColumns.findIndex((c) => !isNumericType(c.type));
  const firstNumIdx = currentColumns.findIndex((c) => isNumericType(c.type));

  chartXCol = savedXIdx >= 0 ? savedXIdx : (firstStringIdx >= 0 ? firstStringIdx : 0);
  chartYCol = savedYIdx >= 0 ? savedYIdx : (firstNumIdx >= 0 ? firstNumIdx : (currentColumns.length > 1 ? 1 : 0));

  chartXColName = currentColumns[chartXCol]?.name ?? null;
  chartYColName = currentColumns[chartYCol]?.name ?? null;

  chartXColSelect.value = String(chartXCol);
  chartYColSelect.value = String(chartYCol);
}

function ensureChartData(): void {
  const key = currentChartDataKey();
  if (chartDataKey === key) {
    renderChart();
    return;
  }
  if (totalRows <= currentRows.length) {
    chartDataKey = key;
    chartRows = currentRows;
    chartTotalRows = totalRows;
    chartTruncated = currentResultTruncated;
    chartLoading = false;
    renderChart();
    return;
  }
  if (currentResultId !== null) {
    chartLoading = true;
    chartCanvas.innerHTML = '<div class="chart-empty">Loading chart data…</div>';
    bridge.postMessage({ type: "getChartData", resultId: currentResultId });
    return;
  }
  renderChart();
}

function handleChartData(msg: ChartDataMsg): void {
  if (msg.resultId !== currentResultId) return;
  chartDataKey = currentChartDataKey();
  chartRows = msg.rows;
  chartTotalRows = msg.totalRows;
  chartTruncated = msg.truncated;
  chartLoading = false;
  if (activeView === "chart") {
    renderChart();
  }
}

function arrayMinMax(values: readonly number[], includeZero = false): { min: number; max: number } {
  let min = includeZero ? 0 : Infinity;
  let max = includeZero ? 0 : -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

function renderChart(): void {
  const key = currentChartDataKey();
  const usingFullCache = chartDataKey === key;
  const sourceRows = usingFullCache ? chartRows : currentRows;
  const sourceTotal = usingFullCache ? chartTotalRows : totalRows;

  if (!currentColumns.length || !sourceRows.length) {
    chartCanvas.innerHTML = '<div class="chart-empty">No data to visualize</div>';
    return;
  }

  const width = Math.max(320, (chartCanvas.clientWidth || 640) - 28);
  chartResizeLastWidth = Math.round(chartCanvas.clientWidth || width);
  const height = Math.min(420, Math.max(240, Math.round(width * 0.48)));

  let svgHtml = "";
  let skippedCount = 0;
  let emptyMessage: string | null = null;

  if (chartType === "bar") {
    const labels: string[] = [];
    const values: number[] = [];
    for (let i = 0; i < sourceRows.length; i++) {
      const r = sourceRows[i] as unknown[];
      const num = parseChartNumber(r[chartYCol]);
      if (num === null) {
        skippedCount++;
        continue;
      }
      const xRaw = r[chartXCol];
      labels.push(xRaw === null || xRaw === undefined ? "NULL" : String(xRaw));
      values.push(num);
    }
    if (values.length === 0) {
      emptyMessage = `No numeric values in column "${currentColumns[chartYCol]?.name ?? ""}"`;
    } else {
      svgHtml = renderBarChart(width, height, labels, values);
    }
  } else if (chartType === "line") {
    const labels: string[] = [];
    const values: (number | null)[] = [];
    let validCount = 0;
    for (let i = 0; i < sourceRows.length; i++) {
      const r = sourceRows[i] as unknown[];
      const xRaw = r[chartXCol];
      labels.push(xRaw === null || xRaw === undefined ? "NULL" : String(xRaw));
      const num = parseChartNumber(r[chartYCol]);
      if (num === null) {
        skippedCount++;
        values.push(null);
      } else {
        validCount++;
        values.push(num);
      }
    }
    if (validCount === 0) {
      emptyMessage = `No numeric values in column "${currentColumns[chartYCol]?.name ?? ""}"`;
    } else {
      svgHtml = renderLineChart(width, height, labels, values, validCount);
    }
  } else {
    const xVals: number[] = [];
    const yVals: number[] = [];
    for (let i = 0; i < sourceRows.length; i++) {
      const r = sourceRows[i] as unknown[];
      const xNum = parseChartNumber(r[chartXCol]);
      const yNum = parseChartNumber(r[chartYCol]);
      if (xNum === null || yNum === null) {
        skippedCount++;
        continue;
      }
      xVals.push(xNum);
      yVals.push(yNum);
    }
    if (xVals.length === 0) {
      emptyMessage = `No numeric (X, Y) pairs in "${currentColumns[chartXCol]?.name ?? ""}" & "${currentColumns[chartYCol]?.name ?? ""}"`;
    } else {
      svgHtml = renderScatterChart(width, height, xVals, yVals);
    }
  }

  if (emptyMessage) {
    chartCanvas.innerHTML = `<div class="chart-empty">${esc(emptyMessage)}</div>`;
    return;
  }

  const notes: string[] = [];
  if (usingFullCache && chartTruncated) {
    notes.push(`Showing first ${sourceRows.length.toLocaleString()} of ${sourceTotal.toLocaleString()} rows`);
  } else if (usingFullCache && sourceRows.length > currentRows.length) {
    notes.push(`Plotting ${sourceRows.length.toLocaleString()} rows across pages`);
  }
  if (skippedCount > 0) {
    notes.push(`Skipped ${skippedCount.toLocaleString()} NULL/non-numeric row${skippedCount !== 1 ? "s" : ""}`);
  }
  const noteHtml = notes.length > 0 ? `<div class="chart-truncated">${esc(notes.join(" · "))}</div>` : "";
  chartCanvas.innerHTML = svgHtml + noteHtml;
}

function renderBarChart(width: number, height: number, labels: string[], values: number[]): string {
  const pad = { top: 20, right: 20, bottom: 80, left: 60 };
  const cw = width - pad.left - pad.right;
  const ch = height - pad.top - pad.bottom;
  const { min: minVal, max: maxVal } = arrayMinMax(values, true);
  const range = maxVal - minVal || 1;
  const barW = Math.max(1, cw / labels.length - (labels.length > 150 ? 0.5 : 2));
  const color = CHART_COLORS[0];

  let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

  for (let i = 0; i <= 5; i++) {
    const val = minVal + (range * i) / 5;
    const y = pad.top + ch - (ch * (val - minVal)) / range;
    svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
    svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)">${formatChartNum(val)}</text>`;
  }

  labels.forEach((label, i) => {
    const x = pad.left + i * (cw / labels.length) + 0.5;
    const barH = (ch * Math.abs(values[i])) / range;
    const y = values[i] >= 0
      ? pad.top + ch - (ch * (values[i] - minVal)) / range
      : pad.top + ch - (ch * (0 - minVal)) / range;
    svg += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" fill="${color}" rx="1" opacity="0.85"><title>${esc(label)}: ${values[i]}</title></rect>`;
  });

  const step = Math.max(1, Math.ceil(labels.length / 25));
  labels.forEach((label, i) => {
    if (i % step !== 0) return;
    const x = pad.left + i * (cw / labels.length) + barW / 2;
    const displayLabel = label.length > 12 ? label.substring(0, 12) + ".." : label;
    svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)" transform="rotate(-45,${x},${pad.top + ch + 14})">${esc(displayLabel)}</text>`;
  });

  svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)">${esc(currentColumns[chartXCol]?.name ?? "")}</text>`;
  svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(currentColumns[chartYCol]?.name ?? "")}</text>`;
  svg += `</svg>`;
  return svg;
}

function renderLineChart(
  width: number,
  height: number,
  labels: string[],
  values: (number | null)[],
  validCount: number
): string {
  const pad = { top: 20, right: 20, bottom: 80, left: 60 };
  const cw = width - pad.left - pad.right;
  const ch = height - pad.top - pad.bottom;
  const finiteVals: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null) finiteVals.push(v);
  }
  const { min: minVal, max: maxVal } = arrayMinMax(finiteVals, false);
  const range = maxVal - minVal || 1;
  const color = CHART_COLORS[0];

  let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

  for (let i = 0; i <= 5; i++) {
    const val = minVal + (range * i) / 5;
    const y = pad.top + ch - (ch * (val - minVal)) / range;
    svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
    svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)">${formatChartNum(val)}</text>`;
  }

  // Build contiguous segments so NULL/non-numeric rows create visual gaps rather than dropping to 0
  type SegPoint = { idx: number; x: number; y: number; v: number };
  const segments: SegPoint[][] = [];
  let currentSeg: SegPoint[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null) {
      if (currentSeg.length > 0) {
        segments.push(currentSeg);
        currentSeg = [];
      }
      continue;
    }
    const x = pad.left + (i / Math.max(1, values.length - 1)) * cw;
    const y = pad.top + ch - (ch * (v - minVal)) / range;
    currentSeg.push({ idx: i, x, y, v });
  }
  if (currentSeg.length > 0) {
    segments.push(currentSeg);
  }

  const bottomY = pad.top + ch;
  const drawAllCircles = validCount <= 150;
  for (const seg of segments) {
    if (seg.length >= 2) {
      const pts = seg.map((p) => `${p.x},${p.y}`).join(" ");
      svg += `<polygon points="${pts} ${seg[seg.length - 1].x},${bottomY} ${seg[0].x},${bottomY}" fill="${color}" opacity="0.08"/>`;
      svg += `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
    }
    if (drawAllCircles || seg.length === 1) {
      for (const p of seg) {
        svg += `<circle cx="${p.x}" cy="${p.y}" r="3" fill="${color}"><title>${esc(labels[p.idx])}: ${p.v}</title></circle>`;
      }
    }
  }

  const step = Math.max(1, Math.ceil(labels.length / 15));
  labels.forEach((label, i) => {
    if (i % step !== 0) return;
    const x = pad.left + (i / Math.max(1, values.length - 1)) * cw;
    const displayLabel = label.length > 12 ? label.substring(0, 12) + ".." : label;
    svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)" transform="rotate(-45,${x},${pad.top + ch + 14})">${esc(displayLabel)}</text>`;
  });

  svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)">${esc(currentColumns[chartXCol]?.name ?? "")}</text>`;
  svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(currentColumns[chartYCol]?.name ?? "")}</text>`;
  svg += `</svg>`;
  return svg;
}

function renderScatterChart(width: number, height: number, xVals: number[], yVals: number[]): string {
  const pad = { top: 20, right: 20, bottom: 80, left: 60 };
  const cw = width - pad.left - pad.right;
  const ch = height - pad.top - pad.bottom;
  const color = CHART_COLORS[0];

  const { min: xMin, max: xMax } = arrayMinMax(xVals, false);
  const { min: yMin, max: yMax } = arrayMinMax(yVals, false);
  const xRange = xMax - xMin || 1;
  const yRange = yMax - yMin || 1;

  let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

  for (let i = 0; i <= 5; i++) {
    const yVal = yMin + (yRange * i) / 5;
    const y = pad.top + ch - (ch * (yVal - yMin)) / yRange;
    svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
    svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10">${formatChartNum(yVal)}</text>`;

    const xVal = xMin + (xRange * i) / 5;
    const x = pad.left + (cw * (xVal - xMin)) / xRange;
    svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="10">${formatChartNum(xVal)}</text>`;
  }

  const radius = xVals.length > 400 ? 2.5 : 4;
  const opacity = xVals.length > 400 ? 0.55 : 0.72;
  for (let i = 0; i < xVals.length; i++) {
    const x = pad.left + (cw * (xVals[i] - xMin)) / xRange;
    const y = pad.top + ch - (ch * (yVals[i] - yMin)) / yRange;
    svg += `<circle cx="${x}" cy="${y}" r="${radius}" fill="${color}" opacity="${opacity}"><title>(${xVals[i]}, ${yVals[i]})</title></circle>`;
  }

  svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
  svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11">${esc(currentColumns[chartXCol]?.name ?? "")}</text>`;
  svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(currentColumns[chartYCol]?.name ?? "")}</text>`;
  svg += `</svg>`;
  return svg;
}

function formatChartNum(n: number): string {
  if (Math.abs(n) >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (Math.abs(n) >= 1_000) return (n / 1_000).toFixed(1) + "K";
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(1);
}

// ─── Diff / Compare ───

function takeSnapshot(): void {
  if (!currentColumns.length || currentResultId === null) return;
  bridge.postMessage({ type: "takeSnapshot", resultId: currentResultId });
}

function handleSnapshotSaved(msg: SnapshotSavedMsg): void {
  hasSnapshot = true;
  compareBtn.style.display = "";
  const capNote = msg.truncated ? " (capped)" : "";
  compareBtn.title = `Compare current view against snapshot "${msg.label}" (${msg.rowCount.toLocaleString()} rows${capNote})`;
  snapshotBtn.textContent = "Saved!";
  setTimeout(() => { snapshotBtn.textContent = "Snapshot"; }, 1200);
  showStatusNotice(`Snapshot saved (${msg.rowCount.toLocaleString()} rows${capNote})`);
}

function showDiffView(): void {
  if (!hasSnapshot) return;
  showLoading();
  bridge.postMessage({
    type: "compareSnapshot",
    resultId: currentResultId ?? undefined,
    onlyChanges: diffState?.onlyChanges ?? false,
  });
}

function formatDiffCellHtml(val: unknown): { html: string; title: string } {
  if (val === null || val === undefined) {
    return { html: '<span class="diff-null">NULL</span>', title: "NULL" };
  }
  const str = String(val);
  if (str === "") {
    return { html: '<span class="diff-empty-str">""</span>', title: '"" (empty string)' };
  }
  return { html: esc(str), title: str };
}

function renderDiffResult(msg: DiffResultMsg): void {
  diffState = {
    totalRows: msg.totalRows,
    page: msg.page,
    pageSize: msg.pageSize,
    onlyChanges: msg.onlyChanges,
  };

  const snapCap = msg.snapshotTruncated ? " capped" : "";
  const currCap = msg.currentTruncated ? " capped" : "";

  diffSummary.innerHTML = `
    <span class="diff-stat diff-stat-added">${msg.summary.added.toLocaleString()} added</span>
    <span class="diff-stat diff-stat-removed">${msg.summary.removed.toLocaleString()} removed</span>
    <span class="diff-stat diff-stat-changed">${msg.summary.changed.toLocaleString()} changed</span>
    <span class="diff-stat diff-stat-unchanged">${msg.summary.unchanged.toLocaleString()} unchanged</span>
    <span class="diff-meta">${esc(msg.snapshotLabel)}${snapCap ? ` (${snapCap.trim()})` : ""} → ${esc(msg.currentLabel)}${currCap ? ` (${currCap.trim()})` : ""}</span>
    <label class="diff-filter-toggle">
      <input type="checkbox" id="diff-only-changes"${msg.onlyChanges ? " checked" : ""}>
      Only changes
    </label>
  `;

  const onlyChangesCheckbox = $("diff-only-changes") as HTMLInputElement | null;
  onlyChangesCheckbox?.addEventListener("change", () => {
    if (!diffState) return;
    diffState.onlyChanges = onlyChangesCheckbox.checked;
    showLoading();
    bridge.postMessage({
      type: "getDiffPage",
      page: 0,
      pageSize: diffState.pageSize,
      onlyChanges: diffState.onlyChanges,
    });
  });

  let html = "<thead><tr>";
  html += '<th class="row-num-header">#</th>';
  html += '<th class="diff-status-col">Status</th>';
  msg.columns.forEach((col) => {
    html += `<th>${esc(col.name)}<span class="col-type">${esc(col.type)}</span></th>`;
  });
  html += "</tr></thead><tbody>";

  if (msg.rows.length === 0) {
    html += `<tr><td colspan="${msg.columns.length + 2}" style="padding:20px;color:var(--vscode-descriptionForeground);font-style:italic">No rows match the current filter.</td></tr>`;
  } else {
    msg.rows.forEach((dr) => {
      html += `<tr class="diff-row-${dr.status}">`;
      html += `<td class="row-num">${dr.rowIndex + 1}</td>`;
      const statusLabel = dr.status === "unchanged" ? "—" : dr.status;
      html += `<td class="diff-status-cell">${statusLabel}</td>`;
      const changedMap = new Map<number, { oldVal: unknown; newVal: unknown }>();
      dr.changedCells?.forEach((cc) => changedMap.set(cc.col, { oldVal: cc.oldVal, newVal: cc.newVal }));
      const totalCols = Math.max(msg.columns.length, dr.cells.length);
      for (let ci = 0; ci < totalCols; ci++) {
        const diffCell = changedMap.get(ci);
        if (diffCell) {
          const oldFmt = formatDiffCellHtml(diffCell.oldVal);
          const newFmt = formatDiffCellHtml(diffCell.newVal);
          html += `<td class="diff-cell-changed" title="${esc(`${oldFmt.title} → ${newFmt.title}`)}"><span class="diff-old">${oldFmt.html}</span> <span class="diff-arrow">→</span> <span class="diff-new">${newFmt.html}</span></td>`;
        } else {
          const val = dr.cells[ci];
          const fmt = formatDiffCellHtml(val);
          html += `<td>${fmt.html}</td>`;
        }
      }
      html += "</tr>";
    });
  }
  html += "</tbody>";

  diffGrid.innerHTML = html;

  activeView = "diff";
  gridWrapper.style.display = "none";
  chartPanel.style.display = "none";
  diffPanel.style.display = "flex";
  tableViewBtn.classList.remove("active");
  chartViewBtn.classList.remove("active");
  setViewControlsVisible(true);
  renderPagination();
}

// ─── Helpers ───

function showError(message: string): void {
  if (currentColumns.length === 0) {
    emptyState.style.display = "none";
  }
  errorBannerText.textContent = message;
  errorBanner.style.display = "flex";
}

function clearError(): void {
  errorBanner.style.display = "none";
  errorBannerText.textContent = "";
}

function showStatusNotice(message: string): void {
  if (statusNoticeTimer !== null) {
    clearTimeout(statusNoticeTimer);
    statusNoticeTimer = null;
  }
  statusBar.querySelectorAll(".status-notice-sep, .status-notice").forEach((el) => el.remove());
  if (statusBar.children.length > 0) {
    const sep = document.createElement("span");
    sep.className = "status-notice-sep";
    sep.style.opacity = "0.3";
    sep.textContent = "|";
    statusBar.appendChild(sep);
  }
  const notice = document.createElement("span");
  notice.className = "status-item status-notice";
  notice.textContent = message;
  statusBar.appendChild(notice);
  statusNoticeTimer = setTimeout(() => {
    statusNoticeTimer = null;
    statusBar.querySelectorAll(".status-notice-sep, .status-notice").forEach((el) => el.remove());
  }, 2500);
}

function showLoading(cancellable = true): void {
  if (cancelBtnTimer !== null) {
    clearTimeout(cancelBtnTimer);
    cancelBtnTimer = null;
  }
  cancelQueryBtn.disabled = false;
  cancelQueryBtn.textContent = "Cancel";
  cancelQueryBtn.style.display = "none";
  loading.style.display = "flex";
  if (cancellable) {
    cancelBtnTimer = setTimeout(() => {
      cancelBtnTimer = null;
      if (loading.style.display !== "none") {
        cancelQueryBtn.style.display = "";
      }
    }, 250);
  }
}

function hideLoading(): void {
  if (cancelBtnTimer !== null) {
    clearTimeout(cancelBtnTimer);
    cancelBtnTimer = null;
  }
  cancelQueryBtn.style.display = "none";
  cancelQueryBtn.disabled = false;
  cancelQueryBtn.textContent = "Cancel";
  loading.style.display = "none";
}

function computeColWidth(
  col: ColumnInfo,
  colIdx: number,
  maxWidth: number
): number {
  const headerWidth = Math.ceil(
    Math.max(
      (col.name || "").length * 7.8 + 32,
      (col.type || "").length * 6.4 + 22
    )
  );
  let maxDataLen = 0;
  for (let i = 0; i < currentRows.length; i++) {
    const val = currentRows[i]?.[colIdx];
    const len = val === null || val === undefined ? 4 : String(val).length;
    if (len > maxDataLen) maxDataLen = len;
  }
  const dataWidth = Math.ceil(maxDataLen * 7.4 + 22);
  return Math.min(Math.max(headerWidth, dataWidth, 56), maxWidth);
}

function calcColWidth(col: ColumnInfo, colIdx: number): number {
  return computeColWidth(col, colIdx, 380);
}

function getCellClass(value: unknown, col: ColumnInfo | undefined): string {
  if (value === null || value === undefined) return "cell-null";
  const t = ((col?.type) ?? "").toUpperCase();
  if (isNumericColumnType(t)) {
    return "cell-number";
  }
  if (t === "BOOLEAN" || t === "BOOL") return "cell-bool";
  return "";
}

function formatTime(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const min = Math.floor(ms / 60_000);
  const sec = ((ms % 60_000) / 1000).toFixed(0);
  return `${min}m ${sec}s`;
}

function formatNumber(n: number): string {
  if (n < 0) return "?";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

bridge.postMessage({ type: "ready" });
