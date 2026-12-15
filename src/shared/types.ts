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

export type DiffColumnStatus =
  | "unchanged"
  | "added"
  | "removed"
  | "type_changed";

export interface DiffColumnInfo extends ColumnInfo {
  status?: DiffColumnStatus;
  oldType?: string;
}

export interface DiffSchemaChanges {
  added: string[];
  removed: string[];
  typeChanged: { name: string; oldType: string; newType: string }[];
}

export interface AlignedDiffColumn extends DiffColumnInfo {
  leftIdx: number;
  rightIdx: number;
}

export interface AlignedDiffSchema {
  columns: AlignedDiffColumn[];
  schemaChanges: DiffSchemaChanges;
  sharedColumns: string[];
}

export interface DiffTableOption {
  name: string;
  status: "both" | "added" | "removed";
}

export interface TableDiffOptions {
  keyColumns?: readonly string[];
}

export interface GitRevisionContext {
  workingFilePath: string;
  ref: string;
  displayRef: string;
}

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
  columns: DiffColumnInfo[];
  rows: DiffRow[];
  summary: DiffSummary;
  schemaChanges: DiffSchemaChanges;
  sharedColumns: string[];
  keyColumns: string[];
  duplicateKeys?: boolean;
}

export function diffValuesEqual(a: unknown, b: unknown): boolean {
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

function normalizeDiffColumnType(type: string): string {
  return type.trim().toUpperCase();
}

export function alignDiffColumns(
  leftCols: readonly ColumnInfo[],
  rightCols: readonly ColumnInfo[]
): AlignedDiffSchema {
  const leftQueues = new Map<string, number[]>();
  leftCols.forEach((col, idx) => {
    const q = leftQueues.get(col.name);
    if (q) q.push(idx);
    else leftQueues.set(col.name, [idx]);
  });

  const usedLeft = new Set<number>();
  const columns: AlignedDiffColumn[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const typeChanged: { name: string; oldType: string; newType: string }[] = [];
  const sharedColumns: string[] = [];

  rightCols.forEach((rCol, rightIdx) => {
    const q = leftQueues.get(rCol.name);
    const leftIdx = q && q.length > 0 ? q.shift()! : -1;
    if (leftIdx === -1) {
      added.push(rCol.name);
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "added",
        leftIdx: -1,
        rightIdx,
      });
      return;
    }
    usedLeft.add(leftIdx);
    const lCol = leftCols[leftIdx];
    sharedColumns.push(rCol.name);
    const sameType =
      normalizeDiffColumnType(lCol.type) === normalizeDiffColumnType(rCol.type);
    if (sameType) {
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "unchanged",
        leftIdx,
        rightIdx,
      });
    } else {
      typeChanged.push({
        name: rCol.name,
        oldType: lCol.type,
        newType: rCol.type,
      });
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "type_changed",
        oldType: lCol.type,
        leftIdx,
        rightIdx,
      });
    }
  });

  leftCols.forEach((lCol, leftIdx) => {
    if (usedLeft.has(leftIdx)) return;
    removed.push(lCol.name);
    columns.push({
      name: lCol.name,
      type: lCol.type,
      status: "removed",
      oldType: lCol.type,
      leftIdx,
      rightIdx: -1,
    });
  });

  return {
    columns,
    schemaChanges: { added, removed, typeChanged },
    sharedColumns,
  };
}

function buildDiffRowCells(
  alignedCols: readonly AlignedDiffColumn[],
  leftRow: readonly unknown[] | undefined,
  rightRow: readonly unknown[] | undefined
): unknown[] {
  return alignedCols.map((col) => {
    if (rightRow && col.rightIdx >= 0) {
      const v = rightRow[col.rightIdx];
      return v === undefined ? null : v;
    }
    if (leftRow && col.leftIdx >= 0) {
      const v = leftRow[col.leftIdx];
      return v === undefined ? null : v;
    }
    return null;
  });
}

function encodeDiffKeyTuple(
  row: readonly unknown[],
  colIndices: readonly number[]
): string {
  const parts = colIndices.map((idx) => {
    const v = row[idx];
    return v === null || v === undefined ? "\0NULL" : `V:${String(v)}`;
  });
  return JSON.stringify(parts);
}

function buildMatchedDiffRow(
  rowIndex: number,
  alignedCols: readonly AlignedDiffColumn[],
  snapRow: readonly unknown[],
  currRow: readonly unknown[]
): DiffRow {
  const changedCells: DiffChangedCell[] = [];
  for (let c = 0; c < alignedCols.length; c++) {
    const col = alignedCols[c];
    if (col.leftIdx < 0 || col.rightIdx < 0) continue;
    const oldVal = snapRow[col.leftIdx];
    const newVal = currRow[col.rightIdx];
    if (!diffValuesEqual(oldVal, newVal)) {
      changedCells.push({
        col: c,
        oldVal: oldVal === undefined ? null : oldVal,
        newVal: newVal === undefined ? null : newVal,
      });
    }
  }
  const cells = buildDiffRowCells(alignedCols, snapRow, currRow);
  if (changedCells.length > 0) {
    return {
      rowIndex,
      status: "changed",
      cells,
      changedCells,
    };
  }
  return {
    rowIndex,
    status: "unchanged",
    cells,
  };
}

const IN_MEMORY_EXACT_KEY_RE = /^(?:id|uuid|guid|pk|key|primary_key)$/i;
const IN_MEMORY_SUFFIX_KEY_RE = /(?:_id|_uuid|_key|_code|Id|Key|Code)$/;

export function detectInMemoryAutoKey(
  snapCols: readonly ColumnInfo[],
  snapRows: readonly unknown[][],
  currCols: readonly ColumnInfo[],
  currRows: readonly unknown[][],
  sharedColumns?: readonly string[]
): string[] {
  if (snapRows.length === 0 || currRows.length === 0) return [];
  const shared =
    sharedColumns ?? alignDiffColumns(snapCols, currCols).sharedColumns;
  if (shared.length === 0) return [];

  const tier1: string[] = [];
  const tier2: string[] = [];
  for (const name of shared) {
    if (IN_MEMORY_EXACT_KEY_RE.test(name)) tier1.push(name);
    else if (IN_MEMORY_SUFFIX_KEY_RE.test(name)) tier2.push(name);
  }
  const candidates = [...tier1, ...tier2].slice(0, 3);
  if (candidates.length === 0) return [];

  const isUniqueNonNull = (
    rows: readonly unknown[][],
    colIdx: number
  ): boolean => {
    if (colIdx < 0) return false;
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const val = rows[i]?.[colIdx];
      if (val === null || val === undefined) return false;
      const key = String(val);
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  };

  for (const col of candidates) {
    const leftIdx = snapCols.findIndex((c) => c.name === col);
    const rightIdx = currCols.findIndex((c) => c.name === col);
    if (
      isUniqueNonNull(snapRows, leftIdx) &&
      isUniqueNonNull(currRows, rightIdx)
    ) {
      return [col];
    }
  }
  return [];
}

export function computeTableDiff(
  snapCols: readonly ColumnInfo[],
  snapRows: readonly unknown[][],
  currCols: readonly ColumnInfo[],
  currRows: readonly unknown[][],
  opts?: TableDiffOptions
): TableDiffResult {
  const aligned = alignDiffColumns(snapCols, currCols);
  const columns: DiffColumnInfo[] = aligned.columns.map(
    ({ name, type, status, oldType }) => ({
      name,
      type,
      ...(status ? { status } : {}),
      ...(oldType !== undefined ? { oldType } : {}),
    })
  );

  const sharedSet = new Set(aligned.sharedColumns);
  const keyColumns: string[] = [];
  if (opts?.keyColumns) {
    const seen = new Set<string>();
    for (const k of opts.keyColumns) {
      if (sharedSet.has(k) && !seen.has(k)) {
        seen.add(k);
        keyColumns.push(k);
      }
    }
  }

  let added = 0;
  let removed = 0;
  let changed = 0;
  let unchanged = 0;

  if (keyColumns.length === 0) {
    const rows: DiffRow[] = [];
    const maxRows = Math.max(snapRows.length, currRows.length);
    for (let i = 0; i < maxRows; i++) {
      const snapRow = snapRows[i] as unknown[] | undefined;
      const currRow = currRows[i] as unknown[] | undefined;

      if (!snapRow && currRow) {
        added++;
        rows.push({
          rowIndex: i,
          status: "added",
          cells: buildDiffRowCells(aligned.columns, undefined, currRow),
        });
      } else if (snapRow && !currRow) {
        removed++;
        rows.push({
          rowIndex: i,
          status: "removed",
          cells: buildDiffRowCells(aligned.columns, snapRow, undefined),
        });
      } else if (snapRow && currRow) {
        const dr = buildMatchedDiffRow(i, aligned.columns, snapRow, currRow);
        if (dr.status === "changed") changed++;
        else unchanged++;
        rows.push(dr);
      }
    }

    return {
      columns,
      rows,
      summary: { added, removed, changed, unchanged },
      schemaChanges: aligned.schemaChanges,
      sharedColumns: aligned.sharedColumns,
      keyColumns: [],
    };
  }

  const alignedByName = new Map<string, AlignedDiffColumn>();
  for (const col of aligned.columns) {
    if (col.leftIdx >= 0 && col.rightIdx >= 0 && !alignedByName.has(col.name)) {
      alignedByName.set(col.name, col);
    }
  }
  const leftKeyIndices = keyColumns.map((k) => alignedByName.get(k)!.leftIdx);
  const rightKeyIndices = keyColumns.map((k) => alignedByName.get(k)!.rightIdx);

  let duplicateKeys = false;
  const leftOccCounts = new Map<string, number>();
  const leftMap = new Map<
    string,
    { rowIndex: number; row: readonly unknown[] }
  >();
  for (let i = 0; i < snapRows.length; i++) {
    const row = snapRows[i];
    const baseKey = encodeDiffKeyTuple(row, leftKeyIndices);
    const occ = (leftOccCounts.get(baseKey) ?? 0) + 1;
    leftOccCounts.set(baseKey, occ);
    if (occ > 1) duplicateKeys = true;
    leftMap.set(`${baseKey}#${occ}`, { rowIndex: i, row });
  }

  const rightOccCounts = new Map<string, number>();
  const matchedLeftKeys = new Set<string>();
  const entries: { sortPos: number; order: number; diffRow: DiffRow }[] = [];

  for (let i = 0; i < currRows.length; i++) {
    const currRow = currRows[i];
    const baseKey = encodeDiffKeyTuple(currRow, rightKeyIndices);
    const occ = (rightOccCounts.get(baseKey) ?? 0) + 1;
    rightOccCounts.set(baseKey, occ);
    if (occ > 1) duplicateKeys = true;
    const composite = `${baseKey}#${occ}`;
    const leftEntry = leftMap.get(composite);
    if (leftEntry) {
      matchedLeftKeys.add(composite);
      const dr = buildMatchedDiffRow(
        i,
        aligned.columns,
        leftEntry.row,
        currRow
      );
      if (dr.status === "changed") changed++;
      else unchanged++;
      entries.push({ sortPos: i, order: 1, diffRow: dr });
    } else {
      added++;
      entries.push({
        sortPos: i,
        order: 1,
        diffRow: {
          rowIndex: i,
          status: "added",
          cells: buildDiffRowCells(aligned.columns, undefined, currRow),
        },
      });
    }
  }

  for (const [composite, leftEntry] of leftMap) {
    if (matchedLeftKeys.has(composite)) continue;
    removed++;
    entries.push({
      sortPos: leftEntry.rowIndex,
      order: 0,
      diffRow: {
        rowIndex: leftEntry.rowIndex,
        status: "removed",
        cells: buildDiffRowCells(aligned.columns, leftEntry.row, undefined),
      },
    });
  }

  entries.sort((a, b) =>
    a.sortPos !== b.sortPos ? a.sortPos - b.sortPos : a.order - b.order
  );

  return {
    columns,
    rows: entries.map((e) => e.diffRow),
    summary: { added, removed, changed, unchanged },
    schemaChanges: aligned.schemaChanges,
    sharedColumns: aligned.sharedColumns,
    keyColumns,
    ...(duplicateKeys ? { duplicateKeys: true } : {}),
  };
}

export type ColumnFilterOp =
  | "eq"
  | "neq"
  | "contains"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_null"
  | "is_not_null";

export interface ColumnFilter {
  id: string;
  column: string;
  op: ColumnFilterOp;
  value?: string;
  columnType?: string;
}

export type SqlDialect = "duckdb" | "postgres" | "mysql";

export function isNullFilterOp(op: ColumnFilterOp): boolean {
  return op === "is_null" || op === "is_not_null";
}

export function escapeSqlStringLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export function escapeSqlLikePattern(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function quoteIdentForDialect(
  name: string,
  dialect: SqlDialect = "duckdb"
): string {
  if (dialect === "mysql") {
    return `\`${name.replace(/`/g, "``")}\``;
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteTableRefForDialect(
  table: string,
  schemaTables?: readonly SchemaTable[],
  dialect: SqlDialect = "duckdb"
): string {
  const entry = schemaTables?.find((t) => t.name === table);
  if (dialect === "mysql") {
    if (entry?.schema && entry.schema !== "main" && entry.tableName) {
      return `${quoteIdentForDialect(entry.schema, "mysql")}.${quoteIdentForDialect(entry.tableName, "mysql")}`;
    }
    return quoteIdentForDialect(entry?.tableName ?? entry?.name ?? table, "mysql");
  }
  if (dialect === "postgres") {
    if (entry) {
      if (entry.catalog && entry.tableName) {
        if (entry.schema && entry.schema !== "main") {
          return `${quoteIdentForDialect(entry.catalog, "postgres")}.${quoteIdentForDialect(entry.schema, "postgres")}.${quoteIdentForDialect(entry.tableName, "postgres")}`;
        }
        return `${quoteIdentForDialect(entry.catalog, "postgres")}.${quoteIdentForDialect(entry.tableName, "postgres")}`;
      }
      if (entry.schema && entry.schema !== "main" && entry.tableName) {
        return `${quoteIdentForDialect(entry.schema, "postgres")}.${quoteIdentForDialect(entry.tableName, "postgres")}`;
      }
      return quoteIdentForDialect(entry.tableName ?? entry.name, "postgres");
    }
    const dot = table.indexOf(".");
    if (dot > 0 && dot < table.length - 1) {
      return `${quoteIdentForDialect(table.slice(0, dot), "postgres")}.${quoteIdentForDialect(table.slice(dot + 1), "postgres")}`;
    }
    return quoteIdentForDialect(table, "postgres");
  }
  if (entry) {
    if (entry.catalog && entry.tableName) {
      if (entry.catalog === "temp") {
        return `${quoteIdentForDialect("temp", "duckdb")}.${quoteIdentForDialect("main", "duckdb")}.${quoteIdentForDialect(entry.tableName, "duckdb")}`;
      }
      if (entry.schema && entry.schema !== "main") {
        return `${quoteIdentForDialect(entry.catalog, "duckdb")}.${quoteIdentForDialect(entry.schema, "duckdb")}.${quoteIdentForDialect(entry.tableName, "duckdb")}`;
      }
      return `${quoteIdentForDialect(entry.catalog, "duckdb")}.${quoteIdentForDialect(entry.tableName, "duckdb")}`;
    }
    if (entry.schema && entry.schema !== "main" && entry.tableName) {
      return `${quoteIdentForDialect(entry.schema, "duckdb")}.${quoteIdentForDialect(entry.tableName, "duckdb")}`;
    }
    return quoteIdentForDialect(entry.tableName ?? entry.name, "duckdb");
  }
  return quoteIdentForDialect(table, "duckdb");
}

const FINITE_NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function formatFilterLiteralSql(
  filter: Pick<ColumnFilter, "value" | "columnType">,
  _dialect: SqlDialect = "duckdb"
): string {
  const raw = filter.value ?? "";
  const trimmed = raw.trim();
  const colType = filter.columnType ?? "";
  if (isNumericColumnType(colType) && FINITE_NUMERIC_LITERAL_RE.test(trimmed)) {
    return trimmed;
  }
  if (getColumnTypeFamily(colType) === "bool") {
    const lower = trimmed.toLowerCase();
    if (lower === "true") return "TRUE";
    if (lower === "false") return "FALSE";
  }
  return escapeSqlStringLiteral(raw);
}

export function buildFilterPredicateSql(
  filter: ColumnFilter,
  opts?: { dialect?: SqlDialect }
): string {
  const dialect = opts?.dialect ?? "duckdb";
  const qCol = quoteIdentForDialect(filter.column, dialect);
  switch (filter.op) {
    case "is_null":
      return `${qCol} IS NULL`;
    case "is_not_null":
      return `${qCol} IS NOT NULL`;
    case "eq":
      return `${qCol} = ${formatFilterLiteralSql(filter, dialect)}`;
    case "neq":
      return `${qCol} != ${formatFilterLiteralSql(filter, dialect)}`;
    case "gt":
      return `${qCol} > ${formatFilterLiteralSql(filter, dialect)}`;
    case "gte":
      return `${qCol} >= ${formatFilterLiteralSql(filter, dialect)}`;
    case "lt":
      return `${qCol} < ${formatFilterLiteralSql(filter, dialect)}`;
    case "lte":
      return `${qCol} <= ${formatFilterLiteralSql(filter, dialect)}`;
    case "contains": {
      const patternLit = escapeSqlStringLiteral(
        `%${escapeSqlLikePattern(filter.value ?? "")}%`
      );
      if (dialect === "mysql") {
        return `LOWER(CAST(${qCol} AS CHAR)) LIKE LOWER(${patternLit}) ESCAPE '\\\\'`;
      }
      return `CAST(${qCol} AS VARCHAR) ILIKE ${patternLit} ESCAPE '\\'`;
    }
  }
}

export function buildWhereClauseSql(
  filters: readonly ColumnFilter[] | undefined,
  opts?: { dialect?: SqlDialect }
): string {
  if (!filters || filters.length === 0) return "";
  return `WHERE ${filters.map((f) => buildFilterPredicateSql(f, opts)).join(" AND ")}`;
}

export function upsertColumnFilter(
  filters: readonly ColumnFilter[],
  next: ColumnFilter
): ColumnFilter[] {
  const existingIdx = filters.findIndex((f) => f.id === next.id);
  if (existingIdx !== -1) {
    const updated = [...filters];
    updated[existingIdx] = next;
    return updated;
  }
  const nextVal = next.value ?? "";
  const filtered = filters.filter((f) => {
    if (f.column !== next.column) return true;
    switch (next.op) {
      case "is_null":
        return false;
      case "eq":
        if (f.op === "is_null" || f.op === "eq") return false;
        if (f.op === "neq" && (f.value ?? "") === nextVal) return false;
        return true;
      case "is_not_null":
        return f.op !== "is_null" && f.op !== "is_not_null";
      case "neq":
        if (f.op === "is_null") return false;
        if (f.op === "neq" && (f.value ?? "") === nextVal) return false;
        return true;
      case "gt":
      case "gte":
        return f.op !== "is_null" && f.op !== "gt" && f.op !== "gte";
      case "lt":
      case "lte":
        return f.op !== "is_null" && f.op !== "lt" && f.op !== "lte";
      case "contains":
        if (f.op === "is_null") return false;
        if (f.op === "contains" && (f.value ?? "") === nextVal) return false;
        return true;
    }
  });
  return [...filtered, next];
}

export function removeColumnFilter(
  filters: readonly ColumnFilter[],
  id: string
): ColumnFilter[] {
  return filters.filter((f) => f.id !== id);
}

export function removeColumnFiltersForColumn(
  filters: readonly ColumnFilter[],
  column: string
): ColumnFilter[] {
  return filters.filter((f) => f.column !== column);
}

export function filtersEqual(
  a: readonly ColumnFilter[] | undefined,
  b: readonly ColumnFilter[] | undefined
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    const fa = listA[i];
    const fb = listB[i];
    if (
      fa.id !== fb.id ||
      fa.column !== fb.column ||
      fa.op !== fb.op ||
      (fa.value ?? "") !== (fb.value ?? "")
    ) {
      return false;
    }
  }
  return true;
}

export function formatFilterChipLabel(
  filter: ColumnFilter,
  maxValLen = 24
): { text: string; title: string } {
  const col = filter.column;
  if (filter.op === "is_null") {
    const label = `${col} IS NULL`;
    return { text: label, title: label };
  }
  if (filter.op === "is_not_null") {
    const label = `${col} IS NOT NULL`;
    return { text: label, title: label };
  }
  const opLabel: Record<Exclude<ColumnFilterOp, "is_null" | "is_not_null">, string> = {
    eq: "=",
    neq: "!=",
    contains: "contains",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
  };
  const raw = filter.value ?? "";
  const colType = filter.columnType ?? "";
  const isBare =
    (isNumericColumnType(colType) &&
      FINITE_NUMERIC_LITERAL_RE.test(raw.trim())) ||
    (getColumnTypeFamily(colType) === "bool" &&
      (raw.trim().toLowerCase() === "true" ||
        raw.trim().toLowerCase() === "false"));
  const fullVal = isBare ? raw.trim() : `'${raw}'`;
  const clippedRaw =
    raw.length > maxValLen ? raw.slice(0, maxValLen) + "…" : raw;
  const shortVal = isBare ? clippedRaw.trim() : `'${clippedRaw}'`;
  return {
    text: `${col} ${opLabel[filter.op]} ${shortVal}`,
    title: `${col} ${opLabel[filter.op]} ${fullVal}`,
  };
}

function compareValuesForFilter(
  cellValue: unknown,
  targetRaw: string,
  colType: string
): number {
  if (isNumericColumnType(colType)) {
    const biA = tryParseBigInt(cellValue);
    const biB = tryParseBigInt(targetRaw);
    if (biA !== null && biB !== null) {
      return biA < biB ? -1 : biA > biB ? 1 : 0;
    }
    const na = tryParseFiniteNumber(cellValue);
    const nb = tryParseFiniteNumber(targetRaw);
    if (na !== null && nb !== null) {
      return na < nb ? -1 : na > nb ? 1 : 0;
    }
  }
  if (getColumnTypeFamily(colType) === "bool") {
    const ba = toBoolRank(cellValue);
    const bb = toBoolRank(targetRaw);
    if (ba !== null && bb !== null) {
      return ba - bb;
    }
  }
  const sa = String(cellValue);
  return sa < targetRaw ? -1 : sa > targetRaw ? 1 : 0;
}

export function matchesColumnFilter(
  cellValue: unknown,
  filter: ColumnFilter,
  columnType = filter.columnType ?? ""
): boolean {
  const isNull = cellValue === null || cellValue === undefined;
  if (filter.op === "is_null") return isNull;
  if (filter.op === "is_not_null") return !isNull;
  if (isNull) return false;
  const target = filter.value ?? "";
  if (filter.op === "contains") {
    return String(cellValue).toLowerCase().includes(target.toLowerCase());
  }
  const cmp = compareValuesForFilter(cellValue, target, columnType);
  switch (filter.op) {
    case "eq":
      return cmp === 0;
    case "neq":
      return cmp !== 0;
    case "gt":
      return cmp > 0;
    case "gte":
      return cmp >= 0;
    case "lt":
      return cmp < 0;
    case "lte":
      return cmp <= 0;
  }
}

export function filterRowsByColumnFilters(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  filters: readonly ColumnFilter[] | undefined
): unknown[][] {
  if (!filters || filters.length === 0) return [...rows];
  const resolved = filters
    .map((f) => {
      const colIdx = columns.findIndex((c) => c.name === f.column);
      return colIdx === -1
        ? null
        : { filter: f, colIdx, colType: f.columnType ?? columns[colIdx].type };
    })
    .filter(
      (x): x is { filter: ColumnFilter; colIdx: number; colType: string } =>
        x !== null
    );
  if (resolved.length === 0) return [...rows];
  return rows.filter((row) =>
    resolved.every(({ filter, colIdx, colType }) =>
      matchesColumnFilter(row[colIdx], filter, colType)
    )
  );
}

export interface ColumnHistogramBin {
  low: number;
  high: number;
  count: number;
  lowLabel?: string;
  highLabel?: string;
}

export interface ColumnTopValue {
  value: string;
  count: number;
  pct: number;
}

export interface ColumnSummaryStats {
  column: string;
  columnType: string;
  typeFamily: ColumnTypeFamily;
  scope: "table" | "filtered_table" | "query" | "memory";
  totalRows: number;
  nonNullCount: number;
  nullCount: number;
  emptyStringCount?: number;
  distinctCount: number | null;
  distinctEstimated?: boolean;
  min?: string | null;
  max?: string | null;
  mean?: number | null;
  stdDev?: number | null;
  p25?: number | null;
  median?: number | null;
  p75?: number | null;
  sum?: number | null;
  zeroCount?: number;
  negativeCount?: number;
  histogram?: ColumnHistogramBin[];
  histogramKind?: "numeric" | "date";
  minLength?: number | null;
  avgLength?: number | null;
  maxLength?: number | null;
  topValues?: ColumnTopValue[];
  otherCount?: number;
  truncated?: boolean;
}

export function isBucketableDateColumnType(type: string): boolean {
  return /\b(?:DATE|TIMESTAMP|TIMESTAMPTZ)\b/i.test(type) && !/\bINTERVAL\b/i.test(type);
}

export function formatDateBucketLabel(ms: number, includeTime: boolean): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const iso = d.toISOString();
  return includeTime ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

function computeQuantileSorted(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function buildTopValuesFromMap(
  counts: Map<string, number>,
  totalRows: number,
  nonNullCount: number,
  limit = 10
): { topValues: ColumnTopValue[]; otherCount: number } {
  const entries = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const top = entries.slice(0, limit).map(([value, count]) => ({
    value,
    count,
    pct: totalRows > 0 ? (count / totalRows) * 100 : 0,
  }));
  const topSum = top.reduce((acc, item) => acc + item.count, 0);
  return {
    topValues: top,
    otherCount: Math.max(0, nonNullCount - topSum),
  };
}

export function computeColumnSummaryInMemory(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  columnName: string,
  opts?: { scope?: ColumnSummaryStats["scope"]; truncated?: boolean }
): ColumnSummaryStats | null {
  const colIdx = columns.findIndex((c) => c.name === columnName);
  if (colIdx === -1) return null;
  const col = columns[colIdx];
  const typeFamily = getColumnTypeFamily(col.type);
  const totalRows = rows.length;
  let nullCount = 0;
  let nonNullCount = 0;
  let emptyStringCount = 0;
  const distinctMap = new Map<string, number>();

  const numValues: number[] = [];
  let sum = 0;
  let zeroCount = 0;
  let negativeCount = 0;

  let minLength: number | null = null;
  let maxLength: number | null = null;
  let totalLength = 0;

  const datePoints: { ms: number; raw: string }[] = [];

  for (let i = 0; i < totalRows; i++) {
    const val = rows[i]?.[colIdx];
    if (val === null || val === undefined) {
      nullCount++;
      continue;
    }
    nonNullCount++;
    const strVal = String(val);
    distinctMap.set(strVal, (distinctMap.get(strVal) ?? 0) + 1);

    if (typeFamily === "number") {
      const n =
        typeof val === "bigint"
          ? Number(val)
          : tryParseFiniteNumber(val);
      if (n !== null && Number.isFinite(n)) {
        numValues.push(n);
        sum += n;
        if (n === 0) zeroCount++;
        if (n < 0) negativeCount++;
      }
    } else if (typeFamily === "text") {
      if (strVal === "") emptyStringCount++;
      const len = strVal.length;
      totalLength += len;
      if (minLength === null || len < minLength) minLength = len;
      if (maxLength === null || len > maxLength) maxLength = len;
    } else if (typeFamily === "date") {
      const ms = Date.parse(strVal);
      if (Number.isFinite(ms)) {
        datePoints.push({ ms, raw: strVal });
      }
    }
  }

  const distinctCount = distinctMap.size;
  const base: ColumnSummaryStats = {
    column: col.name,
    columnType: col.type,
    typeFamily,
    scope: opts?.scope ?? "memory",
    totalRows,
    nonNullCount,
    nullCount,
    distinctCount,
    truncated: opts?.truncated || undefined,
  };

  if (typeFamily === "number") {
    if (numValues.length > 0) {
      const sorted = [...numValues].sort((a, b) => a - b);
      const minNum = sorted[0];
      const maxNum = sorted[sorted.length - 1];
      const mean = sum / sorted.length;
      let stdDev: number | null = null;
      if (sorted.length >= 2) {
        let sq = 0;
        for (const v of sorted) {
          const d = v - mean;
          sq += d * d;
        }
        stdDev = Math.sqrt(sq / (sorted.length - 1));
      }
      base.min = String(minNum);
      base.max = String(maxNum);
      base.mean = mean;
      base.stdDev = stdDev;
      base.p25 = computeQuantileSorted(sorted, 0.25);
      base.median = computeQuantileSorted(sorted, 0.5);
      base.p75 = computeQuantileSorted(sorted, 0.75);
      base.sum = sum;
      base.zeroCount = zeroCount;
      base.negativeCount = negativeCount;

      if (minNum < maxNum) {
        const binCount = 16;
        const step = (maxNum - minNum) / binCount;
        const bins: ColumnHistogramBin[] = Array.from({ length: binCount }, (_, idx) => ({
          low: minNum + idx * step,
          high: idx === binCount - 1 ? maxNum : minNum + (idx + 1) * step,
          count: 0,
        }));
        for (const v of sorted) {
          const idx = Math.min(binCount - 1, Math.max(0, Math.floor((v - minNum) / step)));
          bins[idx].count++;
        }
        base.histogram = bins;
        base.histogramKind = "numeric";
      }
    } else {
      base.min = null;
      base.max = null;
      base.mean = null;
      base.stdDev = null;
      base.p25 = null;
      base.median = null;
      base.p75 = null;
      base.sum = null;
      base.zeroCount = 0;
      base.negativeCount = 0;
    }
    if (distinctCount > 0 && distinctCount <= 12) {
      const { topValues, otherCount } = buildTopValuesFromMap(
        distinctMap,
        totalRows,
        nonNullCount
      );
      base.topValues = topValues;
      base.otherCount = otherCount;
    }
    return base;
  }

  if (typeFamily === "date") {
    if (datePoints.length > 0) {
      let minPt = datePoints[0];
      let maxPt = datePoints[0];
      for (const pt of datePoints) {
        if (pt.ms < minPt.ms) minPt = pt;
        if (pt.ms > maxPt.ms) maxPt = pt;
      }
      base.min = minPt.raw;
      base.max = maxPt.raw;
      if (minPt.ms < maxPt.ms) {
        const binCount = 16;
        const span = maxPt.ms - minPt.ms;
        const step = span / binCount;
        const includeTime = span < 2 * 86_400_000;
        const bins: ColumnHistogramBin[] = Array.from({ length: binCount }, (_, idx) => {
          const low = minPt.ms + idx * step;
          const high = idx === binCount - 1 ? maxPt.ms : minPt.ms + (idx + 1) * step;
          return {
            low,
            high,
            count: 0,
            lowLabel: formatDateBucketLabel(low, includeTime),
            highLabel: formatDateBucketLabel(high, includeTime),
          };
        });
        for (const pt of datePoints) {
          const idx = Math.min(
            binCount - 1,
            Math.max(0, Math.floor((pt.ms - minPt.ms) / step))
          );
          bins[idx].count++;
        }
        base.histogram = bins;
        base.histogramKind = "date";
      }
    } else if (nonNullCount > 0) {
      const sortedStr = [...distinctMap.keys()].sort();
      base.min = sortedStr[0] ?? null;
      base.max = sortedStr[sortedStr.length - 1] ?? null;
    } else {
      base.min = null;
      base.max = null;
    }
    if (distinctCount > 0 && distinctCount <= 12) {
      const { topValues, otherCount } = buildTopValuesFromMap(
        distinctMap,
        totalRows,
        nonNullCount
      );
      base.topValues = topValues;
      base.otherCount = otherCount;
    }
    return base;
  }

  if (typeFamily === "text") {
    base.emptyStringCount = emptyStringCount;
    base.minLength = minLength;
    base.avgLength = nonNullCount > 0 ? totalLength / nonNullCount : null;
    base.maxLength = maxLength;
  }

  if (nonNullCount > 0) {
    const { topValues, otherCount } = buildTopValuesFromMap(
      distinctMap,
      totalRows,
      nonNullCount
    );
    base.topValues = topValues;
    base.otherCount = otherCount;
  } else {
    base.topValues = [];
    base.otherCount = 0;
  }

  return base;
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
    }
  | {
      type: "countTableRows";
      table: string;
      resultId?: number;
    }
  | { type: "getChartData"; resultId?: number }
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
  | { type: "getHistory" }
  | { type: "requestAttachFile" }
  | { type: "openAiChat" }
  | { type: "searchInDripGrep"; column: string; value?: string }
  | { type: "searchColumnInDripGrep"; column: string }
  | { type: "getColumnSummary"; column: string; resultId?: number }
  | { type: "switchEngine"; target: "duckdb" | "native" }
  | { type: "selectDatasetSnapshot"; snapshotId: string | null };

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
  filters?: ColumnFilter[];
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

export interface ColumnSummaryMsg {
  type: "columnSummary";
  resultId: number;
  column: string;
  summary?: ColumnSummaryStats;
  error?: string;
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
  | SettingsUpdatedMsg
  | ColumnSummaryMsg
  | EngineStateMsg
  | DatasetStateMsg
  | GitContextMsg;
