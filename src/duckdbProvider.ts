import * as fs from "fs";
import {
  DuckDBInstance,
  DuckDBConnection,
  DuckDBResultReader,
} from "@duckdb/node-api";
import {
  PAGE_SIZE,
  type ColumnInfo,
  type SchemaInfo,
  type SchemaTable,
  type SchemaColumn,
  type SortDir,
} from "./shared/types";

export type { ColumnInfo, SchemaInfo, SchemaTable, SchemaColumn };

export interface QueryResult {
  columns: ColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  timeMs: number;
}

export interface TableInfo {
  name: string;
  rowCount: number;
}

const DATA_FILE_EXTS = new Set([
  ".csv",
  ".tsv",
  ".parquet",
  ".arrow",
  ".arrows",
  ".ipc",
  ".feather",
  ".json",
  ".jsonl",
  ".ndjson",
]);

const ARROW_FILE_EXTS = new Set([".arrow", ".arrows", ".ipc", ".feather"]);
const GZIPPABLE_DATA_EXTS = new Set([
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
]);

function getLogicalExtension(filePath: string): string {
  const lower = filePath.toLowerCase();
  const gzCompound = lower.match(
    /(\.(?:csv|tsv|json|jsonl|ndjson))\.gz$/
  );
  if (gzCompound && GZIPPABLE_DATA_EXTS.has(gzCompound[1])) {
    return gzCompound[1];
  }
  const match = lower.match(/(\.[^./\\]+)$/);
  return match ? match[1] : "";
}

export function stripDataExtension(fileName: string): string {
  return fileName
    .replace(/\.(?:csv|tsv|json|jsonl|ndjson)\.gz$/i, "")
    .replace(/\.[^.]+$/, "");
}

function isDataFile(filePath: string): boolean {
  return DATA_FILE_EXTS.has(getLogicalExtension(filePath));
}

function isArrowFile(filePath: string): boolean {
  return ARROW_FILE_EXTS.has(getLogicalExtension(filePath));
}

function readerFn(filePath: string): string {
  switch (getLogicalExtension(filePath)) {
    case ".csv":
    case ".tsv":
      return "read_csv_auto";
    case ".parquet":
      return "read_parquet";
    case ".arrow":
    case ".arrows":
    case ".ipc":
    case ".feather":
      return "read_arrow";
    case ".json":
    case ".jsonl":
    case ".ndjson":
      return "read_json_auto";
    default:
      return "read_csv_auto";
  }
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

/**
 * Return `true` if `filePath` is a SQLite database (`.sqlite`/`.sqlite3`, or `.db`
 * whose first 16 bytes match SQLite's header magic rather than DuckDB's format).
 */
export function isSqliteFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".sqlite") || lower.endsWith(".sqlite3")) {
    return true;
  }
  if (!lower.endsWith(".db")) {
    return false;
  }
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(16);
      const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
      return bytesRead === 16 && buf.equals(SQLITE_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export class DuckDBProvider {
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private arrowLoaded = false;
  private sqliteLoaded = false;
  readonly filePath: string;
  private isDataFileMode: boolean;
  private isSqliteMode: boolean;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.isDataFileMode = isDataFile(filePath);
    this.isSqliteMode = !this.isDataFileMode && isSqliteFile(filePath);
  }

  async connect(): Promise<void> {
    if (this.isDataFileMode) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      if (isArrowFile(this.filePath)) {
        await this.ensureArrowExtension();
      }
      const escaped = this.filePath.replace(/'/g, "''");
      await this.connection.run(
        `CREATE OR REPLACE VIEW data AS SELECT * FROM ${readerFn(this.filePath)}('${escaped}')`
      );
    } else if (this.isSqliteMode) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      await this.ensureSqliteExtension();
      const escaped = this.filePath.replace(/'/g, "''");
      await this.connection.run(
        `ATTACH '${escaped}' AS sqlite_db (TYPE sqlite, READ_ONLY)`
      );
      await this.connection.run("USE sqlite_db");
    } else {
      this.instance = await DuckDBInstance.create(this.filePath, {
        access_mode: "READ_ONLY",
      });
      this.connection = await this.instance.connect();
    }
  }

  async reconnect(): Promise<void> {
    this.dispose();
    await this.connect();
  }

  async getSchema(): Promise<SchemaInfo> {
    this.assertConnected();

    const colReader = await this.connection!.runAndReadAll(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'main'
        AND table_catalog = current_database()
      ORDER BY table_name, ordinal_position
    `);
    const colRows = colReader.getRows();

    const tableMap = new Map<string, SchemaColumn[]>();
    for (const row of colRows) {
      const tableName = row[0] as string;
      const colName = row[1] as string;
      const colType = row[2] as string;
      if (!tableMap.has(tableName)) tableMap.set(tableName, []);
      tableMap.get(tableName)!.push({ name: colName, type: colType });
    }

    const tables: SchemaTable[] = [];
    for (const [name, columns] of tableMap) {
      let rowCount = -1;
      try {
        const countReader = await this.connection!.runAndReadAll(
          `SELECT COUNT(*)::INTEGER FROM ${quoteIdent(name)}`
        );
        rowCount = Number(countReader.getRows()[0][0]);
      } catch {
        // ignore
      }
      tables.push({ name, rowCount, columns });
    }

    return { tables };
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir
  ): Promise<QueryResult> {
    this.assertConnected();
    const offset = page * PAGE_SIZE;
    const quotedTable = quoteIdent(table);
    let dataSql = `SELECT * FROM ${quotedTable}`;
    if (sortCol) {
      const dir = sortDirection === "DESC" ? "DESC" : "ASC";
      dataSql += ` ORDER BY ${quoteIdent(sortCol)} ${dir}`;
    }
    dataSql += ` LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
    const countSql = `SELECT COUNT(*)::INTEGER FROM ${quotedTable}`;

    const start = performance.now();
    const [dataReader, countReader] = await Promise.all([
      this.connection!.runAndReadAll(dataSql),
      this.connection!.runAndReadAll(countSql),
    ]);
    const timeMs = Math.round(performance.now() - start);

    return {
      columns: extractColumns(dataReader),
      rows: sanitizeRows(dataReader.getRowsJS()),
      totalRows: Number(countReader.getRows()[0][0]),
      timeMs,
    };
  }

  async runQuery(sql: string): Promise<QueryResult> {
    this.assertConnected();
    const start = performance.now();
    const reader = await this.connection!.runAndReadAll(sql);
    const timeMs = Math.round(performance.now() - start);
    const rows = sanitizeRows(reader.getRowsJS());

    return {
      columns: extractColumns(reader),
      rows,
      totalRows: rows.length,
      timeMs,
    };
  }

  dispose(): void {
    try {
      this.connection?.disconnectSync();
    } catch {
      /* already closed */
    }
    try {
      this.instance?.closeSync();
    } catch {
      /* already closed */
    }
    this.connection = null;
    this.instance = null;
    this.arrowLoaded = false;
    this.sqliteLoaded = false;
  }

  get canAttachFiles(): boolean {
    return this.isDataFileMode;
  }

  async attachFile(filePath: string, alias: string): Promise<void> {
    this.assertConnected();
    if (!this.isDataFileMode) {
      throw new Error(
        "Attach is only supported when viewing data files (CSV, TSV, Parquet, Arrow, JSON)."
      );
    }
    if (isArrowFile(filePath)) {
      await this.ensureArrowExtension();
    }
    const escaped = filePath.replace(/'/g, "''");
    await this.connection!.run(
      `CREATE OR REPLACE VIEW ${quoteIdent(alias)} AS SELECT * FROM ${readerFn(filePath)}('${escaped}')`
    );
  }

  private async ensureArrowExtension(): Promise<void> {
    if (this.arrowLoaded) return;
    this.assertConnected();
    try {
      await this.connection!.run("LOAD nanoarrow");
      this.arrowLoaded = true;
      return;
    } catch {
      // Not yet installed locally — try installing from DuckDB community extensions.
    }
    try {
      await this.connection!.run("INSTALL nanoarrow FROM community");
      await this.connection!.run("LOAD nanoarrow");
      this.arrowLoaded = true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load DuckDB 'nanoarrow' extension for Arrow/Feather files (first open requires internet access to download it): ${detail}`
      );
    }
  }

  private async ensureSqliteExtension(): Promise<void> {
    if (this.sqliteLoaded) return;
    this.assertConnected();
    try {
      await this.connection!.run("LOAD sqlite");
      this.sqliteLoaded = true;
      return;
    } catch {
      // Not yet installed locally — try installing official DuckDB sqlite extension.
    }
    try {
      await this.connection!.run("INSTALL sqlite");
      await this.connection!.run("LOAD sqlite");
      this.sqliteLoaded = true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load DuckDB 'sqlite' extension for SQLite files (first open requires internet access to download it): ${detail}`
      );
    }
  }

  private assertConnected(): void {
    if (!this.connection) {
      throw new Error("Not connected to DuckDB. Call connect() first.");
    }
  }
}

function extractColumns(reader: DuckDBResultReader): ColumnInfo[] {
  const columns: ColumnInfo[] = [];
  for (let i = 0; i < reader.columnCount; i++) {
    columns.push({
      name: reader.columnName(i),
      type: String(reader.columnType(i)),
    });
  }
  return columns;
}

function sanitizeRows(rows: unknown[][]): unknown[][] {
  return rows.map((row) => row.map(sanitizeValue));
}

function sanitizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return Number.MIN_SAFE_INTEGER <= value && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    return String(value);
  }
  return value;
}
