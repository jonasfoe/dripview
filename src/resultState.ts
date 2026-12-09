import {
  buildWhereClauseSql,
  normalizeSqlForCopy,
  quoteIdentForDialect,
  quoteTableRefForDialect,
  type ColumnFilter,
  type SchemaTable,
  type SortDir,
  type SqlDialect,
} from "./shared/types";

export type ActiveResultSource =
  | {
      kind: "table";
      table: string;
      sortColumn?: string;
      sortDir?: SortDir;
      filters?: ColumnFilter[];
    }
  | {
      kind: "query";
      baseSql?: string;
      contextTable?: string;
      sortColumn?: string;
      sortDir?: SortDir;
      sqlAlreadySorted?: boolean;
      filters?: ColumnFilter[];
    };

export interface DerivedResultSql {
  activeSql?: string;
  exportSql?: string;
  canExport: boolean;
  canWrapSortInSql: boolean;
}

export function isWrappableSelectSql(sql: string): boolean {
  const stripped = sql
    .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    .trimStart();
  return /^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i.test(stripped);
}

export function buildWrappedQuerySql(
  baseSql: string,
  opts: {
    filters?: readonly ColumnFilter[];
    sortColumn?: string;
    sortDir?: SortDir;
    dialect?: SqlDialect;
  }
): string | undefined {
  const cleanBase = normalizeSqlForCopy(baseSql);
  if (!cleanBase) return undefined;
  const dialect = opts.dialect ?? "duckdb";
  const whereSql = buildWhereClauseSql(opts.filters, { dialect });
  if (!whereSql && !opts.sortColumn) {
    return cleanBase;
  }
  let wrapped = `SELECT * FROM (\n${cleanBase}\n) AS _q`;
  if (whereSql) {
    wrapped += `\n${whereSql}`;
  }
  if (opts.sortColumn) {
    const dir: SortDir = opts.sortDir === "DESC" ? "DESC" : "ASC";
    wrapped += `\nORDER BY ${quoteIdentForDialect(opts.sortColumn, dialect)} ${dir}`;
  }
  return wrapped;
}

export function buildWrappedSortedSql(
  baseSql: string,
  sortColumn: string,
  sortDir: SortDir
): string | undefined {
  return buildWrappedQuerySql(baseSql, {
    sortColumn,
    sortDir,
    dialect: "duckdb",
  });
}

export function deriveActiveResultSql(
  source: ActiveResultSource,
  schemaTables: readonly SchemaTable[] | undefined,
  engineKind: "duckdb" | "native" | undefined,
  dialect?: SqlDialect
): DerivedResultSql {
  if (source.kind === "table") {
    const sqlDialect: SqlDialect =
      engineKind === "native" ? (dialect ?? "mysql") : "duckdb";
    const quotedTable = quoteTableRefForDialect(
      source.table,
      schemaTables,
      sqlDialect
    );
    const whereSql = buildWhereClauseSql(source.filters, {
      dialect: sqlDialect,
    });
    const baseSql = whereSql
      ? `SELECT * FROM ${quotedTable} ${whereSql}`
      : `SELECT * FROM ${quotedTable}`;
    const dir: SortDir = source.sortDir === "DESC" ? "DESC" : "ASC";
    const orderedSql = source.sortColumn
      ? `${baseSql} ORDER BY ${quoteIdentForDialect(source.sortColumn, sqlDialect)} ${dir}`
      : baseSql;
    const isDuckDb = engineKind === "duckdb";
    return {
      activeSql: baseSql,
      exportSql: isDuckDb ? orderedSql : undefined,
      canExport: isDuckDb,
      canWrapSortInSql: false,
    };
  }

  if (!source.baseSql) {
    return {
      activeSql: undefined,
      exportSql: undefined,
      canExport: false,
      canWrapSortInSql: false,
    };
  }

  const wrappable = isWrappableSelectSql(source.baseSql);
  const cleanBase = normalizeSqlForCopy(source.baseSql);
  if (engineKind !== "duckdb" || !cleanBase) {
    return {
      activeSql: source.baseSql,
      exportSql: undefined,
      canExport: false,
      canWrapSortInSql: false,
    };
  }

  const needsSort = Boolean(source.sortColumn && !source.sqlAlreadySorted);
  const hasFilters = Boolean(source.filters && source.filters.length > 0);
  const exportSql =
    wrappable && (hasFilters || needsSort)
      ? buildWrappedQuerySql(source.baseSql, {
          filters: source.filters,
          sortColumn: needsSort ? source.sortColumn : undefined,
          sortDir: source.sortDir,
          dialect: "duckdb",
        })
      : source.baseSql;

  return {
    activeSql: source.baseSql,
    exportSql,
    canExport: Boolean(exportSql),
    canWrapSortInSql: wrappable,
  };
}
