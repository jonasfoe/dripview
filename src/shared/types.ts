export interface SchemaColumn {
  name: string;
  type: string;
}

export interface SchemaTable {
  name: string;
  catalog?: string;
  schema?: string;
  tableName?: string;
  rowCount: number;
  rowCountEstimated?: boolean;
  columns: SchemaColumn[];
}

export interface SchemaInfo {
  tables: SchemaTable[];
}

export interface ColumnInfo {
  name: string;
  type: string;
}

export type SortDir = "ASC" | "DESC";

export const PAGE_SIZE = 500;
export const PAGE_SIZE_OPTIONS = [100, 500, 1000, 5000] as const;
export const MAX_QUERY_ROWS = 10_000;
export const MAX_GRID_CELL_CHARS = 1_000;
export const CHART_MAX_ROWS = 2_000;
export const MAX_DIFF_CELL_CHARS = 300;
export const DEFAULT_MAX_AUTO_COL_WIDTH = 380;
export const MIN_AUTO_COL_WIDTH = 120;
export const MAX_AUTO_COL_WIDTH = 1200;

export interface ViewerSettings {
  semanticTypeColoring: boolean;
  columnHoverHighlight: boolean;
  maxAutoColumnWidth: number;
}

export const DEFAULT_VIEWER_SETTINGS: ViewerSettings = {
  semanticTypeColoring: true,
  columnHoverHighlight: true,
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
  "vortex",
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "mzpeak",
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
  "vortex",
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "mzpeak",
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
 * Strip trailing unquoted statement-terminating semicolons (even if followed by
 * trailing whitespace or SQL comments) so a query can be wrapped in `COPY (...)`.
 */
export function normalizeSqlForCopy(sql: string): string {
  const len = sql.length;
  let i = 0;
  let trailingSemis: number[] = [];
  let hasCode = false;

  while (i < len) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === ";") {
      if (hasCode) {
        trailingSemis.push(i);
      }
      i++;
      continue;
    }
    trailingSemis = [];
    hasCode = true;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < len) {
        if (sql[i] === q) {
          if (sql[i + 1] === q) i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "$") {
      const tagMatch = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx !== -1) {
          i = closeIdx + tag.length;
          continue;
        }
      }
    }
    i++;
  }

  if (!hasCode) {
    return "";
  }
  if (trailingSemis.length === 0) {
    return sql.trim();
  }
  const drop = new Set(trailingSemis);
  let out = "";
  for (let idx = 0; idx < len; idx++) {
    if (!drop.has(idx)) out += sql[idx];
  }
  return out.trim();
}

export const NUMERIC_TYPE_RE =
  /\b(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|INT|INT1|INT2|INT4|INT8|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL)\b/i;

export function isNumericColumnType(type: string): boolean {
  return NUMERIC_TYPE_RE.test(type);
}

export type ColumnTypeFamily = "number" | "bool" | "date" | "complex" | "text";

const COMPLEX_TYPE_RE =
  /\b(?:STRUCT|LIST|MAP|JSON|UNION|ARRAY|VARIANT)\b|\[\s*\d*\s*\]/i;
const BOOL_TYPE_RE = /^\s*(?:BOOL|BOOLEAN)\b/i;
const DATE_TYPE_RE = /\b(?:DATE|TIME|TIMESTAMP|TIMESTAMPTZ|INTERVAL)\b/i;

export function getColumnTypeFamily(type: string): ColumnTypeFamily {
  if (COMPLEX_TYPE_RE.test(type)) return "complex";
  if (BOOL_TYPE_RE.test(type)) return "bool";
  if (DATE_TYPE_RE.test(type)) return "date";
  if (isNumericColumnType(type)) return "number";
  return "text";
}

function tryParseBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function tryParseFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toBoolRank(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return 1;
    if (lower === "false") return 0;
  }
  return null;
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
  const r2 = Math.max(0, Math.min(Math.max(range.minRow, range.maxRow), rowCount - 1));
  const c1 = Math.max(0, Math.min(range.minCol, range.maxCol, colCount - 1));
  const c2 = Math.max(0, Math.min(Math.max(range.minCol, range.maxCol), colCount - 1));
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

export type DiffRowStatus = "added" | "removed" | "changed" | "unchanged";

export interface DiffChangedCell {
  col: number;
  oldVal: unknown;
  newVal: unknown;
}

export interface DiffRow {
  rowIndex: number;
  status: DiffRowStatus;
  cells: unknown[];
  changedCells?: DiffChangedCell[];
}

export interface DiffSummary {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
}

export interface TableDiffResult {
  columns: ColumnInfo[];
  rows: DiffRow[];
  summary: DiffSummary;
}

function diffValuesEqual(a: unknown, b: unknown): boolean {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull && bNull;
  if (typeof a === typeof b) return a === b;
  return String(a) === String(b);
}

export function truncateDiffCell(
  value: unknown,
  maxChars = MAX_DIFF_CELL_CHARS
): unknown {
  if (typeof value === "string" && value.length > maxChars) {
    return value.slice(0, maxChars) + "…";
  }
  return value;
}

export function computeTableDiff(
  snapCols: readonly ColumnInfo[],
  snapRows: readonly unknown[][],
  currCols: readonly ColumnInfo[],
  currRows: readonly unknown[][]
): TableDiffResult {
  const columns =
    currCols.length > 0 ? [...currCols] : [...snapCols];
  if (snapCols.length > columns.length) {
    columns.push(...snapCols.slice(columns.length));
  }

  let added = 0;
  let removed = 0;
  let changed = 0;
  let unchanged = 0;
  const rows: DiffRow[] = [];
  const maxRows = Math.max(snapRows.length, currRows.length);

  for (let i = 0; i < maxRows; i++) {
    const snapRow = snapRows[i] as unknown[] | undefined;
    const currRow = currRows[i] as unknown[] | undefined;

    if (!snapRow && currRow) {
      added++;
      rows.push({ rowIndex: i, status: "added", cells: currRow });
    } else if (snapRow && !currRow) {
      removed++;
      rows.push({ rowIndex: i, status: "removed", cells: snapRow });
    } else if (snapRow && currRow) {
      const changedCells: DiffChangedCell[] = [];
      const maxCells = Math.max(
        snapRow.length,
        currRow.length,
        columns.length
      );
      for (let c = 0; c < maxCells; c++) {
        const oldVal = snapRow[c];
        const newVal = currRow[c];
        if (!diffValuesEqual(oldVal, newVal)) {
          changedCells.push({
            col: c,
            oldVal: oldVal === undefined ? null : oldVal,
            newVal: newVal === undefined ? null : newVal,
          });
        }
      }
      if (changedCells.length > 0) {
        changed++;
        rows.push({
          rowIndex: i,
          status: "changed",
          cells: currRow,
          changedCells,
        });
      } else {
        unchanged++;
        rows.push({ rowIndex: i, status: "unchanged", cells: currRow });
      }
    }
  }

  return {
    columns,
    rows,
    summary: { added, removed, changed, unchanged },
  };
}

export type ExtensionMessage =
  | { type: "ready" }
  | { type: "getSchema" }
  | { type: "refresh" }
  | {
      type: "selectTable";
      table: string;
      page?: number;
      pageSize?: number;
      sortColumn?: string | null;
      sortDir?: SortDir;
    }
  | { type: "runQuery"; sql: string }
  | { type: "cancelQuery" }
  | {
      type: "getQueryPage";
      resultId: number;
      page?: number;
      pageSize?: number;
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
    }
  | {
      type: "countTableRows";
      table: string;
      resultId?: number;
    }
  | { type: "getChartData"; resultId?: number }
  | { type: "takeSnapshot"; resultId?: number }
  | { type: "compareSnapshot"; resultId?: number; onlyChanges?: boolean }
  | {
      type: "getDiffPage";
      page?: number;
      pageSize?: number;
      onlyChanges?: boolean;
    }
  | { type: "summarize"; table: string }
  | { type: "describeTable"; table: string }
  | {
      type: "exportToFile";
      format: "csv" | "parquet" | "json";
      resultId?: number;
      sql?: string;
    }
  | { type: "getHistory" }
  | { type: "requestAttachFile" }
  | { type: "openAiChat" }
  | { type: "searchInDripGrep"; column: string; value?: string }
  | { type: "searchColumnInDripGrep"; column: string };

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
  timeMs: number;
  table?: string;
  contextTable?: string;
  page?: number;
  pageSize?: number;
  sortColumn?: string;
  sortDir?: string;
  highlightRow?: number;
  highlightColumn?: string;
  highlightFieldPath?: string;
  highlightSearch?: HighlightSearch;
  executedSql?: string;
  activeSql?: string;
  exportSql?: string;
  canExport?: boolean;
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
}

export interface ChartDataMsg {
  type: "chartData";
  resultId: number;
  columns: ColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  truncated: boolean;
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
  columns: ColumnInfo[];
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
}

export interface SchemaLoadedMsg {
  type: "schemaLoaded";
  schema: SchemaInfo;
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

export type WebviewIncomingMessage =
  | QueryResultMsg
  | TableCountUpdatedMsg
  | CellValueMsg
  | ChartDataMsg
  | SnapshotSavedMsg
  | DiffResultMsg
  | SchemaLoadedMsg
  | HistoryLoadedMsg
  | ErrorMsg
  | ExportCompleteMsg
  | ExportCancelledMsg
  | QueryCancelledMsg
  | CopiedMsg
  | CapabilitiesMsg
  | SettingsUpdatedMsg;
