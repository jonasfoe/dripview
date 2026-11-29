import type {
  DataConnectionProviderApiV1,
  IDataProvider,
  IQueryResult,
  MysqlConnectionParams,
} from "./dataProvider";
import { PAGE_SIZE, type SchemaInfo, type SortDir } from "./shared/types";

export class RemoteDbProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly engineKind = "native" as const;
  public readonly canAttachFiles = false;

  constructor(
    private readonly uri: string,
    params: MysqlConnectionParams,
    private readonly api: DataConnectionProviderApiV1
  ) {
    this.sourceLabel = params.name;
    this.sourceTooltip = `${params.user}@${params.host}:${params.port}/${params.database} (native MySQL)`;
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
    sortDirection?: SortDir
  ): Promise<IQueryResult> {
    return this.api.getTableData(
      this.uri,
      table,
      page,
      PAGE_SIZE,
      sortCol,
      sortDirection
    );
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

  async attachFile(): Promise<void> {
    throw new Error(
      "Attaching local files requires DuckDB engine mode (unavailable in native MySQL fallback)."
    );
  }

  async attachDatabase(): Promise<void> {
    throw new Error(
      "Attaching databases requires DuckDB engine mode (unavailable in native MySQL fallback)."
    );
  }

  async attachRemoteDatabase(): Promise<void> {
    throw new Error(
      "Attaching remote databases requires DuckDB engine mode (unavailable in native MySQL fallback)."
    );
  }

  dispose(): void {}
}
