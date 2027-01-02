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
  columnsEstimated?: boolean;
}

export interface SchemaInfo {
  tables: SchemaTable[];
}

export interface ColumnInfo {
  name: string;
  type: string;
  /** Set when ResultStore preserves a non-text DB column locally as VARCHAR (e.g. wide numeric). */
  storedAsTextReason?: string;
}

export type SortDir = "ASC" | "DESC";

export const MAX_DIFF_CELL_CHARS = 300;

export const NUMERIC_TYPE_RE =
  /\b(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|INT|INT1|INT2|INT4|INT8|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL)\b/i;

export function isNumericColumnType(type: string): boolean {
  return NUMERIC_TYPE_RE.test(type);
}

export type ColumnTypeFamily = "number" | "bool" | "date" | "complex" | "text";

const COMPLEX_TYPE_RE =
  /\b(?:STRUCT|LIST|MAP|JSON|UNION|ARRAY|VARIANT|GEOMETRY|GEOGRAPHY)\b|\[\s*\d*\s*\]/i;
const BOOL_TYPE_RE = /^\s*(?:BOOL|BOOLEAN)\b/i;
const DATE_TYPE_RE = /\b(?:DATE|TIME|TIMESTAMP|TIMESTAMPTZ|INTERVAL)\b/i;

export function getColumnTypeFamily(type: string): ColumnTypeFamily {
  if (COMPLEX_TYPE_RE.test(type)) return "complex";
  if (BOOL_TYPE_RE.test(type)) return "bool";
  if (DATE_TYPE_RE.test(type)) return "date";
  if (isNumericColumnType(type)) return "number";
  return "text";
}

export function tryParseBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value)
  ) {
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

export function tryParseFiniteNumber(value: unknown): number | null {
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

export function toBoolRank(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return 1;
    if (lower === "false") return 0;
  }
  return null;
}
