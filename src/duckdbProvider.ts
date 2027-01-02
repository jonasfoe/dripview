import * as path from "path";
import {
  DuckDBDateValue,
  DuckDBGeometryValue,
  DuckDBInstance,
  DuckDBTypeId,
  JSDuckDBValueConverter,
  StatementType,
  dateFromDateValue,
  type DuckDBConnection,
  type DuckDBPreparedStatement,
  type DuckDBResultReader,
  type DuckDBValueConverter,
  type JS,
} from "@duckdb/node-api";
import type {
  CancellationTokenLike,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  ExecuteUserSqlResultEntry,
  IDataProvider,
  RemoteConnectionParams,
  RunQueryOptions,
} from "./dataProvider";
import {
  RemoteDbAdapter,
  createDuckDBSourceAdapter,
  type AdapterContext,
  type DuckDBSourceAdapter,
} from "./duckdbAdapters";
import {
  applyAttachedSource,
  type AttachedSource,
} from "./duckdbAttach";
import {
  attachRemoteWithSecret,
  type DuckDBExtensionName,
} from "./duckdbExtensions";
import {
  SINGLE_FILE_FORMAT_SPECS,
  allocateAlias,
  assignZipContainerTableNames,
  buildSqliteImmutableUri,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  extractColumns,
  findSingleFileFormatSpec,
  formatBlob,
  isMzPeakFile,
  isSqliteFile,
  isTacoZipFile,
  isUncPath,
  isXlsxFile,
  isZipContainerFile,
  isZipContainerMemberSupported,
  quoteIdent,
  quoteTableRef,
  resolveArchiveMemberTable,
  safeJsonStringify,
  sanitizeRows,
  stripDataExtension,
} from "./duckdbFormats";
import {
  closeSharedDuckDBInstance,
  getSharedLoadedExtensions,
} from "./duckdbSharedInstance";
import {
  fetchDuckDbTableEstimates,
  queryAttachedSchemaTables,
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
  detectFolderDataset,
  formatFolderDatasetBadge,
  isDirectoryPath,
  isShardedParquetSet,
} from "./folderDataset";
import { formatWkbAsWkt } from "./wkb";
import { parseRemoteDatasetUri } from "./remoteDatasetUri";
import {
  extractDuckDbDiagramMetadata,
  type RemoteAttachedDiagramSource,
  type SqliteDiagramSource,
} from "./diagramMetadata";
import {
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildWhereClauseSql,
  extractCellImagesFromRawRows,
  type ColumnFilter,
  type ColumnInfo,
  type DatasetStateMsg,
  type DeepLinkTarget,
  type DiagramSchemaData,
  type GitRevisionContext,
  type SchemaInfo,
  type SchemaTable,
  type SchemaColumn,
  type SortDir,
  type StoredCellImage,
} from "./shared/types";

export {
  SINGLE_FILE_FORMAT_SPECS,
  assignZipContainerTableNames,
  buildZipfsMemberUri,
  closeSharedDuckDBInstance,
  countXmlWorksheetRows,
  createDuckDBSourceAdapter,
  detectFolderDataset,
  findSingleFileFormatSpec,
  formatFolderDatasetBadge,
  isDirectoryPath,
  isMzPeakFile,
  isShardedParquetSet,
  isTacoZipFile,
  isZipContainerFile,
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
  formatWkbAsWkt,
};

export type { ColumnInfo, SchemaInfo, SchemaTable, SchemaColumn, XlsxSheetMeta };

function normalizeFileSearchPaths(dirs?: readonly string[]): string[] {
  if (!dirs || dirs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const safeJsValueConverter: DuckDBValueConverter<JS> = (
  value,
  type,
  converter
) => {
  if (value == null) return null;
  switch (type.typeId) {
    case DuckDBTypeId.DATE: {
      if (value instanceof DuckDBDateValue) {
        if (value.days === DuckDBDateValue.PosInf.days) return "infinity";
        if (value.days === DuckDBDateValue.NegInf.days) return "-infinity";
        try {
          return dateFromDateValue(value);
        } catch {
          return value.toString();
        }
      }
      return String(value);
    }
    case DuckDBTypeId.TIMESTAMP:
    case DuckDBTypeId.TIMESTAMP_S:
    case DuckDBTypeId.TIMESTAMP_MS:
    case DuckDBTypeId.TIMESTAMP_NS:
    case DuckDBTypeId.TIMESTAMP_TZ:
    case DuckDBTypeId.TIMESTAMP_TZ_NS: {
      try {
        return JSDuckDBValueConverter(value, type, converter);
      } catch {
        return String(value);
      }
    }
    case DuckDBTypeId.GEOMETRY: {
      const bytes =
        value instanceof DuckDBGeometryValue
          ? value.bytes
          : value instanceof Uint8Array
            ? value
            : null;
      if (bytes) {
        return formatWkbAsWkt(bytes) ?? formatBlob(bytes);
      }
      return String(value);
    }
    default:
      return JSDuckDBValueConverter(value, type, converter);
  }
};

export function readSafeJsRows(reader: DuckDBResultReader): unknown[][] {
  return reader.convertRows(safeJsValueConverter);
}

export interface QueryResult {
  columns: ColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  timeMs: number;
  truncated?: boolean;
  cellImages?: Map<string, StoredCellImage>;
}

export interface TableInfo {
  name: string;
  rowCount: number;
}

export interface DuckDBProviderOptions {
  sourceLabel?: string;
  sourceTooltip?: string;
  gitContext?: GitRevisionContext;
  motherDuckToken?: string;
  fileSearchPaths?: readonly string[];
  onReconnect?: () => Promise<void>;
  onDispose?: () => void;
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
  readonly gitContext?: GitRevisionContext;
  private readonly onReconnectCallback?: () => Promise<void>;
  private readonly onDisposeCallback?: () => void;
  private disposeCallbackRan = false;
  private readonly isRemoteSource: boolean;
  private readonly adapter: DuckDBSourceAdapter;
  private fileSearchPaths: string[];
  private tableCatalog = new Map<string, TableCatalogEntry>();
  private readonly tableRowCountCache = new Map<string, RowCountCacheEntry>();
  private attachedSources: AttachedSource[] = [];
  private readonly detachedLocalDbAliases = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeOps = 0;
  private opChain: Promise<void> = Promise.resolve();
  private connectPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private ownsInstance = false;
  private useDedicatedInstance = false;
  private disposed = false;

  constructor(
    filePath: string,
    remoteParams?: RemoteConnectionParams,
    refreshRemoteParams?: () => Promise<RemoteConnectionParams | null>,
    options?: DuckDBProviderOptions,
    verifyWriteAllowed?: () => Promise<boolean>
  ) {
    this.filePath = filePath;
    this.isRemoteSource = Boolean(remoteParams);
    this.gitContext = options?.gitContext;
    this.fileSearchPaths = normalizeFileSearchPaths(options?.fileSearchPaths);
    this.onReconnectCallback = options?.onReconnect;
    this.onDisposeCallback = options?.onDispose;
    this.adapter = createDuckDBSourceAdapter(
      filePath,
      remoteParams,
      refreshRemoteParams,
      options?.motherDuckToken,
      verifyWriteAllowed
    );
    this.useDedicatedInstance = this.adapter.kind === "scratchpad";
    if (remoteParams) {
      this.dialect = remoteParams.dialect;
      this.sourceLabel = options?.sourceLabel ?? remoteParams.name;
      this.sourceTooltip =
        options?.sourceTooltip ??
        `${remoteParams.user}@${remoteParams.host}:${remoteParams.port}/${remoteParams.database} (DuckDB ATTACH)`;
    } else {
      this.sourceLabel = options?.sourceLabel ?? path.basename(filePath);
      this.sourceTooltip = options?.sourceTooltip ?? filePath;
    }
  }

  static forRemote(
    params: RemoteConnectionParams,
    refreshParams?: () => Promise<RemoteConnectionParams | null>,
    verifyWriteAllowed?: () => Promise<boolean>
  ): DuckDBProvider {
    return new DuckDBProvider(
      params.database,
      params,
      refreshParams,
      undefined,
      verifyWriteAllowed
    );
  }

  static forMysql(
    params: RemoteConnectionParams,
    refreshParams?: () => Promise<RemoteConnectionParams | null>
  ): DuckDBProvider {
    return DuckDBProvider.forRemote(params, refreshParams);
  }

  isConnectionOpen(): boolean {
    return this.connection !== null;
  }

  hasAttachedAlias(alias: string): boolean {
    return this.attachedSources.some((s) => s.alias === alias);
  }

  async connect(): Promise<void> {
    this.disposed = false;
    await this.ensureConnected();
    this.scheduleIdleClose();
  }

  async reconnect(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const run = this.opChain.then(async () => {
      if (this.disposed) {
        return;
      }
      this.clearIdleTimer();
      this.activeOps++;
      try {
        this.adapter.onReconnect?.();
        this.tableRowCountCache.clear();
        this.detachedLocalDbAliases.clear();
        await this.closeHandlesAsync();
        if (this.onReconnectCallback) {
          await this.onReconnectCallback();
        }
        await this.ensureConnected();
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

  resolveDeepLinkTable(
    target: Pick<DeepLinkTarget, "table" | "archivePath">,
    tableNames: readonly string[]
  ): string | undefined {
    if (this.adapter.resolveDeepLinkTable) {
      return this.adapter.resolveDeepLinkTable(target, tableNames);
    }
    return target.table;
  }

  getDatasetState(): Omit<DatasetStateMsg, "type"> | undefined {
    return this.adapter.getDatasetState?.();
  }

  async selectDatasetSnapshot(snapshotId: string | null): Promise<void> {
    if (!this.adapter.selectDatasetSnapshot) {
      return;
    }
    await this.withConnection(async (conn) => {
      const ctx = this.adapterContext();
      await this.adapter.selectDatasetSnapshot!(conn, snapshotId, ctx);
    });
  }

  async countTableRows(table: string): Promise<number> {
    return this.withConnection(async (conn) => {
      await this.adapter.prepareTable?.(conn, table);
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
      return this.isRemoteSource;
    }
    return this.isRemoteSource;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    // Keep in-memory data-file, remote-DB, and lock-free SQLite (`immutable` / `snapshot`)
    // sessions open so subsequent actions are instant; only release OS locks for locked DBs.
    const hasLocalDbAttachment = this.attachedSources.some(
      (s) => s.kind === "duckdb" || s.kind === "sqlite"
    );
    const holdsPrimaryLock = this.adapter.holdsFileLock();
    if ((!hasLocalDbAttachment && !holdsPrimaryLock) || this.disposed) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeOps !== 0 || this.disposed) {
        return;
      }
      if (holdsPrimaryLock) {
        const run = this.opChain.then(async () => {
          if (this.activeOps === 0 && !this.disposed) {
            await this.closeHandlesAsync();
          }
        });
        this.opChain = run.then(
          () => undefined,
          () => undefined
        );
        return;
      }
      // For in-memory/scratchpad/XLSX sessions, only detach local DB files on idle so
      // in-memory tables and loaded sheets stay intact while OS file locks are released.
      const run = this.opChain.then(async () => {
        if (this.activeOps !== 0 || this.disposed || !this.connection) {
          return;
        }
        const conn = this.connection;
        const localDbSources = this.attachedSources.filter(
          (s) =>
            (s.kind === "duckdb" || s.kind === "sqlite") &&
            !this.detachedLocalDbAliases.has(s.alias)
        );
        if (localDbSources.length === 0) {
          return;
        }
        try {
          await conn.run("USE memory");
        } catch {
          /* ignore */
        }
        for (const src of localDbSources) {
          try {
            await conn.run(`DETACH IF EXISTS ${quoteIdent(src.alias)}`);
            this.detachedLocalDbAliases.add(src.alias);
          } catch {
            /* ignore detach errors on idle */
          }
        }
      });
      this.opChain = run.then(
        () => undefined,
        () => undefined
      );
    }, DuckDBProvider.IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private async ensureConnected(): Promise<DuckDBConnection> {
    this.clearIdleTimer();
    if (this.closePromise) {
      await this.closePromise;
    }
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

  private async applyFileSearchPaths(conn: DuckDBConnection): Promise<void> {
    if (this.fileSearchPaths.length === 0) return;
    const value = this.fileSearchPaths.join(",");
    try {
      await conn.run(`SET file_search_path = '${escapeSqlLiteral(value)}'`);
    } catch {
      /* ignore on engines/modes that disallow SET file_search_path */
    }
  }

  async setFileSearchPaths(dirs: readonly string[]): Promise<void> {
    const normalized = normalizeFileSearchPaths(dirs);
    if (
      normalized.length === this.fileSearchPaths.length &&
      normalized.every((d, idx) => d === this.fileSearchPaths[idx])
    ) {
      return;
    }
    this.fileSearchPaths = normalized;
    if (this.connection && !this.disposed) {
      await this.withConnection(async (conn) => {
        await this.applyFileSearchPaths(conn);
      });
    }
  }

  private async openHandles(): Promise<void> {
    const opened = await this.adapter.open(this.adapterContext());
    this.instance = opened.instance;
    this.connection = opened.connection;
    this.ownsInstance = opened.ownsInstance;

    await this.applyFileSearchPaths(this.connection);

    const extSet = this.effectiveLoadedExtensions();
    for (const src of this.attachedSources) {
      await applyAttachedSource(this.connection, src, {
        isRemotePrimary: this.adapter.kind === "remote",
        loadedExtensions: extSet,
      });
    }
  }

  private closeHandlesAsync(waitFor?: Promise<void>): Promise<void> {
    this.clearIdleTimer();
    const conn = this.connection;
    const inst = this.instance;
    const owns = this.ownsInstance;
    this.connection = null;
    this.instance = null;
    this.ownsInstance = false;
    this.detachedLocalDbAliases.clear();
    if (owns) {
      this.loadedExtensions.clear();
    }

    const prevClose = this.closePromise ?? Promise.resolve();
    const nextClose = prevClose
      .catch(() => undefined)
      .then(async () => {
        if (waitFor) {
          await waitFor.catch(() => undefined);
        }
        if (conn) {
          try {
            await this.adapter.onBeforeCloseConnection?.(conn);
          } catch {
            /* ignore detach errors on close */
          }
          try {
            conn.disconnectSync();
          } catch {
            /* already closed */
          }
        }
        if (owns && inst) {
          try {
            inst.closeSync();
          } catch {
            /* already closed */
          }
        }
        this.adapter.onCloseHandles?.();
      })
      .finally(() => {
        if (this.closePromise === nextClose) {
          this.closePromise = null;
        }
      });

    this.closePromise = nextClose;
    return nextClose;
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
        if (this.detachedLocalDbAliases.size > 0) {
          const extSet = this.effectiveLoadedExtensions();
          for (const src of this.attachedSources) {
            if (this.detachedLocalDbAliases.has(src.alias)) {
              await applyAttachedSource(conn, src, {
                isRemotePrimary: this.adapter.kind === "remote",
                loadedExtensions: extSet,
              });
              this.detachedLocalDbAliases.delete(src.alias);
            }
          }
        }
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
    if (this.adapter.kind === "duckdb" && table.includes(".")) {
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

  private effectiveLoadedExtensions(): Set<DuckDBExtensionName> {
    return this.useDedicatedInstance
      ? this.loadedExtensions
      : getSharedLoadedExtensions();
  }

  private excludeTempNames(): ReadonlySet<string> | undefined {
    const names: string[] = [];
    for (const src of this.attachedSources) {
      if (
        (src.kind === "file" && src.useTempView) ||
        (src.kind === "remote-url" && !src.isAttachedDb && src.useTempView)
      ) {
        names.push(src.alias);
      }
    }
    return names.length > 0 ? new Set(names) : undefined;
  }

  private adapterContext(): AdapterContext {
    return {
      loadedExtensions: this.effectiveLoadedExtensions(),
      schemaCtx: this.schemaQueryContext(),
      useSharedInstance: !this.useDedicatedInstance,
      excludeTempNames: this.excludeTempNames(),
    };
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    const lazyCounts = Boolean(opts?.lazyCounts);
    return this.withConnection(async (conn) => {
      this.tableCatalog.clear();
      const adapterCtx = this.adapterContext();
      const skipEstLookup =
        this.adapter.kind === "single-file" && this.attachedSources.length === 0;
      const estLookup =
        lazyCounts && !skipEstLookup
          ? await fetchDuckDbTableEstimates(conn)
          : undefined;

      const primary = await this.adapter.listSchema(
        conn,
        lazyCounts,
        adapterCtx,
        estLookup
      );
      const attached = await queryAttachedSchemaTables(
        conn,
        this.attachedSources,
        lazyCounts,
        adapterCtx.schemaCtx,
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
    isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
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
      await this.adapter.prepareTable?.(conn, table);

      const limit = Number.isFinite(pageSize)
        ? Math.max(1, Math.floor(pageSize))
        : PAGE_SIZE;
      const safePage = Number.isFinite(page) ? Math.max(0, Math.floor(page)) : 0;
      const offset = safePage * limit;
      const quotedTable = this.quoteTableRef(table);
      const hasFilters = Boolean(filters && filters.length > 0);
      const whereSql = buildWhereClauseSql(filters, { dialect: "duckdb" });
      let dataSql = `SELECT * FROM ${quotedTable}`;
      if (whereSql) {
        dataSql += ` ${whereSql}`;
      }
      if (sortCol) {
        const dir = sortDirection === "DESC" ? "DESC" : "ASC";
        dataSql += ` ORDER BY ${quoteIdent(sortCol)} ${dir}`;
      }
      dataSql += ` LIMIT ${limit + 1} OFFSET ${offset}`;

      const start = performance.now();
      const dataReader = await conn.runAndReadAll(dataSql);
      const rawJsRows = readSafeJsRows(dataReader);
      const hasMore = rawJsRows.length > limit;
      const limitedRawRows = hasMore ? rawJsRows.slice(0, limit) : rawJsRows;
      const cellImages = extractCellImagesFromRawRows(limitedRawRows);
      const rows = sanitizeRows(limitedRawRows);

      let totalRows: number;
      let totalRowsEstimated: boolean;
      const cached = hasFilters ? undefined : this.tableRowCountCache.get(table);

      if (!hasMore) {
        totalRows = offset + rows.length;
        totalRowsEstimated = false;
        if (!hasFilters) {
          this.tableRowCountCache.set(table, {
            count: totalRows,
            estimated: false,
          });
        }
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
      }
      const timeMs = Math.round(performance.now() - start);

      return {
        columns: extractColumns(dataReader),
        rows,
        totalRows,
        totalRowsEstimated,
        hasMore,
        timeMs,
        ...(cellImages.size > 0 ? { cellImages } : {}),
      };
    });
  }

  async runQuery(
    sql: string,
    maxRows = MAX_QUERY_ROWS,
    opts?: RunQueryOptions
  ): Promise<QueryResult> {
    return this.withConnection(async (conn) => {
      await this.adapter.prepareQuery?.(conn, sql);

      const limit =
        Number.isFinite(maxRows) && maxRows >= 0
          ? Math.floor(maxRows)
          : MAX_QUERY_ROWS;
      const start = performance.now();
      let prep: DuckDBPreparedStatement | null = null;
      let reader: DuckDBResultReader | null = null;
      try {
        if (opts?.singleStatement) {
          prep = await conn.prepare(sql);
          reader = await prep.streamAndReadUntil(limit + 1);
        } else {
          reader = await conn.streamAndReadUntil(sql, limit + 1);
        }
        const timeMs = Math.round(performance.now() - start);
        const rawRows = readSafeJsRows(reader);
        const truncated = !reader.done || rawRows.length > limit;
        const cappedRows =
          rawRows.length > limit ? rawRows.slice(0, limit) : rawRows;
        const columns = extractColumns(reader);
        const cellImages = extractCellImagesFromRawRows(cappedRows);
        const rows = sanitizeRows(cappedRows);

        return {
          columns,
          rows,
          totalRows: rows.length,
          timeMs,
          truncated,
          ...(cellImages.size > 0 ? { cellImages } : {}),
        };
      } finally {
        reader?.closeSync();
        prep?.destroySync();
      }
    });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async executeExtractedStatements(
    conn: DuckDBConnection,
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    const totalStart = performance.now();
    const maxRows = opts.maxRows ?? MAX_QUERY_ROWS;
    const cancelSub = token?.onCancellationRequested(() => {
      try {
        conn.interrupt();
      } catch {
        /* ignore interrupt errors */
      }
    });

    const DML_TYPES = new Set<StatementType>([
      StatementType.INSERT,
      StatementType.UPDATE,
      StatementType.DELETE,
      StatementType.MERGE_INTO,
    ]);
    const CMD_TYPES = new Set<StatementType>([
      StatementType.CREATE,
      StatementType.ALTER,
      StatementType.DROP,
      StatementType.SET,
      StatementType.VARIABLE_SET,
      StatementType.TRANSACTION,
      StatementType.ANALYZE,
      StatementType.VACUUM,
      StatementType.ATTACH,
      StatementType.DETACH,
      StatementType.LOAD,
      StatementType.COPY,
      StatementType.EXPORT,
    ]);

    try {
      const extracted = await conn.extractStatements(sql);
      const count = extracted.count;
      if (!opts.multiStatement && count > 1) {
        throw new Error(
          "Multiple SQL statements detected. Switch to Multi-statement mode or select a single statement."
        );
      }

      const entries: ExecuteUserSqlResultEntry[] = [];
      for (let idx = 0; idx < count; idx++) {
        if (token?.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        const stmtStart = performance.now();
        const prep = await extracted.prepare(idx);
        const stmtType = prep.statementType;
        try {
          const reader = await prep.runAndReadUntil(maxRows + 1);
          if (token?.isCancellationRequested) {
            throw new Error("SQL execution cancelled.");
          }
          const timeMs = Math.round(performance.now() - stmtStart);
          const columns = extractColumns(reader);
          const rawRows = readSafeJsRows(reader);
          const commandName = StatementType[stmtType] ?? "OK";
          const isCountSummary =
            columns.length === 1 &&
            columns[0].name === "Count" &&
            rawRows.length <= 1;
          const isSuccessSummary =
            columns.length === 1 &&
            columns[0].name === "Success" &&
            rawRows.length <= 1;

          if (DML_TYPES.has(stmtType) && isCountSummary) {
            entries.push({
              kind: "status",
              command: commandName,
              affectedRows: Number(rawRows[0]?.[0] ?? 0),
              timeMs,
            });
          } else if (
            CMD_TYPES.has(stmtType) &&
            (columns.length === 0 || isCountSummary || isSuccessSummary)
          ) {
            entries.push({
              kind: "status",
              command: commandName,
              affectedRows: isCountSummary ? Number(rawRows[0]?.[0] ?? 0) : 0,
              timeMs,
            });
          } else if (columns.length > 0) {
            const truncated = rawRows.length > maxRows;
            const capped = truncated ? rawRows.slice(0, maxRows) : rawRows;
            const rows = sanitizeRows(capped);
            entries.push({
              kind: "rows",
              columns,
              rows,
              totalRows: rows.length,
              ...(truncated ? { truncated: true } : {}),
              timeMs,
            });
          } else {
            entries.push({
              kind: "status",
              command: commandName,
              affectedRows: 0,
              timeMs,
            });
          }
          reader.closeSync();
        } finally {
          prep.destroySync();
        }
      }
      return {
        entries,
        totalTimeMs: Math.round(performance.now() - totalStart),
      };
    } catch (err: unknown) {
      if (token?.isCancellationRequested) {
        throw new Error("SQL execution cancelled.");
      }
      throw err;
    } finally {
      cancelSub?.dispose();
    }
  }

  async executeUserSql(
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    if (!opts.readOnly && this.adapter.kind === "duckdb") {
      return this.runSerialized(async () => {
        // Release our READ_ONLY handle/attach before opening an ephemeral RW instance.
        await this.closeHandlesAsync();
        const rwInstance = await DuckDBInstance.create(this.filePath);
        const rwConn = await rwInstance.connect();
        const loaded = new Set<DuckDBExtensionName>();
        try {
          await this.applyFileSearchPaths(rwConn);
          for (const src of this.attachedSources) {
            await applyAttachedSource(rwConn, src, {
              isRemotePrimary: false,
              loadedExtensions: loaded,
            });
          }
          return await this.executeExtractedStatements(rwConn, sql, opts, token);
        } finally {
          for (const src of this.attachedSources) {
            try {
              await rwConn.run(`DETACH IF EXISTS ${quoteIdent(src.alias)}`);
            } catch {
              /* ignore detach errors */
            }
          }
          try {
            rwConn.closeSync();
          } catch {
            /* ignore close errors */
          }
          try {
            rwInstance.closeSync();
          } catch {
            /* ignore close errors */
          }
        }
      });
    }

    if (!opts.readOnly && this.adapter.kind === "remote") {
      return this.runSerialized(async () => {
        const params = await (this.adapter as RemoteDbAdapter).resolveWriteParams();
        const rwInstance = await DuckDBInstance.create();
        const rwConn = await rwInstance.connect();
        const loaded = new Set<DuckDBExtensionName>();
        const alias = params.dialect === "postgres" ? "pg_rw" : "mysql_rw";
        const secretName =
          params.dialect === "postgres" ? "__dv_pg_rw" : "__dv_mysql_rw";
        try {
          await attachRemoteWithSecret(
            rwConn,
            params,
            alias,
            secretName,
            loaded,
            15_000,
            { readOnly: false }
          );
          await rwConn.run(`USE ${quoteIdent(alias)}`);
          await this.applyFileSearchPaths(rwConn);
          for (const src of this.attachedSources) {
            await applyAttachedSource(rwConn, src, {
              isRemotePrimary: true,
              loadedExtensions: loaded,
            });
          }
          return await this.executeExtractedStatements(rwConn, sql, opts, token);
        } finally {
          try {
            await rwConn.run("USE memory");
            await rwConn.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
            await rwConn.run(`DROP SECRET IF EXISTS ${quoteIdent(secretName)}`);
          } catch {
            /* ignore cleanup errors */
          }
          for (const src of this.attachedSources) {
            try {
              await rwConn.run(`DETACH IF EXISTS ${quoteIdent(src.alias)}`);
            } catch {
              /* ignore detach errors */
            }
          }
          try {
            rwConn.closeSync();
          } catch {
            /* ignore close errors */
          }
          try {
            rwInstance.closeSync();
          } catch {
            /* ignore close errors */
          }
        }
      });
    }

    return this.withConnection((conn) =>
      this.executeExtractedStatements(conn, sql, opts, token)
    );
  }

  interrupt(): void {
    try {
      this.connection?.interrupt();
    } catch {
      /* ignore if not connected */
    }
  }

  private runOnDispose(): void {
    if (this.disposeCallbackRan) return;
    this.disposeCallbackRan = true;
    try {
      this.onDisposeCallback?.();
    } catch {
      /* ignore cleanup errors */
    }
  }

  dispose(): void {
    this.disposed = true;
    this.interrupt();
    const drain = this.opChain.catch(() => undefined);
    this.attachedSources = [];
    this.detachedLocalDbAliases.clear();
    this.tableCatalog.clear();
    this.tableRowCountCache.clear();
    void this.closeHandlesAsync(drain).finally(() => {
      this.adapter.dispose?.();
      this.runOnDispose();
    });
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
      isDataFileMode: this.adapter.isInMemoryDataSource,
      isSqliteMode: this.adapter.kind === "sqlite",
      isRemote: this.adapter.kind === "remote",
      filePath: this.filePath,
      existingDbs,
      attachedAliases: this.attachedSources.map((s) => s.alias),
    });
  }

  private async ensureDedicatedConnection(
    conn: DuckDBConnection
  ): Promise<DuckDBConnection> {
    if (this.useDedicatedInstance) {
      return conn;
    }
    await this.closeHandlesAsync();
    this.useDedicatedInstance = true;
    return this.ensureConnected();
  }

  private async attachSource(
    conn: DuckDBConnection,
    src: AttachedSource
  ): Promise<void> {
    await applyAttachedSource(conn, src, {
      isRemotePrimary: this.adapter.kind === "remote",
      loadedExtensions: this.effectiveLoadedExtensions(),
    });
    this.attachedSources.push(src);
  }

  async attachFile(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const isZipContainer = isZipContainerFile(filePath);
      const xlsxSheets =
        !isZipContainer && isXlsxFile(filePath)
          ? readXlsxSheetNames(filePath)
          : [];
      const activeConn =
        isZipContainer || xlsxSheets.length > 0
          ? await this.ensureDedicatedConnection(conn)
          : conn;
      const existingDbs = await this.listExistingDatabaseNames(activeConn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
      const src: AttachedSource = isZipContainer
        ? {
            kind: "zip-container",
            filePath,
            alias: safeAlias,
          }
        : xlsxSheets.length > 0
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
              useTempView: true,
            };
      await this.attachSource(activeConn, src);
      return safeAlias;
    });
  }

  async attachDatabase(filePath: string, alias: string): Promise<string> {
    return this.withConnection(async (conn) => {
      const activeConn = await this.ensureDedicatedConnection(conn);
      const existingDbs = await this.listExistingDatabaseNames(activeConn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
      const src: AttachedSource = isSqliteFile(filePath)
        ? { kind: "sqlite", filePath, alias: safeAlias }
        : { kind: "duckdb", filePath, alias: safeAlias };
      await this.attachSource(activeConn, src);
      return safeAlias;
    });
  }

  async attachRemoteDatabase(
    params: RemoteConnectionParams,
    alias: string
  ): Promise<string> {
    return this.withConnection(async (conn) => {
      const activeConn = await this.ensureDedicatedConnection(conn);
      const existingDbs = await this.listExistingDatabaseNames(activeConn);
      const safeAlias = this.allocateSafeAlias(alias, existingDbs);
      const src: AttachedSource = {
        kind: params.dialect,
        params,
        alias: safeAlias,
      };
      await this.attachSource(activeConn, src);
      return safeAlias;
    });
  }

  async getDiagramMetadata(schema: SchemaInfo): Promise<DiagramSchemaData> {
    return this.withConnection(async (conn) => {
      const sqliteSources: SqliteDiagramSource[] = [];
      const remoteAttachedSources: RemoteAttachedDiagramSource[] = [];
      let currentDb: string | null = null;
      const getCurrentDb = async () => {
        if (currentDb === null) {
          const dbRes = await conn.runAndReadAll("SELECT current_database()");
          currentDb = String(dbRes.getRows()[0]?.[0] ?? "main");
        }
        return currentDb;
      };
      if (this.adapter.kind === "sqlite") {
        sqliteSources.push({
          catalog: await getCurrentDb(),
          filePath: this.filePath,
        });
      } else if (
        this.adapter.kind === "remote" &&
        (this.dialect === "postgres" || this.dialect === "mysql")
      ) {
        remoteAttachedSources.push({
          catalog: await getCurrentDb(),
          dialect: this.dialect,
        });
      }
      for (const src of this.attachedSources) {
        if (src.kind === "sqlite") {
          sqliteSources.push({ catalog: src.alias, filePath: src.filePath });
        } else if (src.kind === "postgres" || src.kind === "mysql") {
          remoteAttachedSources.push({ catalog: src.alias, dialect: src.kind });
        }
      }
      const opts: {
        sqliteSources?: SqliteDiagramSource[];
        remoteAttachedSources?: RemoteAttachedDiagramSource[];
      } = {};
      if (sqliteSources.length > 0) opts.sqliteSources = sqliteSources;
      if (remoteAttachedSources.length > 0) {
        opts.remoteAttachedSources = remoteAttachedSources;
      }
      return extractDuckDbDiagramMetadata(
        schema,
        async (sql) => {
          const reader = await conn.runAndReadAll(sql);
          return {
            columns: extractColumns(reader),
            rows: readSafeJsRows(reader),
          };
        },
        Object.keys(opts).length > 0 ? opts : undefined
      );
    });
  }

  async attachRemoteUrl(
    rawUri: string,
    alias?: string,
    motherDuckToken?: string
  ): Promise<string> {
    const parsed = parseRemoteDatasetUri(rawUri);
    const lowerFile = parsed.fileName.toLowerCase();
    const isAttachedDb =
      parsed.isMotherDuck ||
      (!parsed.isGlob &&
        (lowerFile.endsWith(".duckdb") || lowerFile.endsWith(".ddb")));
    return this.withConnection(async (conn) => {
      const activeConn = isAttachedDb
        ? await this.ensureDedicatedConnection(conn)
        : conn;
      const existingDbs = await this.listExistingDatabaseNames(activeConn);
      const safeAlias = this.allocateSafeAlias(
        alias || parsed.tableName,
        existingDbs
      );
      const useTempView = !isAttachedDb;
      const src: AttachedSource = {
        kind: "remote-url",
        parsed,
        alias: safeAlias,
        useTempView,
        isAttachedDb,
        motherDuckToken,
      };
      await this.attachSource(activeConn, src);

      if (!isAttachedDb && !parsed.isGlob) {
        const spec = findSingleFileFormatSpec(parsed.fileName);
        if (!spec || spec.rowCountStrategy === "parquet-metadata") {
          try {
            const metaReader = await activeConn.runAndReadAll(
              `SELECT num_rows FROM parquet_file_metadata('${escapeSqlLiteral(parsed.normalizedUri)}')`
            );
            const raw = metaReader.getRows()[0]?.[0];
            const count = Number(raw);
            if (Number.isFinite(count) && count >= 0) {
              this.tableRowCountCache.set(safeAlias, {
                count,
                estimated: false,
              });
            }
          } catch {
            // Leave row count lazy on metadata errors to avoid full remote scans.
          }
        }
      }
      return safeAlias;
    });
  }
}
