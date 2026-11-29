import type { SchemaInfo, SortDir } from "./shared/types";

export interface MysqlConnectionParams {
  id: string;
  name: string;
  dialect: "mysql";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: "disable" | "require" | "skip-verify";
  defaultEnabled: boolean;
  readOnly: true;
}

export interface DataConnectionSummary {
  id: string;
  uri: string;
  name: string;
  detail: string;
  format: string;
}

export interface DataConnectionProviderApiV1 {
  readonly version: 1;
  listConnections?(): Promise<DataConnectionSummary[]>;
  getConnectionParams(uri: string): Promise<MysqlConnectionParams | null>;
  getSchema(uri: string): Promise<SchemaInfo>;
  getTableData(
    uri: string,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: SortDir
  ): Promise<{
    columns: { name: string; type: string }[];
    rows: unknown[][];
    totalRows: number;
    timeMs: number;
  }>;
  runReadOnlyQuery(
    uri: string,
    sql: string
  ): Promise<{
    columns: { name: string; type: string }[];
    rows: unknown[][];
    totalRows: number;
    timeMs: number;
  }>;
}

export interface IQueryResult {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  totalRows: number;
  timeMs: number;
  truncated?: boolean;
}

export interface IDataProvider {
  readonly sourceLabel: string;
  readonly sourceTooltip: string;
  readonly engineKind: "duckdb" | "native";
  readonly canAttachFiles: boolean;
  connect(): Promise<void>;
  reconnect(): Promise<void>;
  getSchema(): Promise<SchemaInfo>;
  getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir
  ): Promise<IQueryResult>;
  runQuery(sql: string, maxRows?: number): Promise<IQueryResult>;
  attachFile(filePath: string, alias: string): Promise<void>;
  attachDatabase(filePath: string, alias: string): Promise<void>;
  attachRemoteDatabase(params: MysqlConnectionParams, alias: string): Promise<void>;
  dispose(): void;
}
