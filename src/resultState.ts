import { quoteIdent, quoteTableRef } from "./duckdbProvider";
import {
  normalizeSqlForCopy,
  type SchemaTable,
  type SortDir,
} from "./shared/types";

export type ActiveResultSource =
  | {
      kind: "table";
      table: string;
      sortColumn?: string;
      sortDir?: SortDir;
    }
  | {
      kind: "query";
      baseSql?: string;
      contextTable?: string;
      sortColumn?: string;
      sortDir?: SortDir;
      sqlAlreadySorted?: boolean;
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

export function buildWrappedSortedSql(
  baseSql: string,
  sortColumn: string,
  sortDir: SortDir
): string | undefined {
  const cleanBase = normalizeSqlForCopy(baseSql);
  if (!cleanBase) return undefined;
  const dir: SortDir = sortDir === "DESC" ? "DESC" : "ASC";
  return `SELECT * FROM (\n${cleanBase}\n) AS _q\nORDER BY ${quoteIdent(sortColumn)} ${dir}`;
}

export function deriveActiveResultSql(
  source: ActiveResultSource,
  schemaTables: readonly SchemaTable[] | undefined,
  engineKind: "duckdb" | "native" | undefined
): DerivedResultSql {
  if (source.kind === "table") {
    const quotedTable = quoteTableRef(source.table, schemaTables);
    const baseSql = `SELECT * FROM ${quotedTable}`;
    const dir: SortDir = source.sortDir === "DESC" ? "DESC" : "ASC";
    const orderedSql = source.sortColumn
      ? `${baseSql} ORDER BY ${quoteIdent(source.sortColumn)} ${dir}`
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

  const exportSql =
    source.sortColumn && !source.sqlAlreadySorted && wrappable
      ? buildWrappedSortedSql(
          source.baseSql,
          source.sortColumn,
          source.sortDir === "DESC" ? "DESC" : "ASC"
        )
      : source.baseSql;

  return {
    activeSql: source.baseSql,
    exportSql,
    canExport: Boolean(exportSql),
    canWrapSortInSql: wrappable,
  };
}
