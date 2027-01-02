import {
  DEFAULT_VIEWER_SETTINGS,
  PAGE_SIZE,
  buildWhereClauseSql,
  filtersEqual,
  getColumnTypeFamily,
  normalizeSqlForCopy,
  quoteIdentForDialect,
  quoteTableRefForDialect,
  type CellImageBadge,
  type CellImagePreview,
  type CellRange,
  type ChartAgg,
  type ChartDateGranularity,
  type ChartQueryResult,
  type ChartSort,
  type ChartType,
  type ColumnFilter,
  type ColumnInfo,
  type ColumnSparklineData,
  type ColumnSummaryStats,
  type DiagramSchemaData,
  type DiffTableOption,
  type HighlightSearch,
  type QueryResultMsg,
  type ResultTabInfo,
  type SchemaTable,
  type SortDir,
  type SparklineScanMode,
  type SqlDialect,
  type ViewerSettings,
} from "../shared/types";

export interface EngineUiState {
  engineKind: "duckdb" | "native";
  sqlDialect: SqlDialect;
  isRemote: boolean;
  remoteDialect?: "mysql" | "postgres";
  canSwitchEngine: boolean;
  switchTarget?: "duckdb" | "native";
  switchBlockedReason?: string;
  fallbackReason?: string;
}

export type ViewSource =
  | { kind: "empty" }
  | {
      kind: "table";
      table: string;
      resultId: number | null;
      sortColumn: string | null;
      sortDir: SortDir;
      filters: ColumnFilter[];
      activeSql: string | null;
      canExport: boolean;
      truncated: boolean;
    }
  | {
      kind: "query";
      resultId: number | null;
      contextTable: string | null;
      sortColumn: string | null;
      sortDir: SortDir;
      filters: ColumnFilter[];
      activeSql: string | null;
      canExport: boolean;
      backedByResultStore?: boolean;
      disableEditInSql?: boolean;
      truncated: boolean;
    };

export interface HighlightTarget {
  row: number | null;
  column: string | null;
  fieldPath: string | null;
  search: HighlightSearch | null;
}

export interface PendingCellRequest {
  resultId: number;
  row: number;
  col: number;
  columnName: string;
  action: "preview" | "copy" | "copyPair" | "search" | "filterEq" | "filterNeq";
}

export interface DiffPageState {
  totalRows: number;
  page: number;
  pageSize: number;
  onlyChanges: boolean;
  keyColumns: string[];
  activeTable?: string;
}

export interface ChartState {
  type: ChartType;
  xColName: string | null;
  yColName: string | null;
  agg: ChartAgg;
  groupColName: string | null;
  sort: ChartSort;
  bins: number;
  dateGranularity: ChartDateGranularity;
  requestKey: string | null;
  pendingRequestKey: string | null;
  result: ChartQueryResult | null;
  error: string | null;
  loading: boolean;
}

export interface DiagramState {
  loading: boolean;
  data: DiagramSchemaData | null;
  error: string | null;
  dirty: boolean;
  direction: "RIGHT" | "DOWN";
  keysOnly: boolean;
  showViews: boolean;
  showViewsUserSet: boolean;
  showInferred: boolean;
  showInferredUserSet: boolean;
  selectedTable: string | null;
  schemaFilter: string | null;
  isolatedTable: string | null;
}

export interface SelectionState {
  anchor: { row: number; col: number } | null;
  focus: { row: number; col: number } | null;
  isSelectingCells: boolean;
  isSelectingRows: boolean;
}

export type ColumnVisualMode = "bars" | "pills";

export interface GridLayoutState {
  manualColWidths: Map<string, number>;
  columnVisuals: Map<string, ColumnVisualMode>;
  currentColWidths: number[];
  currentRowNumWidth: number;
  justResizedColumn: boolean;
}

export interface PreviewState {
  column: string | null;
  row: number | null;
  col: number | null;
  rawValue: string | null;
  image: CellImagePreview | null;
  pendingRequest: PendingCellRequest | null;
}

export interface InspectorState {
  open: boolean;
  column: string | null;
  colIdx: number | null;
  loading: boolean;
  summary: ColumnSummaryStats | null;
  error: string | null;
}

export interface SparklinesState {
  visible: boolean;
  userOverridden: boolean;
  autoPaused: "remote" | "native" | null;
  allowRemoteScan: boolean;
  scanMode: SparklineScanMode;
  activeScope: ColumnSparklineData["scope"] | null;
  activeRowCount: number | null;
  loading: boolean;
  resultId: number | null;
  requestGen: number;
  byColumn: Map<number, ColumnSparklineData>;
  requestedColumns: Set<number>;
}

export interface ViewerState {
  source: ViewSource;
  pendingTable: string | null;
  isLoadingResult: boolean;
  activeView: "table" | "chart" | "diagram" | "diff";
  page: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
  totalRowsEstimated: boolean;
  hasMore: boolean | undefined;
  lastResultTimeMs: number | undefined;
  columns: ColumnInfo[];
  rows: unknown[][];
  truncatedCellSet: Set<string>;
  imageCellMap: Map<string, CellImageBadge>;
  expandedTables: Set<string>;
  autoExpandedTable: string | null;
  lastActiveTable: string | null;
  schemaTables: SchemaTable[];
  schemaFilterText: string;
  sidebarCollapsed: boolean;
  sidebarAutoCollapsed: boolean;
  sidebarExpandedWhileNarrow: boolean;
  editorDirty: boolean;
  hasDripGrep: boolean;
  hasAiChat: boolean;
  gitContext: {
    ref: string;
    displayRef: string;
    workingFilePath: string;
  } | null;
  engineState: EngineUiState;
  settings: ViewerSettings;
  highlight: HighlightTarget | null;
  selection: SelectionState;
  layout: GridLayoutState;
  preview: PreviewState;
  inspector: InspectorState;
  sparklines: SparklinesState;
  chart: ChartState;
  diagram: DiagramState;
  diff: {
    hasSnapshot: boolean;
    hasDiff: boolean;
    pageState: DiffPageState | null;
    tables: DiffTableOption[];
  };
  resultTabs: {
    tabs: ResultTabInfo[];
    showBar: boolean;
    canPinActive: boolean;
    activePinned: boolean;
    activeTabId: number | null;
  };
}

export function createInitialState(): ViewerState {
  return {
    source: { kind: "empty" },
    pendingTable: null,
    isLoadingResult: false,
    activeView: "table",
    page: 0,
    pageSize: PAGE_SIZE,
    totalRows: 0,
    totalPages: 0,
    totalRowsEstimated: false,
    hasMore: undefined,
    lastResultTimeMs: undefined,
    columns: [],
    rows: [],
    truncatedCellSet: new Set<string>(),
    imageCellMap: new Map<string, CellImageBadge>(),
    expandedTables: new Set<string>(),
    autoExpandedTable: null,
    lastActiveTable: null,
    schemaTables: [],
    schemaFilterText: "",
    sidebarCollapsed: false,
    sidebarAutoCollapsed: false,
    sidebarExpandedWhileNarrow: false,
    editorDirty: false,
    hasDripGrep: false,
    hasAiChat: false,
    gitContext: null,
    engineState: {
      engineKind: "duckdb",
      sqlDialect: "duckdb",
      isRemote: false,
      canSwitchEngine: false,
    },
    settings: { ...DEFAULT_VIEWER_SETTINGS },
    highlight: null,
    selection: {
      anchor: null,
      focus: null,
      isSelectingCells: false,
      isSelectingRows: false,
    },
    layout: {
      manualColWidths: new Map<string, number>(),
      columnVisuals: new Map<string, ColumnVisualMode>(),
      currentColWidths: [],
      currentRowNumWidth: 44,
      justResizedColumn: false,
    },
    preview: {
      column: null,
      row: null,
      col: null,
      rawValue: null,
      image: null,
      pendingRequest: null,
    },
    inspector: {
      open: false,
      column: null,
      colIdx: null,
      loading: false,
      summary: null,
      error: null,
    },
    sparklines: {
      visible: DEFAULT_VIEWER_SETTINGS.columnSparklines,
      userOverridden: false,
      autoPaused: null,
      allowRemoteScan: false,
      scanMode: "auto",
      activeScope: null,
      activeRowCount: null,
      loading: false,
      resultId: null,
      requestGen: 0,
      byColumn: new Map<number, ColumnSparklineData>(),
      requestedColumns: new Set<number>(),
    },
    chart: {
      type: "bar",
      xColName: null,
      yColName: null,
      agg: "sum",
      groupColName: null,
      sort: "value_desc",
      bins: 20,
      dateGranularity: "auto",
      requestKey: null,
      pendingRequestKey: null,
      result: null,
      error: null,
      loading: false,
    },
    diagram: {
      loading: false,
      data: null,
      error: null,
      dirty: true,
      direction: "RIGHT",
      keysOnly: false,
      showViews: true,
      showViewsUserSet: false,
      showInferred: false,
      showInferredUserSet: false,
      selectedTable: null,
      schemaFilter: null,
      isolatedTable: null,
    },
    diff: {
      hasSnapshot: false,
      hasDiff: false,
      pageState: null,
      tables: [],
    },
    resultTabs: {
      tabs: [],
      showBar: false,
      canPinActive: false,
      activePinned: false,
      activeTabId: null,
    },
  };
}

export function getActiveTable(source: ViewSource): string | null {
  return source.kind === "table" ? source.table : null;
}

export function getContextTable(source: ViewSource): string | null {
  if (source.kind === "table") return source.table;
  if (source.kind === "query") return source.contextTable;
  return null;
}

export function getResultId(source: ViewSource): number | null {
  return source.kind === "empty" ? null : source.resultId;
}

export function getSortState(source: ViewSource): {
  sortColumn: string | null;
  sortDir: SortDir;
} {
  if (source.kind === "empty") {
    return { sortColumn: null, sortDir: "ASC" };
  }
  return { sortColumn: source.sortColumn, sortDir: source.sortDir };
}

export function getActiveFilters(source: ViewSource): ColumnFilter[] {
  if (source.kind === "empty") return [];
  return source.filters;
}

export function canSortSource(source: ViewSource): boolean {
  if (source.kind === "table") return true;
  if (source.kind === "query") return source.resultId !== null;
  return false;
}

export function canExportSource(source: ViewSource): boolean {
  return source.kind !== "empty" && source.canExport;
}

export function isTruncatedSource(source: ViewSource): boolean {
  return source.kind !== "empty" && source.truncated;
}

export function getColWidthKey(source: ViewSource, colName: string): string {
  const scope = source.kind === "table" ? source.table : "__query__";
  return `${scope}::${colName}`;
}

export function getChartDataKey(source: ViewSource): string {
  const resultId = getResultId(source);
  const table = getActiveTable(source);
  const { sortColumn, sortDir } = getSortState(source);
  const filters = getActiveFilters(source);
  const base = `${resultId ?? ""}|${table ?? ""}|${sortColumn ?? ""}|${sortDir}`;
  if (filters.length === 0) return base;
  const fKey = filters
    .map((f) => `${f.column}:${f.op}:${f.value ?? ""}`)
    .join(",");
  return `${base}|${fKey}`;
}

export function clearHighlightTarget(state: ViewerState): void {
  state.highlight = null;
}

export function isHighlightedCell(
  state: ViewerState,
  ri: number,
  ci: number
): boolean {
  const hl = state.highlight;
  return (
    hl !== null &&
    hl.column !== null &&
    state.columns[ci]?.name === hl.column &&
    (hl.row === null || hl.row === ri)
  );
}

export function isCellTruncated(
  state: ViewerState,
  ri: number,
  ci: number
): boolean {
  return state.truncatedCellSet.has(`${ri}:${ci}`);
}

export function applyQueryResultToState(
  state: ViewerState,
  result: QueryResultMsg
): void {
  state.selection.anchor = null;
  state.selection.focus = null;
  state.selection.isSelectingCells = false;
  state.selection.isSelectingRows = false;
  state.diff.pageState = null;

  state.columns = result.columns ?? [];
  state.rows = result.rows ?? [];
  if (typeof result.pageSize === "number" && result.pageSize > 0) {
    state.pageSize = result.pageSize;
  }
  state.totalRows = result.totalRows ?? state.rows.length;
  state.totalRowsEstimated = Boolean(result.totalRowsEstimated);
  state.hasMore = result.hasMore;
  state.lastResultTimeMs = result.timeMs;
  state.page = result.page ?? 0;
  state.totalPages =
    state.totalRows >= 0
      ? Math.max(1, Math.ceil(state.totalRows / state.pageSize))
      : state.page + 1 + (state.hasMore ? 1 : 0);
  state.truncatedCellSet = new Set(
    (result.truncatedCells ?? []).map(([r, c]) => `${r}:${c}`)
  );
  state.imageCellMap = new Map(
    (result.imageCells ?? []).map((img) => [`${img.row}:${img.col}`, img])
  );

  const nextSortColumn = result.sortColumn ? result.sortColumn : null;
  const nextSortDir: SortDir =
    result.sortDir === "DESC" ? "DESC" : "ASC";
  const nextActiveSql =
    result.activeSql ??
    result.executedSql ??
    (result.table ? null : result.exportSql ?? null);
  const nextCanExport = result.canExport ?? Boolean(result.exportSql);
  const nextTruncated = Boolean(result.truncated);
  const nextResultId = result.resultId ?? null;

  if (state.sparklines.resultId !== nextResultId) {
    state.sparklines.resultId = nextResultId;
    state.sparklines.requestGen++;
    state.sparklines.byColumn.clear();
    state.sparklines.requestedColumns.clear();
    state.sparklines.allowRemoteScan = false;
    state.sparklines.scanMode = "auto";
    state.sparklines.activeScope = null;
    state.sparklines.activeRowCount = null;
    state.sparklines.loading = false;
  }
  state.sparklines.autoPaused = result.sparklinesAutoPaused ?? null;

  const nextFilters = result.filters ? result.filters.map((f) => ({ ...f })) : [];

  if (result.table) {
    state.source = {
      kind: "table",
      table: result.table,
      resultId: nextResultId,
      sortColumn: nextSortColumn,
      sortDir: nextSortDir,
      filters: nextFilters,
      activeSql: nextActiveSql,
      canExport: nextCanExport,
      ...(result.backedByResultStore ? { backedByResultStore: true } : {}),
      ...(result.disableEditInSql ? { disableEditInSql: true } : {}),
      truncated: nextTruncated,
    };
  } else {
    state.source = {
      kind: "query",
      resultId: nextResultId,
      contextTable: result.contextTable ?? null,
      sortColumn: nextSortColumn,
      sortDir: nextSortDir,
      filters: nextFilters,
      activeSql: nextActiveSql,
      canExport: nextCanExport,
      ...(result.backedByResultStore ? { backedByResultStore: true } : {}),
      ...(result.disableEditInSql ? { disableEditInSql: true } : {}),
      truncated: nextTruncated,
    };
  }

  const hlRow = result.highlightRow ?? null;
  const hlCol = result.highlightColumn ?? null;
  const hlPath = result.highlightFieldPath ?? null;
  const hlSearch = result.highlightSearch ?? null;
  state.highlight =
    hlRow !== null ||
    hlCol !== null ||
    hlPath !== null ||
    hlSearch !== null
      ? {
          row: hlRow,
          column: hlCol,
          fieldPath: hlPath,
          search: hlSearch,
        }
      : null;
}

export function quoteIdentSql(
  name: string,
  dialect: SqlDialect = "duckdb"
): string {
  return quoteIdentForDialect(name, dialect);
}

export function quoteTableSql(
  name: string,
  schemaTables: readonly SchemaTable[],
  dialect: SqlDialect = "duckdb"
): string {
  return quoteTableRefForDialect(name, schemaTables, dialect);
}

export function buildMirroredTableSql(
  table: string,
  schemaTables: readonly SchemaTable[],
  filters: readonly ColumnFilter[] = [],
  sortColumn: string | null = null,
  sortDir: SortDir = "ASC",
  dialect: SqlDialect = "duckdb"
): string {
  const quoted = quoteTableSql(table, schemaTables, dialect);
  const parts = [`SELECT * FROM ${quoted}`];
  const whereSql = buildWhereClauseSql(filters, { dialect });
  if (whereSql) {
    parts.push(whereSql);
  }
  if (sortColumn) {
    const dir: SortDir = sortDir === "DESC" ? "DESC" : "ASC";
    parts.push(`ORDER BY ${quoteIdentSql(sortColumn, dialect)} ${dir}`);
  }
  return parts.join("\n");
}

export function isDefaultTableView(
  state: ViewerState,
  editorText: string
): boolean {
  if (state.source.kind !== "table") return false;
  if (
    state.editorDirty ||
    state.source.filters.length > 0 ||
    state.source.sortColumn !== null
  ) {
    return false;
  }
  const dialect = state.engineState?.sqlDialect ?? "duckdb";
  const expected = `SELECT * FROM ${quoteTableSql(state.source.table, state.schemaTables, dialect)}`;
  return editorText.trim() === expected;
}

export function buildQueryFromClause(
  source: ViewSource,
  schemaTables: readonly SchemaTable[],
  dialect: SqlDialect = "duckdb"
): string | null {
  if (source.kind === "table") {
    const quoted = quoteTableSql(source.table, schemaTables, dialect);
    const whereSql = buildWhereClauseSql(source.filters, { dialect });
    return whereSql ? `${quoted}\n${whereSql}` : quoted;
  }
  if (source.kind !== "query" || !source.activeSql) {
    return null;
  }
  const clean = normalizeSqlForCopy(source.activeSql);
  if (!clean) return null;
  const stripped = clean
    .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    .trimStart();
  if (!/^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i.test(stripped)) {
    return null;
  }
  const whereSql = buildWhereClauseSql(source.filters, { dialect });
  return whereSql ? `(\n${clean}\n) AS _q\n${whereSql}` : `(\n${clean}\n) AS _q`;
}

export interface ViewSnapshot {
  label: string;
  kind: "table" | "query";
  table: string | null;
  filters: ColumnFilter[];
  sortColumn: string | null;
  sortDir: SortDir;
  sql: string;
  editorDirty: boolean;
  baseSql: string | null;
}

export interface ViewHistoryState {
  undoStack: ViewSnapshot[];
  redoStack: ViewSnapshot[];
  maxEntries: number;
}

export function createViewHistory(maxEntries = 50): ViewHistoryState {
  return {
    undoStack: [],
    redoStack: [],
    maxEntries,
  };
}

function cloneViewSnapshot(snap: ViewSnapshot): ViewSnapshot {
  return {
    ...snap,
    filters: snap.filters.map((f) => ({ ...f })),
  };
}

export function viewSnapshotsEqual(a: ViewSnapshot, b: ViewSnapshot): boolean {
  return (
    a.kind === b.kind &&
    a.table === b.table &&
    a.sortColumn === b.sortColumn &&
    a.sortDir === b.sortDir &&
    a.sql === b.sql &&
    a.editorDirty === b.editorDirty &&
    a.baseSql === b.baseSql &&
    filtersEqual(a.filters, b.filters)
  );
}

export function pushViewHistory(
  history: ViewHistoryState,
  snapshot: ViewSnapshot
): void {
  const cloned = cloneViewSnapshot(snapshot);
  const top = history.undoStack[history.undoStack.length - 1];
  if (top && viewSnapshotsEqual(top, cloned)) {
    return;
  }
  history.undoStack.push(cloned);
  if (history.undoStack.length > history.maxEntries) {
    history.undoStack.shift();
  }
  history.redoStack = [];
}

export function popViewUndo(
  history: ViewHistoryState,
  current: ViewSnapshot
): ViewSnapshot | null {
  const target = history.undoStack.pop();
  if (!target) return null;
  history.redoStack.push(
    cloneViewSnapshot({
      ...current,
      label: target.label,
    })
  );
  if (history.redoStack.length > history.maxEntries) {
    history.redoStack.shift();
  }
  return cloneViewSnapshot(target);
}

export function popViewRedo(
  history: ViewHistoryState,
  current: ViewSnapshot
): ViewSnapshot | null {
  const target = history.redoStack.pop();
  if (!target) return null;
  history.undoStack.push(
    cloneViewSnapshot({
      ...current,
      label: target.label,
    })
  );
  if (history.undoStack.length > history.maxEntries) {
    history.undoStack.shift();
  }
  return cloneViewSnapshot(target);
}

export function getCellClass(
  value: unknown,
  col: ColumnInfo | undefined
): string {
  if (value === null || value === undefined) return "cell-null";
  switch (getColumnTypeFamily(col?.type ?? "")) {
    case "number":
      return "cell-number";
    case "bool": {
      const isTrue =
        value === true || String(value).trim().toLowerCase() === "true";
      return isTrue ? "cell-bool cell-bool-true" : "cell-bool cell-bool-false";
    }
    case "date":
      return "cell-date";
    case "complex":
      return "cell-complex";
    case "text":
      return "";
  }
}

export interface ColumnBarScale {
  min: number;
  max: number;
  diverging: boolean;
  zeroPct: number;
}

export interface CellBarGeometry {
  leftPct: number;
  widthPct: number;
  negative: boolean;
}

function parseFiniteBarNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function computeColumnBarScale(
  rows: readonly unknown[][],
  colIdx: number
): ColumnBarScale | null {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const n = parseFiniteBarNumber(rows[i]?.[colIdx]);
    if (n === null) continue;
    if (n < min) min = n;
    if (n > max) max = n;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return null;
  }
  const diverging = min < 0 && max > 0;
  const zeroPct = diverging
    ? ((-min) / (max - min)) * 100
    : min >= 0
      ? 0
      : 100;
  return { min, max, diverging, zeroPct };
}

export function computeCellBarGeometry(
  value: unknown,
  scale: ColumnBarScale
): CellBarGeometry | null {
  const v = parseFiniteBarNumber(value);
  if (v === null) return null;

  if (scale.diverging) {
    const span = scale.max - scale.min;
    if (span <= 0) return { leftPct: scale.zeroPct, widthPct: 0, negative: false };
    if (v >= 0) {
      return {
        leftPct: scale.zeroPct,
        widthPct: Math.min(100 - scale.zeroPct, (v / span) * 100),
        negative: false,
      };
    }
    const w = Math.min(scale.zeroPct, (Math.abs(v) / span) * 100);
    return {
      leftPct: scale.zeroPct - w,
      widthPct: w,
      negative: true,
    };
  }

  if (scale.min >= 0) {
    const w = scale.max > 0 ? Math.min(100, (v / scale.max) * 100) : 0;
    return { leftPct: 0, widthPct: w, negative: false };
  }

  const w =
    scale.min < 0
      ? Math.min(100, (Math.abs(v) / Math.abs(scale.min)) * 100)
      : 0;
  return { leftPct: 100 - w, widthPct: w, negative: true };
}

export const CATEGORY_PILL_COUNT = 8;

export function getCategoryColorIndex(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % CATEGORY_PILL_COUNT;
}

export const VIRTUAL_ROW_HEIGHT = 27;
export const VIRTUAL_OVERSCAN = 15;
export const VIRTUAL_THRESHOLD = 150;

export interface VirtualWindow {
  start: number;
  end: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  virtualized: boolean;
}

export function computeVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = VIRTUAL_ROW_HEIGHT,
  overscan = VIRTUAL_OVERSCAN,
  threshold = VIRTUAL_THRESHOLD
): VirtualWindow {
  if (totalRows <= threshold || viewportHeight <= 0) {
    return {
      start: 0,
      end: totalRows,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      virtualized: false,
    };
  }
  const firstVisible = Math.max(0, Math.floor(scrollTop / rowHeight));
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalRows, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    topSpacerPx: start * rowHeight,
    bottomSpacerPx: Math.max(0, (totalRows - end) * rowHeight),
    virtualized: true,
  };
}

export function computeRowCenterScrollTop(
  rowIdx: number,
  totalRows: number,
  viewportHeight: number,
  headerHeight = 0,
  rowHeight = VIRTUAL_ROW_HEIGHT
): number {
  if (rowIdx < 0 || totalRows <= 0) return 0;
  const clampedRow = Math.min(Math.floor(rowIdx), totalRows - 1);
  const maxScroll = Math.max(
    0,
    headerHeight + totalRows * rowHeight - viewportHeight
  );
  const desired = Math.round(
    clampedRow * rowHeight + (headerHeight + rowHeight - viewportHeight) / 2
  );
  return Math.max(0, Math.min(desired, maxScroll));
}

export const NARROW_SIDEBAR_BREAKPOINT = 680;

export interface SidebarResponsiveState {
  collapsed: boolean;
  autoCollapsed: boolean;
  expandedWhileNarrow: boolean;
}

export function computeResponsiveSidebarState(
  current: SidebarResponsiveState,
  viewportWidth: number,
  breakpoint = NARROW_SIDEBAR_BREAKPOINT
): SidebarResponsiveState {
  if (viewportWidth <= 0) {
    return current;
  }
  if (viewportWidth < breakpoint) {
    if (!current.collapsed && !current.expandedWhileNarrow) {
      return {
        collapsed: true,
        autoCollapsed: true,
        expandedWhileNarrow: false,
      };
    }
    return current;
  }
  if (current.collapsed && current.autoCollapsed) {
    return {
      collapsed: false,
      autoCollapsed: false,
      expandedWhileNarrow: false,
    };
  }
  if (current.expandedWhileNarrow) {
    return {
      collapsed: current.collapsed,
      autoCollapsed: false,
      expandedWhileNarrow: false,
    };
  }
  return current;
}

export function computeColumnCenterScrollLeft(
  colLeft: number,
  colWidth: number,
  viewportWidth: number,
  rowNumWidth: number
): number {
  const visibleWidth = Math.max(0, viewportWidth - rowNumWidth);
  if (colWidth >= visibleWidth) {
    return Math.max(0, colLeft - rowNumWidth - 8);
  }
  return Math.max(
    0,
    colLeft - rowNumWidth - Math.floor((visibleWidth - colWidth) / 2)
  );
}

export type ColumnTextMeasurer = (
  text: string,
  role: "header" | "type" | "cell"
) => number;

export function computeColWidth(
  col: ColumnInfo,
  colIdx: number,
  rows: readonly unknown[][],
  maxWidth: number,
  measureText?: ColumnTextMeasurer,
  sampleLimit = 100
): number {
  const sampleCount = Math.min(rows.length, sampleLimit);
  if (measureText) {
    const headerW = measureText(col.name || "", "header") + 46;
    const typeW = measureText((col.type || "").toLowerCase(), "type") + 30;
    let maxCellPx = 0;
    for (let i = 0; i < sampleCount; i++) {
      const val = rows[i]?.[colIdx];
      const raw = val === null || val === undefined ? "NULL" : String(val);
      const sample = raw.length > 120 ? raw.slice(0, 120) : raw;
      const w = measureText(sample, "cell");
      if (w > maxCellPx) {
        maxCellPx = w;
        if (maxCellPx + 20 >= maxWidth) break;
      }
    }
    const dataW = maxCellPx + 20;
    return Math.min(Math.max(Math.ceil(Math.max(headerW, typeW, dataW)), 48), maxWidth);
  }

  const headerWidth = Math.ceil(
    Math.max(
      (col.name || "").length * 6.8 + 46,
      (col.type || "").length * 5.4 + 30
    )
  );
  let maxDataLen = 0;
  for (let i = 0; i < sampleCount; i++) {
    const val = rows[i]?.[colIdx];
    const len = val === null || val === undefined ? 4 : String(val).length;
    if (len > maxDataLen) maxDataLen = len;
  }
  const dataWidth = Math.ceil(maxDataLen * 6.4 + 20);
  return Math.min(Math.max(headerWidth, dataWidth, 48), maxWidth);
}

export function getClampedSelectionRange(
  state: ViewerState
): CellRange | null {
  const { anchor, focus } = state.selection;
  if (!anchor || !focus) return null;
  if (state.rows.length === 0 || state.columns.length === 0) return null;
  const maxR = state.rows.length - 1;
  const maxC = state.columns.length - 1;
  return {
    minRow: Math.max(0, Math.min(anchor.row, focus.row, maxR)),
    maxRow: Math.max(0, Math.min(Math.max(anchor.row, focus.row), maxR)),
    minCol: Math.max(0, Math.min(anchor.col, focus.col, maxC)),
    maxCol: Math.max(0, Math.min(Math.max(anchor.col, focus.col), maxC)),
  };
}
