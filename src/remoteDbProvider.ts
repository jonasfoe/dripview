import type {
  CancellationTokenLike,
  DataConnectionProviderApiV1,
  DataConnectionSummary,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  IDataProvider,
  IQueryResult,
  RemoteWhereFilter,
} from "./dataProvider";
import { extractRemoteDiagramMetadata } from "./diagramMetadata";
import {
  PAGE_SIZE,
  buildWhereClauseSql,
  quoteIdentForDialect,
  type ColumnFilter,
  type DiagramSchemaData,
  type SchemaInfo,
  type SortDir,
} from "./shared/types";

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function quoteRemoteTable(
  table: string,
  dialect: "mysql" | "postgres"
): string {
  if (dialect === "mysql") {
    return `\`${table.replace(/`/g, "``")}\``;
  }
  if (table.includes(".")) {
    const dot = table.indexOf(".");
    return `${quotePgIdent(table.slice(0, dot))}.${quotePgIdent(table.slice(dot + 1))}`;
  }
  return quotePgIdent(table);
}

export class RemoteDbProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly engineKind = "native" as const;
  public readonly dialect: "mysql" | "postgres";
  public readonly canAttachFiles = false;
  public readonly fallbackReason?: string;

  constructor(
    private readonly uri: string,
    summary: DataConnectionSummary,
    private readonly api: DataConnectionProviderApiV1,
    fallbackReason?: string
  ) {
    this.dialect = summary.format === "postgres" ? "postgres" : "mysql";
    this.fallbackReason = fallbackReason;
    const engineLabel =
      this.dialect === "postgres" ? "native PostgreSQL" : "native MySQL";
    this.sourceLabel = summary.name;
    this.sourceTooltip = `${summary.detail} (${engineLabel})`;
  }

  async connect(): Promise<void> {
    // Connection pool is managed inside the dataConnectionProvider extension.
  }

  async reconnect(): Promise<void> {
    // No persistent handle owned here; queries use the provider's pool.
  }

  async getSchema(_opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    return this.api.getSchema(this.uri);
  }

  async getDiagramMetadata(schema: SchemaInfo): Promise<DiagramSchemaData> {
    return extractRemoteDiagramMetadata(schema, this.dialect, (sql) =>
      this.runQuery(sql, 50_000)
    );
  }

  async countTableRows(table: string): Promise<number> {
    if (typeof this.api.countTableRows === "function") {
      return this.api.countTableRows(this.uri, table);
    }
    const quotedTable = quoteRemoteTable(table, this.dialect);
    const res = await this.runQuery(`SELECT COUNT(*) AS cnt FROM ${quotedTable}`, 1);
    return Number(res.rows[0]?.[0] ?? 0);
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize = PAGE_SIZE,
    _isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
  ): Promise<IQueryResult> {
    if (filters && filters.length > 0) {
      const limit = Math.max(1, Math.floor(pageSize));
      const offset = Math.max(0, Math.floor(page)) * limit;
      const quotedTable = quoteRemoteTable(table, this.dialect);
      const whereSql = buildWhereClauseSql(filters, { dialect: this.dialect });
      const orderSql = sortCol
        ? ` ORDER BY ${quoteIdentForDialect(sortCol, this.dialect)} ${sortDirection === "DESC" ? "DESC" : "ASC"}`
        : "";
      const sql = `SELECT * FROM ${quotedTable} ${whereSql}${orderSql} LIMIT ${limit + 1} OFFSET ${offset}`;
      const res = await this.api.runReadOnlyQuery(this.uri, sql);
      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
      return {
        columns: res.columns,
        rows,
        totalRows: hasMore ? -1 : offset + rows.length,
        totalRowsEstimated: hasMore,
        hasMore,
        timeMs: res.timeMs,
      };
    }
    return this.api.getTableData(
      this.uri,
      table,
      page,
      pageSize,
      sortCol,
      sortDirection,
      where
    );
  }

  async describeTable(table: string): Promise<IQueryResult> {
    if (typeof this.api.describeTable !== "function") {
      throw new Error(
        "Update DripDB (dripgrep.dripdb) to describe tables in native engine mode."
      );
    }
    return this.api.describeTable(this.uri, table);
  }

  async runQuery(sql: string, maxRows?: number): Promise<IQueryResult> {
    const res = await this.api.runReadOnlyQuery(this.uri, sql);
    if (maxRows !== undefined && res.rows.length > maxRows) {
      return {
        ...res,
        rows: res.rows.slice(0, maxRows),
        totalRows: maxRows,
        truncated: true,
      };
    }
    return res;
  }

  async executeUserSql(
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    if (typeof this.api.executeUserSql === "function") {
      return this.api.executeUserSql(this.uri, sql, opts, token);
    }
    if (!opts.readOnly || opts.multiStatement) {
      throw new Error(
        "Update DripDB (dripgrep.dripdb) to run Read/Write or Multi-statement SQL."
      );
    }
    const res = await this.runQuery(sql, opts.maxRows);
    return {
      entries: [
        {
          kind: "rows",
          columns: res.columns,
          rows: res.rows,
          totalRows: res.totalRows,
          ...(res.truncated ? { truncated: true } : {}),
          timeMs: res.timeMs,
        },
      ],
      totalTimeMs: res.timeMs,
    };
  }

  async attachFile(): Promise<string> {
    throw new Error(
      "Attaching local files requires DuckDB engine mode (unavailable in native database fallback)."
    );
  }

  async attachDatabase(): Promise<string> {
    throw new Error(
      "Attaching databases requires DuckDB engine mode (unavailable in native database fallback)."
    );
  }

  async attachRemoteDatabase(): Promise<string> {
    throw new Error(
      "Attaching remote databases requires DuckDB engine mode (unavailable in native database fallback)."
    );
  }

  dispose(): void {}
}
