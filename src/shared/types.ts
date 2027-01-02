import type {
  DiffColumnInfo,
  DiffRow,
  DiffSchemaChanges,
  DiffSummary,
  DiffTableOption,
} from "./diff";
import type { ColumnFilter, SqlDialect } from "./filters";
import {
  isNumericColumnType,
  toBoolRank,
  tryParseBigInt,
  tryParseFiniteNumber,
  type ColumnInfo,
  type SchemaColumn,
  type SchemaInfo,
  type SortDir,
} from "./primitives";
import type { ChartQueryRequest, ChartQueryResult } from "./charts";
import type { DiagramSchemaData } from "./diagram";
import type { CellImageBadge, CellImagePreview } from "./imagePreview";
import type { ColumnSparklineData, SparklineScanMode } from "./sparklines";
import type { ColumnSummaryStats } from "./summary";

export * from "./primitives";
export * from "./filters";
export * from "./diff";
export * from "./summary";
export * from "./sparklines";
export * from "./imagePreview";
export * from "./charts";
export * from "./diagram";

export interface GitRevisionContext {
  workingFilePath: string;
  ref: string;
  displayRef: string;
}

export const PAGE_SIZE = 500;
export const PAGE_SIZE_OPTIONS = [100, 500, 1000, 5000] as const;
export const MAX_QUERY_ROWS = 10_000;
export const MAX_GRID_CELL_CHARS = 1_000;
export const CHART_MAX_ROWS = 2_000;
export const DEFAULT_MAX_AUTO_COL_WIDTH = 380;
export const MIN_AUTO_COL_WIDTH = 120;
export const MAX_AUTO_COL_WIDTH = 1200;

export interface ViewerSettings {
  semanticTypeColoring: boolean;
  columnHoverHighlight: boolean;
  columnSparklines: boolean;
  showAskAiButton: boolean;
  maxAutoColumnWidth: number;
}

export const DEFAULT_VIEWER_SETTINGS: ViewerSettings = {
  semanticTypeColoring: true,
  columnHoverHighlight: true,
  columnSparklines: true,
  showAskAiButton: true,
  maxAutoColumnWidth: DEFAULT_MAX_AUTO_COL_WIDTH,
};

export function normalizeMaxAutoColWidth(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_MAX_AUTO_COL_WIDTH;
  }
  return Math.max(
    MIN_AUTO_COL_WIDTH,
    Math.min(MAX_AUTO_COL_WIDTH, Math.floor(raw))
  );
}

export function normalizePageSize(n?: number): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
    return PAGE_SIZE;
  }
  return Math.max(10, Math.min(5000, Math.floor(n)));
}

export function truncatePageRows(
  rows: unknown[][],
  maxChars = MAX_GRID_CELL_CHARS
): { rows: unknown[][]; truncatedCells: [number, number][] } {
  const truncatedCells: [number, number][] = [];
  const copy = rows.map((row, ri) =>
    row.map((cell, ci) => {
      if (typeof cell === "string" && cell.length > maxChars) {
        truncatedCells.push([ri, ci]);
        return cell.slice(0, maxChars) + "…";
      }
      return cell;
    })
  );
  return { rows: copy, truncatedCells };
}

export const SUPPORTED_DATA_EXTENSIONS = [
  "db",
  "duckdb",
  "ddb",
  "sqlite",
  "sqlite3",
  "xlsx",
  "csv",
  "tsv",
  "parquet",
  "geoparquet",
  "vortex",
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "mzpeak",
  "tacozip",
  "zip",
  "gz",
  "zst",
] as const;

export const DATABASE_FILE_EXTENSIONS = [
  "duckdb",
  "ddb",
  "sqlite",
  "sqlite3",
  "db",
] as const;

export const ATTACHABLE_DATA_EXTENSIONS = [
  "csv",
  "tsv",
  "xlsx",
  "parquet",
  "geoparquet",
  "vortex",
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "mzpeak",
  "tacozip",
  "zip",
  "gz",
  "zst",
] as const;

export interface HighlightSearch {
  pattern: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
}

export interface DeepLinkTarget {
  version?: 1;
  kind?: "schema" | "value" | "metadata";
  archivePath?: string[];
  innerFormat?: string;
  table?: string;
  row?: number;
  rows?: number[];
  column?: string;
  fieldPath?: string;
  filterSql?: string;
  searchTerm?: string;
  query?: {
    pattern?: string;
    isRegex?: boolean;
    caseSensitive?: boolean;
  };
  where?: {
    column: string;
    value: string;
    matchCase?: boolean;
  };
  sql?: string;
}

export function extractHighlightSearch(
  target: DeepLinkTarget
): HighlightSearch | undefined {
  if (target.query?.pattern) {
    return {
      pattern: target.query.pattern,
      isRegex: Boolean(target.query.isRegex),
      caseSensitive: Boolean(target.query.caseSensitive),
    };
  }
  if (target.searchTerm) {
    return {
      pattern: target.searchTerm,
      isRegex: false,
      caseSensitive: false,
    };
  }
  if (target.where?.value) {
    return {
      pattern: target.where.value,
      isRegex: false,
      caseSensitive: Boolean(target.where.matchCase),
    };
  }
  return undefined;
}

export function resolveSchemaTargetMode(
  target: DeepLinkTarget,
  tableColumns?: readonly SchemaColumn[]
): { native: true; highlightColumn?: string } | { native: false } {
  if (
    target.kind !== "schema" ||
    target.filterSql ||
    (target.rows && target.rows.length > 0) ||
    (target.row !== undefined && target.row >= 0)
  ) {
    return { native: false };
  }
  if (!target.sql) {
    return { native: true, highlightColumn: target.column };
  }
  if (/\b(?:WHERE|QUALIFY)\b/i.test(target.sql)) {
    return { native: false };
  }
  if (
    !/\bEXCLUDE\s*\(/i.test(target.sql) &&
    /^\s*(?:--[^\n]*\n\s*)*SELECT\s+\*\s+FROM\b/i.test(target.sql)
  ) {
    return { native: true, highlightColumn: target.column };
  }

  const excludeMatch = target.sql.match(
    /\*\s*EXCLUDE\s*\(((?:[^)"]|"(?:""|[^"])*")*)\)/i
  );
  if (excludeMatch) {
    const excluded: string[] = [];
    const identRe = /"((?:""|[^"])*)"/g;
    let m: RegExpExecArray | null;
    while ((m = identRe.exec(excludeMatch[1])) !== null) {
      excluded.push(m[1].replace(/""/g, '"'));
    }
    if (
      target.column &&
      excluded.length === 1 &&
      excluded[0] === target.column
    ) {
      return { native: true, highlightColumn: target.column };
    }
    if (
      tableColumns &&
      tableColumns.length > 0 &&
      excluded.length >= tableColumns.length
    ) {
      return { native: true, highlightColumn: undefined };
    }
  }

  return { native: false };
}

/**
 * Return a shallow sorted copy of `rows` by column `colIdx`, keeping `null`/`undefined` last
 * in both `ASC` and `DESC` directions.
 */
export function sortRowsByColumn(
  rows: readonly unknown[][],
  colIdx: number,
  colType: string,
  dir: SortDir
): unknown[][] {
  const mult = dir === "DESC" ? -1 : 1;
  const isNumeric = isNumericColumnType(colType);
  const upperType = colType.trim().toUpperCase();
  const isBool = upperType === "BOOLEAN" || upperType === "BOOL";

  return [...rows].sort((rowA, rowB) => {
    const a = rowA[colIdx];
    const b = rowB[colIdx];
    const aNull = a === null || a === undefined;
    const bNull = b === null || b === undefined;
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;

    let cmp: number | null = null;

    if (isNumeric) {
      const biA = tryParseBigInt(a);
      const biB = tryParseBigInt(b);
      if (biA !== null && biB !== null) {
        cmp = biA < biB ? -1 : biA > biB ? 1 : 0;
      } else {
        const na = tryParseFiniteNumber(a);
        const nb = tryParseFiniteNumber(b);
        if (na !== null && nb !== null) {
          cmp = na < nb ? -1 : na > nb ? 1 : 0;
        }
      }
    } else if (isBool) {
      const ba = toBoolRank(a);
      const bb = toBoolRank(b);
      if (ba !== null && bb !== null) {
        cmp = ba - bb;
      }
    }

    if (cmp === null) {
      const sa = String(a);
      const sb = String(b);
      cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
    }

    return cmp * mult;
  });
}

export interface CellRange {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

export type CopyRangeFormat = "tsv" | "csv" | "json";

export interface SelectionStats {
  cellCount: number;
  nonNullCount: number;
  numericCount: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
}

function clampCellRange(
  range: CellRange,
  rowCount: number,
  colCount: number
): CellRange | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  const r1 = Math.max(0, Math.min(range.minRow, range.maxRow, rowCount - 1));
  const r2 = Math.max(
    0,
    Math.min(Math.max(range.minRow, range.maxRow), rowCount - 1)
  );
  const c1 = Math.max(0, Math.min(range.minCol, range.maxCol, colCount - 1));
  const c2 = Math.max(
    0,
    Math.min(Math.max(range.minCol, range.maxCol), colCount - 1)
  );
  if (r1 > r2 || c1 > c2) return null;
  return { minRow: r1, maxRow: r2, minCol: c1, maxCol: c2 };
}

function tsvEscCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (
    str.includes("\t") ||
    str.includes("\n") ||
    str.includes("\r") ||
    str.startsWith('"') ||
    str.endsWith('"')
  ) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export function formatRangeAsTsv(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  range: CellRange,
  opts?: { includeHeaders?: boolean }
): string {
  const clamped = clampCellRange(range, rows.length, columns.length);
  if (!clamped) return "";
  const includeHeaders = Boolean(opts?.includeHeaders);
  if (
    !includeHeaders &&
    clamped.minRow === clamped.maxRow &&
    clamped.minCol === clamped.maxCol
  ) {
    const val = rows[clamped.minRow]?.[clamped.minCol];
    return val === null || val === undefined ? "" : String(val);
  }
  const lines: string[] = [];
  if (includeHeaders) {
    const hdr: string[] = [];
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      hdr.push(tsvEscCell(columns[c]?.name ?? ""));
    }
    lines.push(hdr.join("\t"));
  }
  for (let r = clamped.minRow; r <= clamped.maxRow; r++) {
    const row = rows[r] ?? [];
    const cells: string[] = [];
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      cells.push(tsvEscCell(row[c]));
    }
    lines.push(cells.join("\t"));
  }
  return lines.join("\n");
}

export function computeSelectionStats(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  range: CellRange
): SelectionStats {
  const clamped = clampCellRange(range, rows.length, columns.length);
  if (!clamped) {
    return {
      cellCount: 0,
      nonNullCount: 0,
      numericCount: 0,
      sum: 0,
      avg: 0,
      min: 0,
      max: 0,
    };
  }
  const numericCols: boolean[] = [];
  for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
    numericCols[c] = isNumericColumnType(columns[c]?.type ?? "");
  }
  let cellCount = 0;
  let nonNullCount = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;

  for (let r = clamped.minRow; r <= clamped.maxRow; r++) {
    const row = rows[r] ?? [];
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      cellCount++;
      const val = row[c];
      if (val === null || val === undefined) continue;
      nonNullCount++;
      if (numericCols[c]) {
        const n = tryParseFiniteNumber(val);
        if (n !== null) {
          numericCount++;
          sum += n;
          if (n < min) min = n;
          if (n > max) max = n;
        }
      }
    }
  }

  return {
    cellCount,
    nonNullCount,
    numericCount,
    sum,
    avg: numericCount > 0 ? sum / numericCount : 0,
    min: numericCount > 0 ? min : 0,
    max: numericCount > 0 ? max : 0,
  };
}

export function parseChartNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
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

export type ExtensionMessage =
  | { type: "ready" }
  | { type: "getSchema" }
  | { type: "getDiagramSchema" }
  | { type: "refresh" }
  | {
      type: "selectTable";
      table: string;
      page?: number;
      pageSize?: number;
      sortColumn?: string | null;
      sortDir?: SortDir;
      filters?: ColumnFilter[];
    }
  | {
      type: "runQuery";
      sql: string;
      filters?: ColumnFilter[];
      sortColumn?: string | null;
      sortDir?: SortDir;
      contextTable?: string;
      skipHistory?: boolean;
    }
  | { type: "cancelQuery" }
  | {
      type: "getQueryPage";
      resultId: number;
      page?: number;
      pageSize?: number;
    }
  | {
      type: "filterQueryResult";
      resultId: number;
      filters: ColumnFilter[];
      applyToSql?: boolean;
    }
  | {
      type: "sortQueryResult";
      resultId: number;
      sortColumn: string | null;
      sortDir?: SortDir;
      wrapInSql?: boolean;
    }
  | {
      type: "copyColumn";
      resultId?: number;
      col: number;
      unique?: boolean;
    }
  | {
      type: "getCellValue";
      resultId: number;
      row: number;
      col: number;
    }
  | {
      type: "copyPage";
      resultId?: number;
      format: "csv" | "json";
    }
  | {
      type: "copyRange";
      resultId?: number;
      range: CellRange;
      includeHeaders?: boolean;
      format?: CopyRangeFormat;
    }
  | {
      type: "countTableRows";
      table: string;
      resultId?: number;
    }
  | {
      type: "getChartQuery";
      resultId?: number;
      requestKey: string;
      request: ChartQueryRequest;
    }
  | { type: "takeSnapshot"; resultId?: number }
  | {
      type: "compareSnapshot";
      resultId?: number;
      onlyChanges?: boolean;
      keyColumns?: string[];
    }
  | {
      type: "getDiffPage";
      page?: number;
      pageSize?: number;
      onlyChanges?: boolean;
    }
  | {
      type: "updateDiffOptions";
      keyColumns?: string[];
      onlyChanges?: boolean;
      table?: string;
      page?: number;
      pageSize?: number;
    }
  | { type: "compareTables"; leftTable: string; rightTable: string }
  | { type: "promptCompareTable"; table: string }
  | { type: "openUnifiedGitDiff" }
  | { type: "summarize"; table: string }
  | { type: "describeTable"; table: string }
  | {
      type: "exportToFile";
      format: "csv" | "parquet" | "json";
      resultId?: number;
      sql?: string;
    }
  | { type: "saveImage"; fileName: string; dataUrl: string }
  | { type: "getHistory" }
  | { type: "requestAttachFile" }
  | { type: "openAiChat" }
  | { type: "hideAskAiButton" }
  | { type: "searchInDripGrep"; column: string; value?: string }
  | { type: "searchColumnInDripGrep"; column: string }
  | { type: "getColumnSummary"; column: string; colIdx?: number; resultId?: number }
  | {
      type: "getColumnSparklines";
      resultId?: number;
      columns?: string[];
      columnIndices?: number[];
      allowRemoteScan?: boolean;
      mode?: SparklineScanMode;
      requestGen?: number;
    }
  | { type: "switchEngine"; target: "duckdb" | "native" }
  | { type: "selectDatasetSnapshot"; snapshotId: string | null }
  | { type: "detachCompanion" }
  | {
      type: "companionAction";
      action: "toggleEngine" | "toggleAccess" | "toggleMulti" | "selectTarget";
    }
  | { type: "selectResultTab"; tabId: number }
  | { type: "pinResultTab"; tabId?: number; pinned?: boolean }
  | { type: "closeResultTab"; tabId: number }
  | { type: "compareResultTabs"; leftTabId: number; rightTabId: number };

export interface QueryResultMsg {
  type: "queryResult";
  resultId?: number;
  columns: ColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  truncated?: boolean;
  truncatedCells?: [number, number][];
  imageCells?: CellImageBadge[];
  sparklinesAutoPaused?: "remote" | "native";
  timeMs: number;
  table?: string;
  contextTable?: string;
  page?: number;
  pageSize?: number;
  sortColumn?: string;
  sortDir?: string;
  filters?: ColumnFilter[];
  highlightRow?: number;
  highlightColumn?: string;
  highlightFieldPath?: string;
  highlightSearch?: HighlightSearch;
  executedSql?: string;
  activeSql?: string;
  exportSql?: string;
  canExport?: boolean;
  backedByResultStore?: boolean;
  disableEditInSql?: boolean;
  preserveView?: boolean;
}

export interface TableCountUpdatedMsg {
  type: "tableCountUpdated";
  table: string;
  rowCount: number;
  rowCountEstimated?: boolean;
  resultId?: number;
}

export interface CellValueMsg {
  type: "cellValue";
  resultId: number;
  row: number;
  col: number;
  value: string | null;
  image?: CellImagePreview;
  imageOmittedReason?: string;
}

export interface ChartResultMsg {
  type: "chartResult";
  resultId: number;
  requestKey: string;
  result?: ChartQueryResult;
  error?: string;
}

export interface SnapshotSavedMsg {
  type: "snapshotSaved";
  rowCount: number;
  colCount: number;
  label: string;
  truncated: boolean;
}

export interface DiffResultMsg {
  type: "diffResult";
  columns: DiffColumnInfo[];
  rows: DiffRow[];
  totalRows: number;
  page: number;
  pageSize: number;
  summary: DiffSummary;
  snapshotLabel: string;
  currentLabel: string;
  snapshotTruncated: boolean;
  currentTruncated: boolean;
  onlyChanges: boolean;
  schemaChanges?: DiffSchemaChanges;
  sharedColumns?: string[];
  keyColumns?: string[];
  autoKeyColumns?: string[];
  duplicateKeys?: boolean;
  engine?: "duckdb" | "memory";
  tables?: DiffTableOption[];
  activeTable?: string;
}

export interface GitContextMsg {
  type: "gitContext";
  ref: string;
  displayRef: string;
  workingFilePath: string;
}

export interface SchemaLoadedMsg {
  type: "schemaLoaded";
  schema: SchemaInfo;
}

export interface DiagramSchemaMsg {
  type: "diagramSchema";
  diagram?: DiagramSchemaData;
  error?: string;
}

export interface HistoryLoadedMsg {
  type: "historyLoaded";
  history: string[];
}

export interface ErrorMsg {
  type: "error";
  message: string;
}

export interface ExportCompleteMsg {
  type: "exportComplete";
  path: string;
}

export interface ExportCancelledMsg {
  type: "exportCancelled";
}

export interface QueryStartedMsg {
  type: "queryStarted";
}

export interface QueryCancelledMsg {
  type: "queryCancelled";
}

export interface CopiedMsg {
  type: "copied";
  message: string;
}

export interface CapabilitiesMsg {
  type: "capabilities";
  hasDripGrep: boolean;
  hasAiChat?: boolean;
}

export interface SettingsUpdatedMsg {
  type: "settingsUpdated";
  settings: ViewerSettings;
}

export interface ColumnSummaryMsg {
  type: "columnSummary";
  resultId: number;
  column: string;
  colIdx?: number;
  summary?: ColumnSummaryStats;
  error?: string;
}

export interface ColumnSparklinesMsg {
  type: "columnSparklines";
  resultId: number;
  sparklines: ColumnSparklineData[];
  requestGen?: number;
}

export interface EngineStateMsg {
  type: "engineState";
  engineKind: "duckdb" | "native";
  sqlDialect: SqlDialect;
  isRemote: boolean;
  remoteDialect?: "mysql" | "postgres";
  canSwitchEngine: boolean;
  switchTarget?: "duckdb" | "native";
  switchBlockedReason?: string;
  fallbackReason?: string;
}

export interface DatasetSnapshotInfo {
  snapshotId: string;
  sequenceNumber: number;
  timestampMs: number;
}

export interface DatasetStateMsg {
  type: "datasetState";
  datasetKind: string;
  badgeLabel: string;
  badgeTooltip: string;
  snapshots?: DatasetSnapshotInfo[];
  activeSnapshotId?: string | null;
}

export interface CompanionModeMsg {
  type: "companionMode";
  active: boolean;
  sourceFileName?: string;
  sourceFilePath?: string;
  targetLabel?: string;
  readOnly?: boolean;
  multiStatement?: boolean;
  canToggleWrite?: boolean;
}

export interface ResultStatusSummary {
  command: string;
  affectedRows: number;
  insertId?: number | string;
  changedRows?: number;
  info?: string;
  warningCount?: number;
  timeMs: number;
}

export interface ResultTabInfo {
  id: number;
  label: string;
  pinned: boolean;
  rowCount: number;
  truncated?: boolean;
  active: boolean;
  isSnapshot?: boolean;
  kind?: "rows" | "status";
  statusSummary?: ResultStatusSummary;
}

export interface StatusResultMsg {
  type: "statusResult";
  tabId: number;
  label: string;
  status: ResultStatusSummary;
  sql?: string;
}

export interface ResultTabsMsg {
  type: "resultTabs";
  tabs: ResultTabInfo[];
  showBar: boolean;
  canPinActive: boolean;
  activePinned: boolean;
  activeTabId: number | null;
}

export interface SessionResetMsg {
  type: "sessionReset";
}

export type WebviewIncomingMessage =
  | QueryResultMsg
  | TableCountUpdatedMsg
  | CellValueMsg
  | ChartResultMsg
  | SnapshotSavedMsg
  | DiffResultMsg
  | SchemaLoadedMsg
  | DiagramSchemaMsg
  | HistoryLoadedMsg
  | ErrorMsg
  | ExportCompleteMsg
  | ExportCancelledMsg
  | QueryStartedMsg
  | QueryCancelledMsg
  | CopiedMsg
  | CapabilitiesMsg
  | SettingsUpdatedMsg
  | ColumnSummaryMsg
  | ColumnSparklinesMsg
  | EngineStateMsg
  | DatasetStateMsg
  | GitContextMsg
  | CompanionModeMsg
  | ResultTabsMsg
  | StatusResultMsg
  | SessionResetMsg;
