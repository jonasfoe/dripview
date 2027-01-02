import type {
  ColumnFilter,
  DatasetStateMsg,
  DeepLinkTarget,
  DiagramSchemaData,
  GitRevisionContext,
  SchemaInfo,
  SortDir,
  StoredCellImage,
} from "./shared/types";

export type RemoteSslMode = "require" | "pin-cert" | "disable" | "skip-verify";

export interface RemoteConnectionParams {
  id: string;
  name: string;
  dialect: "mysql" | "postgres";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: RemoteSslMode;
  sslCertFingerprint256?: string;
  sslCertSummary?: string;
  defaultEnabled: boolean;
  readOnly: true;
}

export type MysqlConnectionParams = RemoteConnectionParams;

export interface DataConnectionSummary {
  id: string;
  uri: string;
  name: string;
  detail: string;
  format: string;
  allowWrite?: boolean;
}

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(cb: () => void): { dispose(): void };
}

export interface ExecuteUserSqlOptions {
  readOnly: boolean;
  multiStatement: boolean;
  maxRows?: number;
  timeoutMs?: number;
}

export type ExecuteUserSqlResultEntry =
  | {
      kind: "rows";
      columns: { name: string; type: string }[];
      rows: unknown[][];
      totalRows: number;
      truncated?: boolean;
      timeMs: number;
    }
  | {
      kind: "status";
      command: string;
      affectedRows: number;
      insertId?: number | string;
      changedRows?: number;
      info?: string;
      warningCount?: number;
      timeMs: number;
    };

export interface ExecuteUserSqlResult {
  entries: ExecuteUserSqlResultEntry[];
  totalTimeMs: number;
}

export interface RemoteWhereFilter {
  column: string;
  value: string;
  matchCase?: boolean;
}

export interface DataConnectionProviderApiV1 {
  readonly version: 1;
  listConnections?(): Promise<DataConnectionSummary[]>;
  deliverCredentials?(
    uri: string,
    requestId: string,
    recipientExtensionId?: string
  ): Promise<boolean>;
  getConnectionParams?(uri: string): Promise<RemoteConnectionParams | null>;
  getSchema(uri: string): Promise<SchemaInfo>;
  getTableData(
    uri: string,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: SortDir,
    where?: RemoteWhereFilter
  ): Promise<{
    columns: { name: string; type: string }[];
    rows: unknown[][];
    totalRows: number;
    totalRowsEstimated?: boolean;
    hasMore?: boolean;
    timeMs: number;
  }>;
  describeTable?(
    uri: string,
    table: string
  ): Promise<{
    columns: { name: string; type: string }[];
    rows: unknown[][];
    totalRows: number;
    timeMs: number;
  }>;
  countTableRows?(uri: string, table: string): Promise<number>;
  runReadOnlyQuery(
    uri: string,
    sql: string
  ): Promise<{
    columns: { name: string; type: string }[];
    rows: unknown[][];
    totalRows: number;
    timeMs: number;
  }>;
  executeUserSql?(
    uri: string,
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult>;
}

export interface IQueryResult {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  timeMs: number;
  truncated?: boolean;
  cellImages?: Map<string, StoredCellImage>;
}

export interface RunQueryOptions {
  /**
   * When true, prepare the statement via DuckDB's native `conn.prepare()` so
   * multi-statement SQL is rejected by the engine itself.
   */
  singleStatement?: boolean;
}

export interface IDataProvider {
  readonly sourceLabel: string;
  readonly sourceTooltip: string;
  readonly engineKind: "duckdb" | "native";
  readonly dialect?: "mysql" | "postgres";
  readonly canAttachFiles: boolean;
  readonly fallbackReason?: string;
  readonly gitContext?: GitRevisionContext;
  connect(): Promise<void>;
  reconnect(): Promise<void>;
  getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo>;
  getDiagramMetadata?(schema: SchemaInfo): Promise<DiagramSchemaData>;
  getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize?: number,
    isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
  ): Promise<IQueryResult>;
  describeTable?(table: string): Promise<IQueryResult>;
  countTableRows?(table: string): Promise<number>;
  resolveDeepLinkTable?(
    target: Pick<DeepLinkTarget, "table" | "archivePath">,
    tableNames: readonly string[]
  ): string | undefined;
  getDatasetState?(): Omit<DatasetStateMsg, "type"> | undefined;
  selectDatasetSnapshot?(snapshotId: string | null): Promise<void>;
  runQuery(
    sql: string,
    maxRows?: number,
    opts?: RunQueryOptions
  ): Promise<IQueryResult>;
  executeUserSql?(
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult>;
  interrupt?(): void;
  attachFile(filePath: string, alias: string): Promise<string>;
  attachDatabase(filePath: string, alias: string): Promise<string>;
  attachRemoteDatabase(params: RemoteConnectionParams, alias: string): Promise<string>;
  attachRemoteUrl?(
    rawUri: string,
    alias?: string,
    motherDuckToken?: string
  ): Promise<string>;
  dispose(): void;
}
