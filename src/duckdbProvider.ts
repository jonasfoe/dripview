import * as fs from "fs";
import * as path from "path";
import { DuckDBInstance, DuckDBConnection } from "@duckdb/node-api";
import type { IDataProvider, RemoteConnectionParams } from "./dataProvider";
import {
  applyAttachedSource,
  attachPrimarySqlite,
  loadXlsxTableOrFallback,
  type AttachedSource,
  type SqliteAttachMode,
} from "./duckdbAttach";
import {
  attachRemoteWithSecret,
  ensureDuckDBExtension,
  type DuckDBExtensionName,
} from "./duckdbExtensions";
import {
  allocateAlias,
  assignZipContainerTableNames,
  buildSqliteImmutableUri,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  extractColumns,
  isArrowFile,
  isDataFile,
  isMzPeakFile,
  isSqliteFile,
  isUncPath,
  isXlsxFile,
  isZipContainerMemberSupported,
  quoteIdent,
  quoteTableRef,
  readerFn,
  resolveArchiveMemberTable,
  safeJsonStringify,
  sanitizeRows,
  stripDataExtension,
} from "./duckdbFormats";
import {
  fetchDuckDbTableEstimates,
  queryAttachedSchemaTables,
  queryPrimarySchemaTables,
  queryRemoteSchemaTables,
  type RowCountCacheEntry,
  type SchemaQueryContext,
  type TableCatalogEntry,
} from "./duckdbSchema";
import {
  countXmlWorksheetRows,
  readXlsxSheetMetadata,
  readXlsxSheetNames,
  type XlsxSheetMeta,
} from "./xlsxSheets";
import {
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  type ColumnInfo,
  type SchemaInfo,
  type SchemaTable,
  type SchemaColumn,
  type SortDir,
} from "./shared/types";

export {
  assignZipContainerTableNames,
  buildZipfsMemberUri,
  countXmlWorksheetRows,
  isMzPeakFile,
  isZipContainerMemberSupported,
  readXlsxSheetMetadata,
  readXlsxSheetNames,
  resolveArchiveMemberTable,
  stripDataExtension,
  isSqliteFile,
  quoteIdent,
  quoteTableRef,
  isUncPath,
  buildSqliteImmutableUri,
  safeJsonStringify,
};

export type { ColumnInfo, SchemaInfo, SchemaTable, SchemaColumn, XlsxSheetMeta };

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

export class DuckDBProvider implements IDataProvider {
  private static readonly IDLE_CLOSE_MS = 1000;
  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private readonly loadedExtensions = new Set<DuckDBExtensionName>();
  readonly filePath: string;
  readonly sourceLabel: string;
  readonly sourceTooltip: string;
  readonly engineKind = "duckdb" as const;
  readonly dialect?: "mysql" | "postgres";
  private readonly remoteParams?: RemoteConnectionParams;
  private isDataFileMode: boolean;
  private isXlsxMode: boolean;
  private isMzPeakMode: boolean;
  private isSqliteMode: boolean;
  private xlsxSheets: string[] = [];
  private mzPeakTables: string[] = [];
  private readonly xlsxSheetEstimates = new Map<string, number>();
  private loadedXlsxSheets = new Set<string>();
  private tableCatalog = new Map<string, TableCatalogEntry>();
  private readonly tableRowCountCache = new Map<string, RowCountCacheEntry>();
  private attachedSources: AttachedSource[] = [];
  private sqliteTempDir: string | null = null;
  private sqliteAttachMode: SqliteAttachMode | null = null;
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
      this.isMzPeakMode = false;
      this.isSqliteMode = false;
    } else {
      this.sourceLabel = path.basename(filePath);
      this.sourceTooltip = filePath;
      this.isDataFileMode = isDataFile(filePath);
      this.isXlsxMode = isXlsxFile(filePath);
      this.isMzPeakMode = isMzPeakFile(filePath);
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
        await ensureDuckDBExtension(
          this.connection,
          this.loadedExtensions,
          "nanoarrow"
        );
      }
      if (this.isXlsxMode) {
        await ensureDuckDBExtension(
          this.connection,
          this.loadedExtensions,
          "excel"
        );
        const sheetMeta = readXlsxSheetMetadata(this.filePath);
        this.xlsxSheets = sheetMeta.map((s) => s.name);
        this.xlsxSheetEstimates.clear();
        for (const s of sheetMeta) {
          if (s.estimatedRows >= 0) {
            this.xlsxSheetEstimates.set(s.name, s.estimatedRows);
          }
        }
        this.loadedXlsxSheets.clear();
        if (this.xlsxSheets.length === 0) {
          await loadXlsxTableOrFallback(this.connection, this.filePath, "data");
        }
      } else if (this.isMzPeakMode) {
        await ensureDuckDBExtension(
          this.connection,
          this.loadedExtensions,
          "zipfs"
        );
        await this.connection.run("SET zipfs_split = '!/'");
        const escapedArchive = escapeSqlLiteral(this.filePath);
        const contentsReader = await this.connection.runAndReadAll(
          `SELECT file_name, is_directory, is_encrypted FROM zip_contents('${escapedArchive}')`
        );
        const memberPaths: string[] = [];
        for (const row of contentsReader.getRows()) {
          const fileName = typeof row[0] === "string" ? row[0] : "";
          const isDirectory = Boolean(row[1]);
          const isEncrypted = Boolean(row[2]);
          if (
            !isDirectory &&
            !isEncrypted &&
            isZipContainerMemberSupported(fileName)
          ) {
            memberPaths.push(fileName);
          }
        }
        const entries = assignZipContainerTableNames(memberPaths);
        this.mzPeakTables = [];
        let createdCount = 0;
        for (const { memberPath, tableName } of entries) {
          const zipUri = buildZipfsMemberUri(this.filePath, memberPath);
          const escapedUri = escapeSqlLiteral(zipUri);
          try {
            await this.connection.run(
              `CREATE OR REPLACE VIEW ${quoteIdent(tableName)} AS SELECT * FROM ${readerFn(memberPath)}('${escapedUri}')`
            );
            this.mzPeakTables.push(tableName);
            createdCount++;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(
              `[DripView] Skipping unreadable container member '${memberPath}': ${msg}`
            );
          }
        }
        if (createdCount === 0) {
          throw new Error(
            `No readable Parquet or tabular entries found in ${path.basename(this.filePath)} (encrypted or unsupported entries are skipped).`
          );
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
      await ensureDuckDBExtension(
        this.connection,
        this.loadedExtensions,
        "sqlite"
      );
      const attached = await attachPrimarySqlite(
        this.connection,
        this.filePath,
        this.sqliteAttachMode
      );
      this.sqliteAttachMode = attached.mode;
      if (attached.tempDir) {
        this.sqliteTempDir = attached.tempDir;
      }
    } else if (this.remoteParams) {
      this.instance = await DuckDBInstance.create();
      this.connection = await this.instance.connect();
      const isPg = this.remoteParams.dialect === "postgres";
      const dbAlias = isPg ? "pg_db" : "mysql_db";
      const secretName = isPg ? "__dripview_pg" : "__dripview_mysql";
      await attachRemoteWithSecret(
        this.connection,
        this.remoteParams,
        dbAlias,
        secretName,
        this.loadedExtensions
      );
      await this.connection.run(`USE ${dbAlias}`);
    } else {
      this.instance = await DuckDBInstance.create(this.filePath, {
        access_mode: "READ_ONLY",
      });
      this.connection = await this.instance.connect();
    }

    for (const src of this.attachedSources) {
      await applyAttachedSource(this.connection!, src, {
        isRemotePrimary: Boolean(this.remoteParams),
        loadedExtensions: this.loadedExtensions,
      });
    }
  }

  private async ensureXlsxSheetLoaded(
    conn: DuckDBConnection,
    sheet: string
  ): Promise<void> {
    if (this.loadedXlsxSheets.has(sheet)) {
      return;
    }
    await loadXlsxTableOrFallback(conn, this.filePath, sheet, sheet);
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
    this.loadedExtensions.clear();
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

  private schemaQueryContext(): SchemaQueryContext {
    return {
      tableCatalog: this.tableCatalog,
      tableRowCountCache: this.tableRowCountCache,
      quoteTableRef: (t) => this.quoteTableRef(t),
    };
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    const lazyCounts = Boolean(opts?.lazyCounts);
    return this.withConnection(async (conn) => {
      this.tableCatalog.clear();
      const ctx = this.schemaQueryContext();
      const estLookup = lazyCounts
        ? await fetchDuckDbTableEstimates(conn)
        : undefined;

      if (this.remoteParams) {
        const tables = await queryRemoteSchemaTables(
          conn,
          this.remoteParams,
          ctx
        );
        const attached = await queryAttachedSchemaTables(
          conn,
          this.attachedSources,
          lazyCounts,
          ctx,
          estLookup
        );
        return { tables: [...tables, ...attached] };
      }

      if (this.isXlsxMode && this.xlsxSheets.length > 0) {
        const loadedMap =
          this.loadedXlsxSheets.size > 0
            ? new Map(
                (
                  await queryPrimarySchemaTables(
                    conn,
                    lazyCounts,
                    ctx,
                    estLookup
                  )
                ).map((t) => [t.name, t])
              )
            : new Map<string, SchemaTable>();
        const tables: SchemaTable[] = this.xlsxSheets.map((sheet) => {
          const loaded = loadedMap.get(sheet);
          if (loaded) return loaded;
          const est = this.xlsxSheetEstimates.get(sheet);
          if (est !== undefined && est >= 0) {
            return {
              name: sheet,
              rowCount: est,
              rowCountEstimated: true,
              columns: [],
            };
          }
          return { name: sheet, rowCount: -1, columns: [] };
        });
        const attached = await queryAttachedSchemaTables(
          conn,
          this.attachedSources,
          lazyCounts,
          ctx,
          estLookup
        );
        return { tables: [...tables, ...attached] };
      }

      const primary = await queryPrimarySchemaTables(
        conn,
        lazyCounts,
        ctx,
        estLookup
      );
      if (this.isMzPeakMode && this.mzPeakTables.length > 0) {
        const order = new Map(this.mzPeakTables.map((name, idx) => [name, idx]));
        primary.sort(
          (a, b) =>
            (order.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(b.name) ?? Number.MAX_SAFE_INTEGER)
        );
      }
      const attached = await queryAttachedSchemaTables(
        conn,
        this.attachedSources,
        lazyCounts,
        ctx,
        estLookup
      );
      return { tables: [...primary, ...attached] };
    });
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    _where?: unknown,
    pageSize = PAGE_SIZE,
    isStale?: () => boolean
  ): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
      if (isStale?.()) {
        return {
          columns: [],
          rows: [],
          totalRows: 0,
          timeMs: 0,
        };
      }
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
        .filter(
          (name): name is string => typeof name === "string" && name.length > 0
        );
    } catch {
      return [];
    }
  }

  private allocateSafeAlias(
    raw: string,
    existingDbs: readonly string[]
  ): string {
    return allocateAlias(raw, {
      isDataFileMode: this.isDataFileMode,
      isSqliteMode: this.isSqliteMode,
      isRemote: Boolean(this.remoteParams),
      filePath: this.filePath,
      existingDbs,
      attachedAliases: this.attachedSources.map((s) => s.alias),
    });
  }

  private async attachSource(
    conn: DuckDBConnection,
    src: AttachedSource
  ): Promise<void> {
    await applyAttachedSource(conn, src, {
      isRemotePrimary: Boolean(this.remoteParams),
      loadedExtensions: this.loadedExtensions,
    });
    this.attachedSources.push(src);
  }

  async attachFile(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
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
      await this.attachSource(conn, src);
      return safeAlias;
    });
  }

  async attachDatabase(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
      const src: AttachedSource = isSqliteFile(filePath)
        ? { kind: "sqlite", filePath, alias: safeAlias }
        : { kind: "duckdb", filePath, alias: safeAlias };
      await this.attachSource(conn, src);
      return safeAlias;
    });
  }

  async attachRemoteDatabase(
    params: RemoteConnectionParams,
    alias: string
  ): Promise<string> {
    return this.withConnection(async (conn) => {
      const existingDbs = await this.listExistingDatabaseNames(conn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
      const src: AttachedSource = {
        kind: params.dialect,
        params,
        alias: safeAlias,
      };
      await this.attachSource(conn, src);
      return safeAlias;
    });
  }
}
