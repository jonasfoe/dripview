import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DuckDBInstance,
  DuckDBConnection,
  DuckDBResultReader,
} from "@duckdb/node-api";
import type { IDataProvider, RemoteConnectionParams } from "./dataProvider";
import { readXlsxSheetNames } from "./xlsxSheets";
import {
  MAX_QUERY_ROWS,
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
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  timeMs: number;
  truncated?: boolean;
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

export function quoteTableRef(
  table: string,
  schemaTables?: readonly SchemaTable[]
): string {
  const entry = schemaTables?.find((t) => t.name === table);
  if (entry) {
    if (entry.catalog && entry.tableName) {
      if (entry.catalog === "temp") {
        return `${quoteIdent("temp")}.${quoteIdent("main")}.${quoteIdent(entry.tableName)}`;
      }
      if (entry.schema && entry.schema !== "main") {
        return `${quoteIdent(entry.catalog)}.${quoteIdent(entry.schema)}.${quoteIdent(entry.tableName)}`;
      }
      return `${quoteIdent(entry.catalog)}.${quoteIdent(entry.tableName)}`;
    }
    if (entry.schema && entry.schema !== "main" && entry.tableName) {
      return `${quoteIdent(entry.schema)}.${quoteIdent(entry.tableName)}`;
    }
    return quoteIdent(entry.tableName ?? entry.name);
  }
  return quoteIdent(table);
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function isSqliteLockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

/**
 * Return `true` if `filePath` is a UNC network/WSL share path (e.g. `\\wsl.localhost\...`
 * or `\\?\UNC\...`) rather than a local filesystem path or verbatim drive path.
 */
export function isUncPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    return true;
  }
  if (/^\/\/\?\//.test(normalized)) {
    return false;
  }
  return filePath.startsWith("\\\\") || filePath.startsWith("//");
}

/**
 * Build a read-only immutable SQLite URI safe across POSIX paths, Windows drive letters,
 * and Windows UNC paths (e.g. `\\wsl.localhost\Ubuntu\...` -> `file:////wsl.localhost/Ubuntu/...`).
 */
export function buildSqliteImmutableUri(filePath: string): string {
  const resolved =
    path.isAbsolute(filePath) ||
    filePath.startsWith("\\\\") ||
    /^[A-Za-z]:[/\\]/.test(filePath)
      ? filePath
      : path.resolve(filePath);
  let normalized = resolved.replace(/\\/g, "/");
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    normalized = `//${normalized.slice(8)}`;
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4);
  }
  const prefix = normalized.startsWith("//") ? "file://" : "file:";
  const encoded = normalized
    .replace(/%/g, "%25")
    .replace(/\?/g, "%3F")
    .replace(/#/g, "%23");
  return `${prefix}${encoded}?mode=ro&immutable=1`;
}

type AttachedSource =
  | { kind: "file"; filePath: string; alias: string; useTempView: boolean }
  | { kind: "xlsx"; filePath: string; alias: string; sheets: string[] }
  | { kind: "duckdb"; filePath: string; alias: string }
  | { kind: "sqlite"; filePath: string; alias: string }
  | { kind: "mysql" | "postgres"; params: RemoteConnectionParams; alias: string };

const RESERVED_CATALOG_ALIASES = new Set([
  "memory",
  "temp",
  "system",
  "sqlite_db",
  "mysql_db",
  "pg_db",
]);

export class DuckDBProvider implements IDataProvider {
  private static readonly IDLE_CLOSE_MS = 1000;
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private arrowLoaded = false;
  private sqliteLoaded = false;
  private excelLoaded = false;
  private mysqlLoaded = false;
  private postgresLoaded = false;
  readonly filePath: string;
  readonly sourceLabel: string;
  readonly sourceTooltip: string;
  readonly engineKind = "duckdb" as const;
  readonly dialect?: "mysql" | "postgres";
  private readonly remoteParams?: RemoteConnectionParams;
  private isDataFileMode: boolean;
  private isXlsxMode: boolean;
  private isSqliteMode: boolean;
  private xlsxSheets: string[] = [];
  private loadedXlsxSheets = new Set<string>();
  private tableCatalog = new Map<
    string,
    { catalog?: string; schema: string; table: string }
  >();
  private readonly tableRowCountCache = new Map<
    string,
    { count: number; estimated: boolean }
  >();
  private attachedSources: AttachedSource[] = [];
  private sqliteTempDir: string | null = null;
  private sqliteAttachMode: "direct" | "immutable" | "snapshot" | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeOps = 0;
  private opChain: Promise<void> = Promise.resolve();
  private connectPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(filePath: string, remoteParams?: RemoteConnectionParams) {
    this.filePath = filePath;
    this.remoteParams = remoteParams;
    if (remoteParams) {
      this.dialect = remoteParams.dialect;
      this.sourceLabel = remoteParams.name;
      this.sourceTooltip = `${remoteParams.user}@${remoteParams.host}:${remoteParams.port}/${remoteParams.database} (DuckDB ATTACH)`;
      this.isDataFileMode = false;
      this.isXlsxMode = false;
      this.isSqliteMode = false;
    } else {
      this.sourceLabel = path.basename(filePath);
      this.sourceTooltip = filePath;
      this.isDataFileMode = isDataFile(filePath);
      this.isXlsxMode = isXlsxFile(filePath);
      this.isSqliteMode = !this.isDataFileMode && isSqliteFile(filePath);
    }
  }

  static forRemote(params: RemoteConnectionParams): DuckDBProvider {
    return new DuckDBProvider(params.database, params);
  }

  static forMysql(params: RemoteConnectionParams): DuckDBProvider {
    return DuckDBProvider.forRemote(params);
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
    this.sqliteAttachMode = null;
    this.tableRowCountCache.clear();
    this.closeHandles();
    await this.connect();
  }

  setRemoteRowEstimates(estimates: ReadonlyMap<string, number>): void {
    for (const [tableName, count] of estimates) {
      const existing = this.tableRowCountCache.get(tableName);
      if (existing && !existing.estimated) continue;
      this.tableRowCountCache.set(tableName, { count, estimated: true });
    }
  }

  setExactRowCount(table: string, count: number): void {
    this.tableRowCountCache.set(table, { count, estimated: false });
  }

  async countTableRows(table: string): Promise<number> {
    return this.withConnection(async (conn) => {
      if (this.isXlsxMode && this.xlsxSheets.includes(table)) {
        await this.ensureXlsxSheetLoaded(conn, table);
      }
      const reader = await conn.runAndReadAll(
        `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(table)}`
      );
      const count = Number(reader.getRows()[0][0]);
      this.tableRowCountCache.set(table, { count, estimated: false });
      return count;
    });
  }

  private isRemoteTable(table: string): boolean {
    const entry = this.tableCatalog.get(table);
    if (entry?.catalog) {
      const src = this.attachedSources.find((s) => s.alias === entry.catalog);
      if (src) {
        return src.kind === "mysql" || src.kind === "postgres";
      }
      if (entry.catalog === "memory" || entry.catalog === "temp") {
        return false;
      }
      return Boolean(this.remoteParams);
    }
    return Boolean(this.remoteParams);
  }

  private async fetchDuckDbTableEstimates(conn: DuckDBConnection): Promise<{
    currentDb: string;
    estimates: Map<string, number>;
  }> {
    const estimates = new Map<string, number>();
    let currentDb = "memory";
    try {
      const dbReader = await conn.runAndReadAll("SELECT current_database()");
      const dbVal = dbReader.getRows()[0]?.[0];
      if (typeof dbVal === "string" && dbVal) {
        currentDb = dbVal;
      }
      const estReader = await conn.runAndReadAll(
        "SELECT database_name, schema_name, table_name, estimated_size FROM duckdb_tables()"
      );
      for (const row of estReader.getRows()) {
        const db = String(row[0] ?? "");
        const schema = String(row[1] ?? "");
        const tbl = String(row[2] ?? "");
        const size = Number(row[3] ?? 0);
        if (db && schema && tbl && Number.isFinite(size)) {
          estimates.set(`${db}\0${schema}\0${tbl}`, size);
        }
      }
    } catch {
      // Ignore if catalog introspection is unavailable
    }
    return { currentDb, estimates };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    // Keep in-memory data-file, remote-DB, and lock-free SQLite (`immutable` / `snapshot`)
    // sessions open so subsequent actions are instant; only release OS locks for `direct` DBs.
    const hasLocalDbAttachment = this.attachedSources.some(
      (s) => s.kind === "duckdb" || s.kind === "sqlite"
    );
    if (
      (!hasLocalDbAttachment &&
        (this.isDataFileMode ||
          this.remoteParams ||
          this.sqliteAttachMode === "immutable" ||
          this.sqliteAttachMode === "snapshot")) ||
      this.disposed
    ) {
      return;
    }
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
      if (this.isXlsxMode) {
        await this.ensureExcelExtension();
        this.xlsxSheets = readXlsxSheetNames(this.filePath);
        this.loadedXlsxSheets.clear();
        if (this.xlsxSheets.length === 0) {
          await this.loadXlsxTableOrFallback(this.connection, "data");
        }
      } else {
        const escaped = escapeSqlLiteral(this.filePath);
        await this.connection.run(
          `CREATE OR REPLACE VIEW data AS SELECT * FROM ${readerFn(this.filePath)}('${escaped}')`
        );
      }
    } else if (this.isSqliteMode) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      await this.ensureSqliteExtension();
      await this.attachSqlite(this.connection);
    } else if (this.remoteParams) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      const esc = (v: string) => v.replace(/'/g, "''");
      const p = this.remoteParams;
      if (p.dialect === "postgres") {
        await this.ensurePostgresExtension();
        await this.connection.run(`
          CREATE OR REPLACE SECRET __dripview_pg (
            TYPE POSTGRES,
            HOST '${esc(p.host)}',
            PORT ${Math.floor(p.port)},
            DATABASE '${esc(p.database)}',
            USER '${esc(p.user)}',
            PASSWORD '${esc(p.password)}'
          )
        `);
        await this.connection.run(
          "ATTACH '' AS pg_db (TYPE POSTGRES, SECRET __dripview_pg, READ_ONLY)"
        );
        await this.connection.run("USE pg_db");
      } else {
        await this.ensureMysqlExtension();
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
      }
    } else {
      this.instance = await DuckDBInstance.create(this.filePath, {
        access_mode: "READ_ONLY",
      });
      this.connection = await this.instance.connect();
    }

    for (const src of this.attachedSources) {
      await this.applyAttachedSource(this.connection!, src);
    }
  }

  private async attachSqlite(conn: DuckDBConnection): Promise<void> {
    const probeSql =
      "SELECT table_name FROM information_schema.tables WHERE table_catalog = current_database() LIMIT 1";
    const skipDirect =
      isUncPath(this.filePath) ||
      this.sqliteAttachMode === "immutable" ||
      this.sqliteAttachMode === "snapshot";

    if (!skipDirect) {
      const escaped = escapeSqlLiteral(this.filePath);
      try {
        await conn.run(
          `ATTACH '${escaped}' AS sqlite_db (TYPE sqlite, READ_ONLY, BUSY_TIMEOUT 250)`
        );
        await conn.run("USE sqlite_db");
        await conn.runAndReadAll(probeSql);
        this.sqliteAttachMode = "direct";
        return;
      } catch (err: unknown) {
        if (!isSqliteLockError(err)) {
          throw err;
        }
        try {
          await conn.run("USE memory");
          await conn.run("DETACH IF EXISTS sqlite_db");
        } catch {
          /* ignore cleanup */
        }
      }
    }

    // Tier 2: retry via UNC-safe read-only immutable SQLite URI
    if (this.sqliteAttachMode !== "snapshot") {
      const immutableUri = escapeSqlLiteral(
        buildSqliteImmutableUri(this.filePath)
      );
      try {
        await conn.run(
          `ATTACH '${immutableUri}' AS sqlite_db (TYPE sqlite, READ_ONLY)`
        );
        await conn.run("USE sqlite_db");
        await conn.runAndReadAll(probeSql);
        this.sqliteAttachMode = "immutable";
        return;
      } catch {
        try {
          await conn.run("USE memory");
          await conn.run("DETACH IF EXISTS sqlite_db");
        } catch {
          /* ignore cleanup */
        }
      }
    }

    // Tier 3: copy to a local OS temp dir (bypasses cross-FS/9P UNC locks like \\wsl.localhost)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripview-sqlite-"));
    this.sqliteTempDir = tmpDir;
    const baseName = path.basename(this.filePath) || "database.sqlite";
    const localDb = path.join(tmpDir, baseName);
    fs.copyFileSync(this.filePath, localDb);
    const walSrc = `${this.filePath}-wal`;
    if (fs.existsSync(walSrc)) {
      try {
        fs.copyFileSync(walSrc, `${localDb}-wal`);
      } catch {
        /* optional wal copy */
      }
    }
    const escapedLocal = escapeSqlLiteral(localDb);
    await conn.run(
      `ATTACH '${escapedLocal}' AS sqlite_db (TYPE sqlite, READ_ONLY)`
    );
    await conn.run("USE sqlite_db");
    await conn.runAndReadAll(probeSql);
    this.sqliteAttachMode = "snapshot";
  }

  private async loadXlsxTableOrFallback(
    conn: DuckDBConnection,
    tableName: string,
    sheetName?: string
  ): Promise<void> {
    const escaped = escapeSqlLiteral(this.filePath);
    const sheetClause = sheetName
      ? `, sheet = '${escapeSqlLiteral(sheetName)}'`
      : "";
    try {
      await conn.run(
        `CREATE OR REPLACE TABLE ${quoteIdent(tableName)} AS SELECT * FROM read_xlsx('${escaped}'${sheetClause}, empty_as_varchar = true)`
      );
    } catch {
      await conn.run(
        `CREATE OR REPLACE TABLE ${quoteIdent(tableName)} AS SELECT * FROM read_xlsx('${escaped}'${sheetClause}, all_varchar = true)`
      );
    }
  }

  private async ensureXlsxSheetLoaded(
    conn: DuckDBConnection,
    sheet: string
  ): Promise<void> {
    if (this.loadedXlsxSheets.has(sheet)) {
      return;
    }
    await this.loadXlsxTableOrFallback(conn, sheet, sheet);
    this.loadedXlsxSheets.add(sheet);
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
    if (this.sqliteTempDir) {
      try {
        fs.rmSync(this.sqliteTempDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
      this.sqliteTempDir = null;
    }
    this.connection = null;
    this.instance = null;
    this.arrowLoaded = false;
    this.sqliteLoaded = false;
    this.excelLoaded = false;
    this.mysqlLoaded = false;
    this.postgresLoaded = false;
    this.loadedXlsxSheets.clear();
  }

  private withConnection<T>(
    fn: (conn: DuckDBConnection) => Promise<T>
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("DuckDBProvider has been disposed."));
    }
    const run = this.opChain.then(async () => {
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
    });
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private quoteTableRef(table: string): string {
    const entry = this.tableCatalog.get(table);
    if (entry) {
      if (entry.catalog) {
        if (entry.catalog === "temp") {
          return `${quoteIdent("temp")}.${quoteIdent("main")}.${quoteIdent(entry.table)}`;
        }
        if (entry.schema !== "main") {
          return `${quoteIdent(entry.catalog)}.${quoteIdent(entry.schema)}.${quoteIdent(entry.table)}`;
        }
        return `${quoteIdent(entry.catalog)}.${quoteIdent(entry.table)}`;
      }
      return entry.schema === "main"
        ? quoteIdent(entry.table)
        : `${quoteIdent(entry.schema)}.${quoteIdent(entry.table)}`;
    }
    if (
      !this.isDataFileMode &&
      !this.isSqliteMode &&
      !this.remoteParams &&
      table.includes(".")
    ) {
      const dotIdx = table.indexOf(".");
      const first = table.slice(0, dotIdx);
      const rest = table.slice(dotIdx + 1);
      if (first && rest) {
        if (
          rest.includes(".") &&
          this.attachedSources.some((s) => s.alias === first)
        ) {
          const secondDot = rest.indexOf(".");
          const schema = rest.slice(0, secondDot);
          const tableName = rest.slice(secondDot + 1);
          if (schema && tableName) {
            return `${quoteIdent(first)}.${quoteIdent(schema)}.${quoteIdent(tableName)}`;
          }
        }
        return `${quoteIdent(first)}.${quoteIdent(rest)}`;
      }
    }
    return quoteIdent(table);
  }

  private async querySchemaTables(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    const colReader = await conn.runAndReadAll(`
      SELECT table_schema, table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_catalog = current_database()
        AND table_schema NOT IN ('information_schema', 'pg_catalog')
      ORDER BY CASE WHEN table_schema = 'main' THEN 0 ELSE 1 END,
               table_schema,
               table_name,
               ordinal_position
    `);
    const colRows = colReader.getRows();

    const tableMap = new Map<
      string,
      { schema: string; tableName: string; columns: SchemaColumn[] }
    >();
    for (const row of colRows) {
      const tableSchema = row[0] as string;
      const tableName = row[1] as string;
      const colName = row[2] as string;
      const colType = row[3] as string;
      const displayName =
        tableSchema === "main" ? tableName : `${tableSchema}.${tableName}`;
      if (!tableMap.has(displayName)) {
        tableMap.set(displayName, {
          schema: tableSchema,
          tableName,
          columns: [],
        });
        this.tableCatalog.set(displayName, {
          schema: tableSchema,
          table: tableName,
        });
      }
      tableMap.get(displayName)!.columns.push({ name: colName, type: colType });
    }

    const duckDbInfo = lazyCounts
      ? estLookup ?? (await this.fetchDuckDbTableEstimates(conn))
      : undefined;

    const tables: SchemaTable[] = [];
    for (const [displayName, info] of tableMap) {
      let rowCount = -1;
      let rowCountEstimated: boolean | undefined;
      const cached = this.tableRowCountCache.get(displayName);
      if (cached) {
        rowCount = cached.count;
        if (cached.estimated) rowCountEstimated = true;
      } else if (duckDbInfo) {
        const est = duckDbInfo.estimates.get(
          `${duckDbInfo.currentDb}\0${info.schema}\0${info.tableName}`
        );
        if (est !== undefined) {
          rowCount = est;
          rowCountEstimated = true;
        } else if (tableMap.size === 1) {
          try {
            const countReader = await conn.runAndReadAll(
              `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(displayName)}`
            );
            rowCount = Number(countReader.getRows()[0][0]);
            this.tableRowCountCache.set(displayName, {
              count: rowCount,
              estimated: false,
            });
          } catch {
            // ignore
          }
        }
      } else {
        try {
          const countReader = await conn.runAndReadAll(
            `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(displayName)}`
          );
          rowCount = Number(countReader.getRows()[0][0]);
          this.tableRowCountCache.set(displayName, {
            count: rowCount,
            estimated: false,
          });
        } catch {
          // ignore
        }
      }
      tables.push({
        name: displayName,
        schema: info.schema,
        tableName: info.tableName,
        rowCount,
        ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
        columns: info.columns,
      });
    }

    return tables;
  }

  private async queryAttachedTables(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    const tables: SchemaTable[] = [];
    const duckDbInfo = lazyCounts
      ? estLookup ?? (await this.fetchDuckDbTableEstimates(conn))
      : undefined;

    const hasTempViews = this.attachedSources.some(
      (s) => s.kind === "file" && s.useTempView
    );
    if (hasTempViews) {
      const tempReader = await conn.runAndReadAll(`
        SELECT table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_catalog = 'temp'
          AND table_schema = 'main'
        ORDER BY table_name, ordinal_position
      `);
      const tempMap = new Map<string, SchemaColumn[]>();
      for (const row of tempReader.getRows()) {
        const tableName = row[0] as string;
        const colName = row[1] as string;
        const colType = row[2] as string;
        if (!tempMap.has(tableName)) {
          tempMap.set(tableName, []);
        }
        tempMap.get(tableName)!.push({ name: colName, type: colType });
      }
      for (const [tableName, columns] of tempMap) {
        this.tableCatalog.set(tableName, {
          catalog: "temp",
          schema: "main",
          table: tableName,
        });
        let rowCount = -1;
        let rowCountEstimated: boolean | undefined;
        const cached = this.tableRowCountCache.get(tableName);
        if (cached) {
          rowCount = cached.count;
          if (cached.estimated) rowCountEstimated = true;
        } else if (!lazyCounts || tempMap.size === 1) {
          try {
            const countReader = await conn.runAndReadAll(
              `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(tableName)}`
            );
            rowCount = Number(countReader.getRows()[0][0]);
            this.tableRowCountCache.set(tableName, {
              count: rowCount,
              estimated: false,
            });
          } catch {
            // ignore
          }
        }
        tables.push({
          name: tableName,
          catalog: "temp",
          schema: "main",
          tableName,
          rowCount,
          ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
          columns,
        });
      }
    }

    for (const src of this.attachedSources) {
      if (src.kind === "file") continue;
      const isRemote = src.kind === "mysql" || src.kind === "postgres";
      const schemaFilter =
        src.kind === "mysql"
          ? `table_schema = '${escapeSqlLiteral(src.params.database)}'`
          : `table_schema NOT IN ('information_schema', 'pg_catalog')`;
      const colReader = await conn.runAndReadAll(`
        SELECT table_schema, table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_catalog = '${escapeSqlLiteral(src.alias)}'
          AND ${schemaFilter}
        ORDER BY CASE WHEN table_schema IN ('main', 'public') THEN 0 ELSE 1 END,
                 table_schema,
                 table_name,
                 ordinal_position
      `);
      const colMap = new Map<
        string,
        { schema: string; tableName: string; columns: SchemaColumn[] }
      >();
      for (const row of colReader.getRows()) {
        const tableSchema = row[0] as string;
        const tableName = row[1] as string;
        const colName = row[2] as string;
        const colType = row[3] as string;
        const displayName =
          src.kind === "mysql" ||
          tableSchema === "main" ||
          (src.kind === "postgres" && tableSchema === "public")
            ? `${src.alias}.${tableName}`
            : `${src.alias}.${tableSchema}.${tableName}`;
        if (!colMap.has(displayName)) {
          colMap.set(displayName, {
            schema: tableSchema,
            tableName,
            columns: [],
          });
          this.tableCatalog.set(displayName, {
            catalog: src.alias,
            schema: tableSchema,
            table: tableName,
          });
        }
        colMap.get(displayName)!.columns.push({ name: colName, type: colType });
      }
      for (const [displayName, info] of colMap) {
        let rowCount = -1;
        let rowCountEstimated: boolean | undefined;
        const cached = this.tableRowCountCache.get(displayName);
        if (cached) {
          rowCount = cached.count;
          if (cached.estimated) rowCountEstimated = true;
        } else if (isRemote) {
          rowCountEstimated = true;
        } else if (duckDbInfo) {
          const est = duckDbInfo.estimates.get(
            `${src.alias}\0${info.schema}\0${info.tableName}`
          );
          if (est !== undefined) {
            rowCount = est;
            rowCountEstimated = true;
          } else if (colMap.size === 1) {
            try {
              const countReader = await conn.runAndReadAll(
                `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(displayName)}`
              );
              rowCount = Number(countReader.getRows()[0][0]);
              this.tableRowCountCache.set(displayName, {
                count: rowCount,
                estimated: false,
              });
            } catch {
              // ignore
            }
          }
        } else {
          try {
            const countReader = await conn.runAndReadAll(
              `SELECT COUNT(*)::BIGINT FROM ${this.quoteTableRef(displayName)}`
            );
            rowCount = Number(countReader.getRows()[0][0]);
            this.tableRowCountCache.set(displayName, {
              count: rowCount,
              estimated: false,
            });
          } catch {
            // ignore
          }
        }
        tables.push({
          name: displayName,
          catalog: src.alias,
          schema: info.schema,
          tableName: info.tableName,
          rowCount,
          ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
          columns: info.columns,
        });
      }
    }

    return tables;
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    const lazyCounts = Boolean(opts?.lazyCounts);
    return this.withConnection(async (conn) => {
      this.tableCatalog.clear();
      const estLookup = lazyCounts
        ? await this.fetchDuckDbTableEstimates(conn)
        : undefined;

      if (this.remoteParams) {
        const isPg = this.remoteParams.dialect === "postgres";
        const schemaClause = isPg
          ? `table_schema NOT IN ('information_schema', 'pg_catalog')`
          : `table_schema = '${escapeSqlLiteral(this.remoteParams.database)}'`;
        const colReader = await conn.runAndReadAll(`
          SELECT table_catalog, table_schema, table_name, column_name, data_type
          FROM information_schema.columns
          WHERE (table_catalog = current_database() AND ${schemaClause})
             OR (table_catalog = 'memory' AND table_schema = 'main')
          ORDER BY CASE WHEN table_schema IN ('public', 'main') THEN 0 ELSE 1 END,
                   table_schema,
                   table_name,
                   ordinal_position
        `);
        const tableMap = new Map<
          string,
          { catalog?: string; schema: string; tableName: string; columns: SchemaColumn[] }
        >();
        for (const row of colReader.getRows()) {
          const tableCatalog = row[0] as string;
          const tableSchema = row[1] as string;
          const tableName = row[2] as string;
          const colName = row[3] as string;
          const colType = row[4] as string;
          const isMemory = tableCatalog === "memory";
          const displayName =
            isMemory || !isPg || tableSchema === "public" || tableSchema === "main"
              ? tableName
              : `${tableSchema}.${tableName}`;
          if (!tableMap.has(displayName)) {
            tableMap.set(displayName, {
              catalog: isMemory ? "memory" : undefined,
              schema: tableSchema,
              tableName,
              columns: [],
            });
            this.tableCatalog.set(
              displayName,
              isMemory
                ? { catalog: "memory", schema: "main", table: tableName }
                : { schema: isPg ? tableSchema : "main", table: tableName }
            );
          }
          tableMap.get(displayName)!.columns.push({ name: colName, type: colType });
        }
        const tables: SchemaTable[] = [];
        for (const [name, info] of tableMap) {
          const cached = this.tableRowCountCache.get(name);
          const isMemory = info.catalog === "memory";
          tables.push({
            name,
            catalog: info.catalog,
            schema: info.schema,
            tableName: info.tableName,
            rowCount: cached ? cached.count : -1,
            rowCountEstimated: cached ? cached.estimated : !isMemory,
            columns: info.columns,
          });
        }
        const attached = await this.queryAttachedTables(conn, lazyCounts, estLookup);
        return { tables: [...tables, ...attached] };
      }

      if (this.isXlsxMode && this.xlsxSheets.length > 0) {
        const loadedMap =
          this.loadedXlsxSheets.size > 0
            ? new Map(
                (await this.querySchemaTables(conn, lazyCounts, estLookup)).map((t) => [t.name, t])
              )
            : new Map<string, SchemaTable>();
        const tables: SchemaTable[] = this.xlsxSheets.map(
          (sheet) =>
            loadedMap.get(sheet) ?? { name: sheet, rowCount: -1, columns: [] }
        );
        const attached = await this.queryAttachedTables(conn, lazyCounts, estLookup);
        return { tables: [...tables, ...attached] };
      }

      const primary = await this.querySchemaTables(conn, lazyCounts, estLookup);
      const attached = await this.queryAttachedTables(conn, lazyCounts, estLookup);
      return { tables: [...primary, ...attached] };
    });
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    _where?: unknown,
    pageSize = PAGE_SIZE
  ): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
      if (this.isXlsxMode && this.xlsxSheets.includes(table)) {
        await this.ensureXlsxSheetLoaded(conn, table);
      }

      const limit = Math.max(1, Math.floor(pageSize));
      const offset = page * limit;
      const quotedTable = this.quoteTableRef(table);
      let dataSql = `SELECT * FROM ${quotedTable}`;
      if (sortCol) {
        const dir = sortDirection === "DESC" ? "DESC" : "ASC";
        dataSql += ` ORDER BY ${quoteIdent(sortCol)} ${dir}`;
      }
      dataSql += ` LIMIT ${limit + 1} OFFSET ${offset}`;
      const countSql = `SELECT COUNT(*)::BIGINT FROM ${quotedTable}`;

      const start = performance.now();
      const dataReader = await conn.runAndReadAll(dataSql);
      const rawRows = sanitizeRows(dataReader.getRowsJS());
      const hasMore = rawRows.length > limit;
      const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

      let totalRows: number;
      let totalRowsEstimated: boolean;
      const cached = this.tableRowCountCache.get(table);

      if (!hasMore) {
        totalRows = offset + rows.length;
        totalRowsEstimated = false;
        this.tableRowCountCache.set(table, {
          count: totalRows,
          estimated: false,
        });
      } else if (cached && !cached.estimated) {
        totalRows = cached.count;
        totalRowsEstimated = false;
      } else if (this.isRemoteTable(table)) {
        totalRows = cached
          ? Math.max(cached.count, offset + rows.length + 1)
          : -1;
        totalRowsEstimated = true;
      } else {
        totalRows = cached ? cached.count : -1;
        totalRowsEstimated = true;
        try {
          const countReader = await conn.runAndReadAll(countSql);
          totalRows = Number(countReader.getRows()[0][0]);
          totalRowsEstimated = false;
          this.tableRowCountCache.set(table, {
            count: totalRows,
            estimated: false,
          });
        } catch {
          if (totalRows < 0) totalRows = rows.length;
        }
      }
      const timeMs = Math.round(performance.now() - start);

      return {
        columns: extractColumns(dataReader),
        rows,
        totalRows,
        totalRowsEstimated,
        hasMore,
        timeMs,
      };
    });
  }

  async runQuery(sql: string, maxRows = MAX_QUERY_ROWS): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
      if (
        this.isXlsxMode &&
        this.xlsxSheets.length > 0 &&
        this.loadedXlsxSheets.size < this.xlsxSheets.length
      ) {
        const lowerSql = sql.toLowerCase();
        const referenced = this.xlsxSheets.filter((sheet) =>
          lowerSql.includes(sheet.toLowerCase())
        );
        const toLoad = referenced.length > 0 ? referenced : this.xlsxSheets;
        for (const sheet of toLoad) {
          await this.ensureXlsxSheetLoaded(conn, sheet);
        }
      }

      const limit =
        Number.isFinite(maxRows) && maxRows >= 0
          ? Math.floor(maxRows)
          : MAX_QUERY_ROWS;
      const start = performance.now();
      const reader = await conn.streamAndReadUntil(sql, limit + 1);
      try {
        const timeMs = Math.round(performance.now() - start);
        const rawRows = reader.getRowsJS();
        const truncated = !reader.done || rawRows.length > limit;
        const cappedRows =
          rawRows.length > limit ? rawRows.slice(0, limit) : rawRows;
        const columns = extractColumns(reader);
        const rows = sanitizeRows(cappedRows);

        return {
          columns,
          rows,
          totalRows: rows.length,
          timeMs,
          truncated,
        };
      } finally {
        reader.closeSync();
      }
    });
  }

  interrupt(): void {
    try {
      this.connection?.interrupt();
    } catch {
      /* ignore if not connected */
    }
  }

  dispose(): void {
    this.disposed = true;
    this.attachedSources = [];
    this.tableCatalog.clear();
    this.tableRowCountCache.clear();
    this.closeHandles();
  }

  get canAttachFiles(): boolean {
    return true;
  }

  private async listExistingDatabaseNames(
    conn: DuckDBConnection
  ): Promise<string[]> {
    try {
      const reader = await conn.runAndReadAll(
        "SELECT database_name FROM duckdb_databases()"
      );
      return reader
        .getRows()
        .map((row) => row[0])
        .filter((name): name is string => typeof name === "string" && name.length > 0);
    } catch {
      return [];
    }
  }

  private allocateAlias(
    raw: string,
    existingDbs: readonly string[] = []
  ): string {
    const base =
      raw
        .replace(/[^a-zA-Z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "") || "attached";
    const used = new Set(RESERVED_CATALOG_ALIASES);
    if (this.isDataFileMode) {
      used.add("data");
    } else if (!this.isSqliteMode && !this.remoteParams) {
      used.add(stripDataExtension(path.basename(this.filePath)).toLowerCase());
    }
    for (const dbName of existingDbs) {
      used.add(dbName.toLowerCase());
    }
    for (const src of this.attachedSources) {
      used.add(src.alias.toLowerCase());
    }
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}`;
      suffix++;
    }
    return candidate;
  }

  private async applyAttachedSource(
    conn: DuckDBConnection,
    src: AttachedSource
  ): Promise<void> {
    switch (src.kind) {
      case "file": {
        if (isArrowFile(src.filePath)) {
          await this.ensureArrowExtension();
        }
        if (isXlsxFile(src.filePath)) {
          await this.ensureExcelExtension();
        }
        const escaped = escapeSqlLiteral(src.filePath);
        const targetView = src.useTempView
          ? `CREATE OR REPLACE TEMP VIEW ${quoteIdent(src.alias)}`
          : this.remoteParams
            ? `CREATE OR REPLACE VIEW memory.main.${quoteIdent(src.alias)}`
            : `CREATE OR REPLACE VIEW ${quoteIdent(src.alias)}`;
        await conn.run(
          `${targetView} AS SELECT * FROM ${readerFn(src.filePath)}('${escaped}')`
        );
        break;
      }
      case "xlsx": {
        await this.ensureExcelExtension();
        const qAlias = quoteIdent(src.alias);
        const escaped = escapeSqlLiteral(src.filePath);
        await conn.run(`ATTACH ':memory:' AS ${qAlias}`);
        let loadedCount = 0;
        let lastErr: unknown;
        for (const sheet of src.sheets) {
          const qView = `${qAlias}.${quoteIdent(sheet)}`;
          const escSheet = escapeSqlLiteral(sheet);
          try {
            try {
              await conn.run(
                `CREATE OR REPLACE VIEW ${qView} AS SELECT * FROM read_xlsx('${escaped}', sheet = '${escSheet}', empty_as_varchar = true)`
              );
            } catch {
              await conn.run(
                `CREATE OR REPLACE VIEW ${qView} AS SELECT * FROM read_xlsx('${escaped}', sheet = '${escSheet}', all_varchar = true)`
              );
            }
            loadedCount++;
          } catch (err: unknown) {
            lastErr = err;
          }
        }
        if (loadedCount === 0) {
          try {
            await conn.run(`DETACH IF EXISTS ${qAlias}`);
          } catch {
            /* ignore cleanup */
          }
          throw lastErr instanceof Error
            ? lastErr
            : new Error(`Failed to load sheets from '${src.filePath}'.`);
        }
        break;
      }
      case "duckdb": {
        const escaped = escapeSqlLiteral(src.filePath);
        await conn.run(
          `ATTACH '${escaped}' AS ${quoteIdent(src.alias)} (READ_ONLY)`
        );
        break;
      }
      case "sqlite": {
        await this.ensureSqliteExtension();
        const qAlias = quoteIdent(src.alias);
        if (!isUncPath(src.filePath)) {
          try {
            await conn.run(
              `ATTACH '${escapeSqlLiteral(src.filePath)}' AS ${qAlias} (TYPE sqlite, READ_ONLY, BUSY_TIMEOUT 250)`
            );
            return;
          } catch (err: unknown) {
            if (!isSqliteLockError(err)) {
              throw err;
            }
            try {
              await conn.run(`DETACH IF EXISTS ${qAlias}`);
            } catch {
              /* ignore cleanup */
            }
          }
        }
        const immutableUri = escapeSqlLiteral(
          buildSqliteImmutableUri(src.filePath)
        );
        await conn.run(
          `ATTACH '${immutableUri}' AS ${qAlias} (TYPE sqlite, READ_ONLY)`
        );
        break;
      }
      case "mysql": {
        await this.ensureMysqlExtension();
        const p = src.params;
        const secretName = `__dripview_mysql_${src.alias}`;
        await conn.run(`
          CREATE OR REPLACE SECRET ${quoteIdent(secretName)} (
            TYPE MYSQL,
            HOST '${escapeSqlLiteral(p.host)}',
            PORT ${Math.floor(p.port)},
            DATABASE '${escapeSqlLiteral(p.database)}',
            USER '${escapeSqlLiteral(p.user)}',
            PASSWORD '${escapeSqlLiteral(p.password)}'
          )
        `);
        await conn.run(
          `ATTACH '' AS ${quoteIdent(src.alias)} (TYPE MYSQL, SECRET ${quoteIdent(secretName)}, READ_ONLY)`
        );
        break;
      }
      case "postgres": {
        await this.ensurePostgresExtension();
        const p = src.params;
        const secretName = `__dripview_pg_${src.alias}`;
        await conn.run(`
          CREATE OR REPLACE SECRET ${quoteIdent(secretName)} (
            TYPE POSTGRES,
            HOST '${escapeSqlLiteral(p.host)}',
            PORT ${Math.floor(p.port)},
            DATABASE '${escapeSqlLiteral(p.database)}',
            USER '${escapeSqlLiteral(p.user)}',
            PASSWORD '${escapeSqlLiteral(p.password)}'
          )
        `);
        await conn.run(
          `ATTACH '' AS ${quoteIdent(src.alias)} (TYPE POSTGRES, SECRET ${quoteIdent(secretName)}, READ_ONLY)`
        );
        break;
      }
    }
  }

  async attachFile(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateAlias(alias, existingDbs);
      const xlsxSheets = isXlsxFile(filePath)
        ? readXlsxSheetNames(filePath)
        : [];
      const src: AttachedSource =
        xlsxSheets.length > 0
          ? {
              kind: "xlsx",
              filePath,
              alias: safeAlias,
              sheets: xlsxSheets,
            }
          : {
              kind: "file",
              filePath,
              alias: safeAlias,
              useTempView: !this.isDataFileMode && !this.remoteParams,
            };
      await this.applyAttachedSource(conn, src);
      this.attachedSources.push(src);
      return safeAlias;
    });
  }

  async attachDatabase(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateAlias(alias, existingDbs);
      const src: AttachedSource = isSqliteFile(filePath)
        ? { kind: "sqlite", filePath, alias: safeAlias }
        : { kind: "duckdb", filePath, alias: safeAlias };
      await this.applyAttachedSource(conn, src);
      this.attachedSources.push(src);
      return safeAlias;
    });
  }

  async attachRemoteDatabase(
    params: RemoteConnectionParams,
    alias: string
  ): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateAlias(alias, existingDbs);
      const src: AttachedSource = {
        kind: params.dialect,
        params,
        alias: safeAlias,
      };
      await this.applyAttachedSource(conn, src);
      this.attachedSources.push(src);
      return safeAlias;
    });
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

  private async ensurePostgresExtension(): Promise<void> {
    if (this.postgresLoaded) return;
    this.assertConnected();
    try {
      await this.connection!.run("LOAD postgres");
      this.postgresLoaded = true;
      return;
    } catch {
      // Not yet installed locally — try installing official DuckDB postgres extension.
    }
    try {
      await this.connection!.run("INSTALL postgres");
      await this.connection!.run("LOAD postgres");
      this.postgresLoaded = true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to load DuckDB 'postgres' extension (first open requires internet access to download it): ${detail}`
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

const MAX_BLOB_PREVIEW_BYTES = 256;

function formatBlob(bytes: Uint8Array): string {
  const len = Math.min(bytes.byteLength, MAX_BLOB_PREVIEW_BYTES);
  const hex = Buffer.from(bytes.buffer, bytes.byteOffset, len).toString("hex");
  return bytes.byteLength > MAX_BLOB_PREVIEW_BYTES
    ? `\\x${hex}… (${bytes.byteLength} bytes)`
    : `\\x${hex}`;
}

export function safeJsonStringify(value: unknown): string {
  try {
    const json = JSON.stringify(
      value,
      function (this: Record<string, unknown>, key: string, v: unknown) {
        const raw =
          key !== "" && this && typeof this === "object" ? this[key] : v;
        if (raw instanceof Uint8Array) {
          return formatBlob(raw);
        }
        if (typeof v === "bigint") {
          return Number.MIN_SAFE_INTEGER <= v && v <= Number.MAX_SAFE_INTEGER
            ? Number(v)
            : v.toString();
        }
        return v;
      }
    );
    return json ?? String(value);
  } catch {
    return String(value);
  }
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
  if (value instanceof Uint8Array) {
    return formatBlob(value);
  }
  if (typeof value === "object") {
    return safeJsonStringify(value);
  }
  return value;
}
