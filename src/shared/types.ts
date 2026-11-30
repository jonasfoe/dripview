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

export interface ExtensionMessage {
  type: string;
  table?: string;
  page?: number;
  sql?: string;
  sortColumn?: string;
  sortDir?: SortDir;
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
