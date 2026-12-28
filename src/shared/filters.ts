import {
  getColumnTypeFamily,
  isNumericColumnType,
  toBoolRank,
  tryParseBigInt,
  tryParseFiniteNumber,
  type ColumnInfo,
  type SchemaTable,
} from "./primitives";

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

export function escapeSqlStringLiteral(
  val: string,
  dialect: SqlDialect = "duckdb"
): string {
  if (dialect === "mysql") {
    return `'${val.replace(/\\/g, "\\\\").replace(/\0/g, "\\0").replace(/'/g, "''")}'`;
  }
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
  dialect: SqlDialect = "duckdb"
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
  return escapeSqlStringLiteral(raw, dialect);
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
        `%${escapeSqlLikePattern(filter.value ?? "")}%`,
        dialect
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
  const opLabel: Record<
    Exclude<ColumnFilterOp, "is_null" | "is_not_null">,
    string
  > = {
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
