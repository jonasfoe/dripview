import type { ColumnInfo, SchemaColumn } from "./shared/types";

export interface AiTableContext {
  name: string;
  tableRef: string;
  catalog?: string;
  schema?: string;
  tableName?: string;
  rowCount: number;
  columns: SchemaColumn[];
}

export interface AiResultPreview {
  columns: ColumnInfo[];
  totalRows: number;
  truncated?: boolean;
  sampleRows: unknown[][];
}

export interface AiSessionContext {
  sourceLabel: string;
  sourceUri: string;
  sourcePath?: string;
  engineKind: "duckdb" | "native";
  dialect?: "mysql" | "postgres";
  canAttach: boolean;
  tables: AiTableContext[];
  lastExecutedSql?: string;
  activeResultPreview?: AiResultPreview;
}

export interface AiAttachSourceInput {
  kind: "dataFile" | "localDb" | "remote";
  path?: string;
  connection?: string;
  alias?: string;
}

export interface AiAttachSourceResult {
  attachedAlias: string;
  alreadyAttached: boolean;
  newTables: AiTableContext[];
  allTables: AiTableContext[];
}

export type AiRunQueryResult =
  | {
      ok: true;
      sql: string;
      columns: ColumnInfo[];
      totalRows: number;
      truncated: boolean;
      timeMs: number;
      previewRows: unknown[][];
    }
  | {
      ok: false;
      error: string;
    };
