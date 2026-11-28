import * as fs from "fs";
import * as path from "path";
import {
  DuckDBInstance,
  DuckDBConnection,
  DuckDBResultReader,
} from "@duckdb/node-api";
import type { IDataProvider, MysqlConnectionParams } from "./dataProvider";
import { readXlsxSheetNames } from "./xlsxSheets";
import {
  PAGE_SIZE,
  type ColumnInfo,
  type SchemaInfo,
  type SchemaTable,
  type SchemaColumn,
  type SortDir,
} from "./shared/types";

export { readXlsxSheetNames };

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
  ".xlsx",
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

function isXlsxFile(filePath: string): boolean {
  return getLogicalExtension(filePath) === ".xlsx";
}

function readerFn(filePath: string): string {
  switch (getLogicalExtension(filePath)) {
    case ".csv":
    case ".tsv":
      return "read_csv_auto";
    case ".xlsx":
      return "read_xlsx";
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

export class DuckDBProvider implements IDataProvider {
  private static readonly IDLE_CLOSE_MS = 1000;
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private arrowLoaded = false;
  private sqliteLoaded = false;
  private excelLoaded = false;
  private mysqlLoaded = false;
  readonly filePath: string;
  readonly sourceLabel: string;
  readonly sourceTooltip: string;
  readonly engineKind = "duckdb" as const;
  private readonly mysqlParams?: MysqlConnectionParams;
  private isDataFileMode: boolean;
  private isSqliteMode: boolean;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeOps = 0;
  private connectPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(filePath: string, mysqlParams?: MysqlConnectionParams) {
    this.filePath = filePath;
    this.mysqlParams = mysqlParams;
    if (mysqlParams) {
      this.sourceLabel = mysqlParams.name;
      this.sourceTooltip = `${mysqlParams.user}@${mysqlParams.host}:${mysqlParams.port}/${mysqlParams.database} (DuckDB ATTACH)`;
      this.isDataFileMode = false;
      this.isSqliteMode = false;
    } else {
      this.sourceLabel = path.basename(filePath);
      this.sourceTooltip = filePath;
      this.isDataFileMode = isDataFile(filePath);
      this.isSqliteMode = !this.isDataFileMode && isSqliteFile(filePath);
    }
  }

  static forMysql(params: MysqlConnectionParams): DuckDBProvider {
    return new DuckDBProvider(params.database, params);
  }

  isConnectionOpen(): boolean {
    return this.connection !== null;
  }

  async connect(): Promise<void> {
    this.disposed = false;
    await this.ensureConnected();
    this.scheduleIdleClose();
  }

  async reconnect(): Promise<void> {
    this.closeHandles();
    await this.connect();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    // Keep in-memory data-file and remote-DB sessions open so attached views stay intact;
    // release OS locks on file-backed DBs (.duckdb, .ddb, .sqlite, .sqlite3, .db).
    if (this.isDataFileMode || this.mysqlParams || this.disposed) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeOps === 0 && !this.disposed) {
        this.closeHandles();
      }
    }, DuckDBProvider.IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private async ensureConnected(): Promise<DuckDBConnection> {
    this.clearIdleTimer();
    if (this.connection) {
      return this.connection;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.openHandles().finally(() => {
        this.connectPromise = null;
      });
    }
    await this.connectPromise;
    return this.connection!;
  }

  private async openHandles(): Promise<void> {
    if (this.isDataFileMode) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      if (isArrowFile(this.filePath)) {
        await this.ensureArrowExtension();
      }
      const escaped = this.filePath.replace(/'/g, "''");
      if (isXlsxFile(this.filePath)) {
        await this.ensureExcelExtension();
        const sheets = readXlsxSheetNames(this.filePath);
        if (sheets.length > 0) {
          for (const sheet of sheets) {
            const escapedSheet = sheet.replace(/'/g, "''");
            await this.connection.run(
              `CREATE OR REPLACE VIEW ${quoteIdent(sheet)} AS SELECT * FROM read_xlsx('${escaped}', sheet = '${escapedSheet}')`
            );
          }
          return;
        }
      }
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
    } else if (this.mysqlParams) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      await this.ensureMysqlExtension();
      const esc = (v: string) => v.replace(/'/g, "''");
      const p = this.mysqlParams;
      await this.connection.run(`
        CREATE OR REPLACE SECRET __dripview_mysql (
          TYPE MYSQL,
          HOST '${esc(p.host)}',
          PORT ${Math.floor(p.port)},
          DATABASE '${esc(p.database)}',
          USER '${esc(p.user)}',
          PASSWORD '${esc(p.password)}'
        )
      `);
      await this.connection.run(
        "ATTACH '' AS mysql_db (TYPE MYSQL, SECRET __dripview_mysql, READ_ONLY)"
      );
      await this.connection.run("USE mysql_db");
    } else {
      this.instance = await DuckDBInstance.create(this.filePath, {
        access_mode: "READ_ONLY",
      });
      this.connection = await this.instance.connect();
    }
  }

  private closeHandles(): void {
    this.clearIdleTimer();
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
    this.excelLoaded = false;
    this.mysqlLoaded = false;
  }

  private async withConnection<T>(
    fn: (conn: DuckDBConnection) => Promise<T>
  ): Promise<T> {
    if (this.disposed) {
      throw new Error("DuckDBProvider has been disposed.");
    }
    this.clearIdleTimer();
    this.activeOps++;
    try {
      const conn = await this.ensureConnected();
      return await fn(conn);
    } finally {
      this.activeOps--;
      if (this.activeOps === 0) {
        this.scheduleIdleClose();
      }
    }
  }

  async getSchema(): Promise<SchemaInfo> {
    return this.withConnection(async (conn) => {
      if (this.mysqlParams) {
        const escapedDb = this.mysqlParams.database.replace(/'/g, "''");
        const colReader = await conn.runAndReadAll(`
          SELECT table_name, column_name, data_type
          FROM information_schema.columns
          WHERE (table_catalog = current_database() AND table_schema = '${escapedDb}')
             OR (table_catalog = 'memory' AND table_schema = 'main')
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
          tables.push({ name, rowCount: -1, columns });
        }
        return { tables };
      }

      const colReader = await conn.runAndReadAll(`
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
          const countReader = await conn.runAndReadAll(
            `SELECT COUNT(*)::INTEGER FROM ${quoteIdent(name)}`
          );
          rowCount = Number(countReader.getRows()[0][0]);
        } catch {
          // ignore
        }
        tables.push({ name, rowCount, columns });
      }

      return { tables };
    });
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir
  ): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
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
      const dataReader = await conn.runAndReadAll(dataSql);
      const rows = sanitizeRows(dataReader.getRowsJS());
      let totalRows = rows.length;
      try {
        const countReader = await conn.runAndReadAll(countSql);
        totalRows = Number(countReader.getRows()[0][0]);
      } catch {
        // Fallback to page length if remote count fails.
      }
      const timeMs = Math.round(performance.now() - start);

      return {
        columns: extractColumns(dataReader),
        rows,
        totalRows,
        timeMs,
      };
    });
  }

  async runQuery(sql: string): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
      const start = performance.now();
      const reader = await conn.runAndReadAll(sql);
      const timeMs = Math.round(performance.now() - start);
      const rows = sanitizeRows(reader.getRowsJS());

      return {
        columns: extractColumns(reader),
        rows,
        totalRows: rows.length,
        timeMs,
      };
    });
  }

  dispose(): void {
    this.disposed = true;
    this.closeHandles();
  }

  get canAttachFiles(): boolean {
    return this.isDataFileMode || Boolean(this.mysqlParams);
  }

  async attachFile(filePath: string, alias: string): Promise<void> {
    this.assertConnected();
    if (!this.canAttachFiles) {
      throw new Error(
        "Attach is only supported when viewing data files or attached remote databases."
      );
    }
    if (isArrowFile(filePath)) {
      await this.ensureArrowExtension();
    }
    if (isXlsxFile(filePath)) {
      await this.ensureExcelExtension();
    }
    const escaped = filePath.replace(/'/g, "''");
    const targetView = this.mysqlParams
      ? `memory.main.${quoteIdent(alias)}`
      : quoteIdent(alias);
    await this.connection!.run(
      `CREATE OR REPLACE VIEW ${targetView} AS SELECT * FROM ${readerFn(filePath)}('${escaped}')`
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

  private async ensureExcelExtension(): Promise<void> {
    if (this.excelLoaded) return;
    this.assertConnected();
    try {
      await this.connection!.run("LOAD excel");
      this.excelLoaded = true;
      return;
    } catch {
      // Not yet installed locally — try installing official DuckDB excel extension.
    }
    try {
      await this.connection!.run("INSTALL excel");
      await this.connection!.run("LOAD excel");
      this.excelLoaded = true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load DuckDB 'excel' extension for XLSX files (first open requires internet access to download it): ${detail}`
      );
    }
  }

  private async ensureMysqlExtension(): Promise<void> {
    if (this.mysqlLoaded) return;
    this.assertConnected();
    try {
      await this.connection!.run("LOAD mysql");
      this.mysqlLoaded = true;
      return;
    } catch {
      // Not yet installed locally — try installing official DuckDB mysql extension.
    }
    try {
      await this.connection!.run("INSTALL mysql");
      await this.connection!.run("LOAD mysql");
      this.mysqlLoaded = true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load DuckDB 'mysql' extension (first open requires internet access to download it): ${detail}`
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
