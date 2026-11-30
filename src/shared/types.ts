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

export const PAGE_SIZE = 100;
export const MAX_QUERY_ROWS = 10_000;
export const MAX_GRID_CELL_CHARS = 1_000;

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
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "gz",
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
  "arrow",
  "arrows",
  "ipc",
  "feather",
  "json",
  "jsonl",
  "ndjson",
  "gz",
] as const;

export interface DeepLinkTarget {
  version?: 1;
  kind?: "schema" | "value" | "metadata";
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

export interface ExtensionMessage {
  type: string;
  table?: string;
  page?: number;
  sql?: string;
  sortColumn?: string | null;
  sortDir?: SortDir;
  wrapInSql?: boolean;
  unique?: boolean;
  format?: string;
  column?: string;
  value?: string;
  resultId?: number;
  row?: number;
  col?: number;
}

export interface QueryResultMsg {
  type: "queryResult";
  resultId?: number;
  columns: ColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  truncated?: boolean;
  truncatedCells?: [number, number][];
  timeMs: number;
  table?: string;
  contextTable?: string;
  page?: number;
  sortColumn?: string;
  sortDir?: string;
  highlightRow?: number;
  highlightColumn?: string;
  executedSql?: string;
  exportSql?: string;
  canExport?: boolean;
}

export interface CellValueMsg {
  type: "cellValue";
  resultId: number;
  row: number;
  col: number;
  value: string | null;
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

export interface CopiedMsg {
  type: "copied";
  message: string;
}

export interface CapabilitiesMsg {
  type: "capabilities";
  hasDripGrep: boolean;
  hasAiChat?: boolean;
}

export type WebviewIncomingMessage =
  | QueryResultMsg
  | CellValueMsg
  | SchemaLoadedMsg
  | HistoryLoadedMsg
  | ErrorMsg
  | ExportCompleteMsg
  | ExportCancelledMsg
  | CopiedMsg
  | CapabilitiesMsg;
