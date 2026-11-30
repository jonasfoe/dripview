import type {
  DataConnectionProviderApiV1,
  DataConnectionSummary,
  IDataProvider,
  IQueryResult,
  RemoteWhereFilter,
} from "./dataProvider";
import { PAGE_SIZE, type SchemaInfo, type SortDir } from "./shared/types";

export class RemoteDbProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly engineKind = "native" as const;
  public readonly dialect: "mysql" | "postgres";
  public readonly canAttachFiles = false;

  constructor(
    private readonly uri: string,
    summary: DataConnectionSummary,
    private readonly api: DataConnectionProviderApiV1
  ) {
    this.dialect = summary.format === "postgres" ? "postgres" : "mysql";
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

  async getSchema(): Promise<SchemaInfo> {
    return this.api.getSchema(this.uri);
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize = PAGE_SIZE
  ): Promise<IQueryResult> {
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
