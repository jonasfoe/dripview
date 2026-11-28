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

  async runQuery(sql: string): Promise<IQueryResult> {
    return this.api.runReadOnlyQuery(this.uri, sql);
  }

  async attachFile(): Promise<void> {
    throw new Error(
      "Attaching local files requires DuckDB engine mode (unavailable in native MySQL fallback)."
    );
  }

  dispose(): void {}
}
