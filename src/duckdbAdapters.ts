import * as fs from "fs";
import * as path from "path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams } from "./dataProvider";
import {
  attachPrimarySqlite,
  loadXlsxTableOrFallback,
  type SqliteAttachMode,
} from "./duckdbAttach";
import {
  attachRemoteWithSecret,
  ensureDuckDBExtension,
  type DuckDBExtensionName,
} from "./duckdbExtensions";
import {
  assignZipContainerTableNames,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  findSingleFileFormatSpec,
  getLogicalExtension,
  isDataFile,
  isSqliteFile,
  isXlsxFile,
  isZipContainerFile,
  isZipContainerMemberSupported,
  quoteIdent,
  readerFn,
  resolveArchiveMemberTable,
} from "./duckdbFormats";
import {
  allocateInternalAlias,
  getSharedDuckDBInstance,
} from "./duckdbSharedInstance";
import {
  queryPrimarySchemaTables,
  queryRemoteSchemaTables,
  type SchemaQueryContext,
} from "./duckdbSchema";
import type { DeepLinkTarget, SchemaTable } from "./shared/types";
import { readXlsxSheetMetadata } from "./xlsxSheets";

export type DuckDBSourceKind =
  | "single-file"
  | "xlsx"
  | "zip-container"
  | "sqlite"
  | "duckdb"
  | "remote";

export interface AdapterContext {
  loadedExtensions: Set<DuckDBExtensionName>;
  schemaCtx: SchemaQueryContext;
  useSharedInstance?: boolean;
  excludeTempNames?: ReadonlySet<string>;
}

export interface AdapterOpenResult {
  instance: DuckDBInstance;
  connection: DuckDBConnection;
  ownsInstance: boolean;
}

export interface DuckDBSourceAdapter {
  readonly kind: DuckDBSourceKind;
  readonly isInMemoryDataSource: boolean;
  holdsFileLock(): boolean;
  open(ctx: AdapterContext): Promise<AdapterOpenResult>;
  listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]>;
  prepareTable?(conn: DuckDBConnection, table: string): Promise<void>;
  prepareQuery?(conn: DuckDBConnection, sql: string): Promise<void>;
  resolveDeepLinkTable?(
    target: Pick<DeepLinkTarget, "table" | "archivePath">,
    tableNames: readonly string[]
  ): string | undefined;
  onBeforeCloseConnection?(conn: DuckDBConnection): Promise<void> | void;
  onCloseHandles?(): void;
  onReconnect?(): void;
  dispose?(): void;
}

const SMALL_CONTAINER_MEMBER_BYTES = 1_048_576;

async function openBaseConnection(
  useSharedInstance: boolean
): Promise<AdapterOpenResult> {
  if (useSharedInstance) {
    const instance = await getSharedDuckDBInstance();
    const connection = await instance.connect();
    return { instance, connection, ownsInstance: false };
  }
  const instance = await DuckDBInstance.create();
  const connection = await instance.connect();
  return { instance, connection, ownsInstance: true };
}

function closeBaseConnectionOnError(res: AdapterOpenResult): void {
  try {
    res.connection.disconnectSync();
  } catch {
    /* ignore */
  }
  if (res.ownsInstance) {
    try {
      res.instance.closeSync();
    } catch {
      /* ignore */
    }
  }
}

export class SingleFileAdapter implements DuckDBSourceAdapter {
  readonly kind = "single-file" as const;
  readonly isInMemoryDataSource = true;
  private isShared = false;

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    this.isShared = ctx.useSharedInstance !== false;
    const base = await openBaseConnection(this.isShared);
    try {
      const { connection } = base;
      const spec = findSingleFileFormatSpec(this.filePath);
      if (spec?.requiredExtension) {
        await ensureDuckDBExtension(
          connection,
          ctx.loadedExtensions,
          spec.requiredExtension
        );
      }
      const escaped = escapeSqlLiteral(this.filePath);
      const scope = this.isShared ? "TEMP VIEW" : "VIEW";
      await connection.run(
        `CREATE OR REPLACE ${scope} data AS SELECT * FROM ${readerFn(this.filePath)}('${escaped}')`
      );
      if (spec?.rowCountStrategy === "parquet-metadata") {
        try {
          const metaReader = await connection.runAndReadAll(
            `SELECT num_rows FROM parquet_file_metadata('${escaped}')`
          );
          const raw = metaReader.getRows()[0]?.[0];
          const count = Number(raw);
          if (Number.isFinite(count) && count >= 0) {
            ctx.schemaCtx.tableRowCountCache.set("data", {
              count,
              estimated: false,
            });
          }
        } catch {
          /* fallback to queryPrimarySchemaTables counting if metadata lookup fails */
        }
      }
      return base;
    } catch (err) {
      closeBaseConnectionOnError(base);
      throw err;
    }
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup, {
      useTempCatalog: this.isShared,
      excludeTempNames: ctx.excludeTempNames,
    });
  }
}

export class XlsxAdapter implements DuckDBSourceAdapter {
  readonly kind = "xlsx" as const;
  readonly isInMemoryDataSource = true;
  private isShared = false;
  private xlsxSheets: string[] = [];
  private readonly xlsxSheetEstimates = new Map<string, number>();
  private readonly loadedXlsxSheets = new Set<string>();

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    this.isShared = ctx.useSharedInstance !== false;
    const base = await openBaseConnection(this.isShared);
    try {
      const { connection } = base;
      await ensureDuckDBExtension(connection, ctx.loadedExtensions, "excel");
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
        await loadXlsxTableOrFallback(
          connection,
          this.filePath,
          "data",
          undefined,
          this.isShared
        );
      }
      return base;
    } catch (err) {
      closeBaseConnectionOnError(base);
      throw err;
    }
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    const schemaOpts = {
      useTempCatalog: this.isShared,
      excludeTempNames: ctx.excludeTempNames,
    };
    if (this.xlsxSheets.length === 0) {
      return queryPrimarySchemaTables(
        conn,
        lazyCounts,
        ctx.schemaCtx,
        estLookup,
        schemaOpts
      );
    }
    const loadedMap =
      this.loadedXlsxSheets.size > 0
        ? new Map(
            (
              await queryPrimarySchemaTables(
                conn,
                lazyCounts,
                ctx.schemaCtx,
                estLookup,
                schemaOpts
              )
            ).map((t) => [t.name, t])
          )
        : new Map<string, SchemaTable>();

    return this.xlsxSheets.map((sheet) => {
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
  }

  async prepareTable(conn: DuckDBConnection, table: string): Promise<void> {
    if (this.xlsxSheets.includes(table) && !this.loadedXlsxSheets.has(table)) {
      await loadXlsxTableOrFallback(
        conn,
        this.filePath,
        table,
        table,
        this.isShared
      );
      this.loadedXlsxSheets.add(table);
    }
  }

  async prepareQuery(conn: DuckDBConnection, sql: string): Promise<void> {
    if (
      this.xlsxSheets.length === 0 ||
      this.loadedXlsxSheets.size >= this.xlsxSheets.length
    ) {
      return;
    }
    const lowerSql = sql.toLowerCase();
    const referenced = this.xlsxSheets.filter((sheet) =>
      lowerSql.includes(sheet.toLowerCase())
    );
    const toLoad = referenced.length > 0 ? referenced : this.xlsxSheets;
    for (const sheet of toLoad) {
      await this.prepareTable(conn, sheet);
    }
  }

  onCloseHandles(): void {
    this.loadedXlsxSheets.clear();
  }
}

export class ZipContainerAdapter implements DuckDBSourceAdapter {
  readonly kind = "zip-container" as const;
  readonly isInMemoryDataSource = true;
  private isShared = false;
  private orderedTables: string[] = [];

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    this.isShared = ctx.useSharedInstance !== false;
    const base = await openBaseConnection(this.isShared);
    try {
      const { connection } = base;
      await ensureDuckDBExtension(connection, ctx.loadedExtensions, "zipfs");
      await connection.run("SET zipfs_split = '!/'");
      const escapedArchive = escapeSqlLiteral(this.filePath);
      const contentsReader = await connection.runAndReadAll(
        `SELECT file_name, file_size, is_directory, is_encrypted FROM zip_contents('${escapedArchive}')`
      );

      const memberSizes = new Map<string, number>();
      const memberPaths: string[] = [];
      for (const row of contentsReader.getRows()) {
        const fileName = typeof row[0] === "string" ? row[0] : "";
        const fileSize = Number(row[1] ?? 0);
        const isDirectory = Boolean(row[2]);
        const isEncrypted = Boolean(row[3]);
        if (
          !isDirectory &&
          !isEncrypted &&
          isZipContainerMemberSupported(fileName)
        ) {
          const norm = fileName.replace(/\\/g, "/").replace(/^\/+/, "");
          memberSizes.set(norm, Number.isFinite(fileSize) ? fileSize : 0);
          memberPaths.push(norm);
        }
      }

      const entries = assignZipContainerTableNames(memberPaths);
      this.orderedTables = [];
      const parquetUris: string[] = [];
      const parquetMemberToTable = new Map<string, string>();
      const smallNonParquetTables: string[] = [];
      let createdCount = 0;
      const scope = this.isShared ? "TEMP VIEW" : "VIEW";

      for (const { memberPath, tableName } of entries) {
        const zipUri = buildZipfsMemberUri(this.filePath, memberPath);
        const escapedUri = escapeSqlLiteral(zipUri);
        try {
          await connection.run(
            `CREATE OR REPLACE ${scope} ${quoteIdent(tableName)} AS SELECT * FROM ${readerFn(memberPath)}('${escapedUri}')`
          );
          this.orderedTables.push(tableName);
          createdCount++;
          if (getLogicalExtension(memberPath) === ".parquet") {
            parquetUris.push(zipUri);
            parquetMemberToTable.set(memberPath, tableName);
          } else {
            const size = memberSizes.get(memberPath) ?? Number.MAX_SAFE_INTEGER;
            if (size <= SMALL_CONTAINER_MEMBER_BYTES) {
              smallNonParquetTables.push(tableName);
            }
          }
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

      if (parquetUris.length > 0) {
        try {
          const uriList = parquetUris
            .map((u) => `'${escapeSqlLiteral(u)}'`)
            .join(", ");
          const metaReader = await connection.runAndReadAll(
            `SELECT file_name, num_rows FROM parquet_file_metadata([${uriList}])`
          );
          for (const row of metaReader.getRows()) {
            const rawName = typeof row[0] === "string" ? row[0] : "";
            const idx = rawName.lastIndexOf("!/");
            if (idx === -1) continue;
            const memberKey = rawName
              .slice(idx + 2)
              .replace(/\\/g, "/")
              .replace(/^\/+/, "");
            let tableName = parquetMemberToTable.get(memberKey);
            if (!tableName) {
              const lowerKey = memberKey.toLowerCase();
              for (const [k, v] of parquetMemberToTable) {
                if (k.toLowerCase() === lowerKey) {
                  tableName = v;
                  break;
                }
              }
            }
            const count = Number(row[1]);
            if (tableName && Number.isFinite(count) && count >= 0) {
              ctx.schemaCtx.tableRowCountCache.set(tableName, {
                count,
                estimated: false,
              });
            }
          }
        } catch {
          /* fallback to lazy counts if parquet_file_metadata fails */
        }
      }

      for (const tableName of smallNonParquetTables) {
        try {
          const countReader = await connection.runAndReadAll(
            `SELECT COUNT(*)::BIGINT FROM ${quoteIdent(tableName)}`
          );
          const count = Number(countReader.getRows()[0]?.[0]);
          if (Number.isFinite(count) && count >= 0) {
            ctx.schemaCtx.tableRowCountCache.set(tableName, {
              count,
              estimated: false,
            });
          }
        } catch {
          /* ignore count failure for optional manifest/text entries */
        }
      }

      return base;
    } catch (err) {
      closeBaseConnectionOnError(base);
      throw err;
    }
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    const primary = await queryPrimarySchemaTables(
      conn,
      lazyCounts,
      ctx.schemaCtx,
      estLookup,
      {
        useTempCatalog: this.isShared,
        excludeTempNames: ctx.excludeTempNames,
      }
    );
    if (this.orderedTables.length > 0) {
      const order = new Map(this.orderedTables.map((name, idx) => [name, idx]));
      primary.sort(
        (a, b) =>
          (order.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.name) ?? Number.MAX_SAFE_INTEGER)
      );
    }
    return primary;
  }

  resolveDeepLinkTable(
    target: Pick<DeepLinkTarget, "table" | "archivePath">,
    tableNames: readonly string[]
  ): string | undefined {
    if (target.table) return target.table;
    if (target.archivePath?.length === 1) {
      return resolveArchiveMemberTable(target.archivePath[0], tableNames);
    }
    return undefined;
  }
}

export class SqliteAdapter implements DuckDBSourceAdapter {
  readonly kind = "sqlite" as const;
  readonly isInMemoryDataSource = false;
  private attachMode: SqliteAttachMode | null = null;
  private tempDir: string | null = null;
  private attachedAlias: string | null = null;

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return this.attachMode !== "immutable" && this.attachMode !== "snapshot";
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const useShared = ctx.useSharedInstance !== false;
    const base = await openBaseConnection(useShared);
    const alias = useShared ? allocateInternalAlias("dv_sq") : "sqlite_db";
    try {
      const { connection } = base;
      await ensureDuckDBExtension(connection, ctx.loadedExtensions, "sqlite");
      const attached = await attachPrimarySqlite(
        connection,
        this.filePath,
        this.attachMode,
        alias
      );
      this.attachMode = attached.mode;
      this.attachedAlias = useShared ? alias : null;
      if (attached.tempDir) {
        this.tempDir = attached.tempDir;
      }
      return base;
    } catch (err) {
      try {
        await base.connection.run("USE memory");
        await base.connection.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
      } catch {
        /* ignore cleanup */
      }
      closeBaseConnectionOnError(base);
      throw err;
    }
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
  }

  async onBeforeCloseConnection(conn: DuckDBConnection): Promise<void> {
    if (!this.attachedAlias) return;
    const alias = this.attachedAlias;
    this.attachedAlias = null;
    try {
      await conn.run("USE memory");
      await conn.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
    } catch {
      /* ignore detach errors */
    }
  }

  private cleanupTempDir(): void {
    if (this.tempDir) {
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
      this.tempDir = null;
    }
  }

  onCloseHandles(): void {
    this.cleanupTempDir();
  }

  onReconnect(): void {
    this.attachMode = null;
  }

  dispose(): void {
    this.cleanupTempDir();
  }
}

export class DuckDbFileAdapter implements DuckDBSourceAdapter {
  readonly kind = "duckdb" as const;
  readonly isInMemoryDataSource = false;
  private attachedAlias: string | null = null;

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return true;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    if (ctx.useSharedInstance !== false) {
      const base = await openBaseConnection(true);
      const alias = allocateInternalAlias("dv_db");
      try {
        const escaped = escapeSqlLiteral(this.filePath);
        await base.connection.run(
          `ATTACH '${escaped}' AS ${quoteIdent(alias)} (READ_ONLY)`
        );
        await base.connection.run(`USE ${quoteIdent(alias)}`);
        this.attachedAlias = alias;
        return base;
      } catch (err) {
        try {
          await base.connection.run("USE memory");
          await base.connection.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
        } catch {
          /* ignore cleanup */
        }
        closeBaseConnectionOnError(base);
        throw err;
      }
    }
    this.attachedAlias = null;
    const instance = await DuckDBInstance.create(this.filePath, {
      access_mode: "READ_ONLY",
    });
    const connection = await instance.connect();
    return { instance, connection, ownsInstance: true };
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
  }

  async onBeforeCloseConnection(conn: DuckDBConnection): Promise<void> {
    if (!this.attachedAlias) return;
    const alias = this.attachedAlias;
    this.attachedAlias = null;
    try {
      await conn.run("USE memory");
      await conn.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
    } catch {
      /* ignore detach errors */
    }
  }
}

export class RemoteDbAdapter implements DuckDBSourceAdapter {
  readonly kind = "remote" as const;
  readonly isInMemoryDataSource = false;
  private attachedAlias: string | null = null;
  private secretName: string | null = null;
  private readonly remoteMeta: Pick<
    RemoteConnectionParams,
    "dialect" | "database"
  >;
  private pendingParams: RemoteConnectionParams | null;
  private readonly refreshParams?: () => Promise<RemoteConnectionParams | null>;

  constructor(
    remoteParams: RemoteConnectionParams,
    refreshParams?: () => Promise<RemoteConnectionParams | null>
  ) {
    this.remoteMeta = {
      dialect: remoteParams.dialect,
      database: remoteParams.database,
    };
    this.pendingParams = remoteParams;
    this.refreshParams = refreshParams;
  }

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const params =
      this.pendingParams ??
      (this.refreshParams ? await this.refreshParams() : null);
    if (!params) {
      throw new Error(
        "Unable to refresh database credentials for DuckDB ATTACH (check dripgrepDb.trustedCredentialExtensions or switch dripview.remoteEngine to 'native')."
      );
    }

    const useShared = ctx.useSharedInstance !== false;
    const base = await openBaseConnection(useShared);
    const isPg = params.dialect === "postgres";
    const dbAlias = useShared
      ? allocateInternalAlias(isPg ? "dv_pg" : "dv_my")
      : isPg
        ? "pg_db"
        : "mysql_db";
    const secretName = useShared
      ? allocateInternalAlias(isPg ? "dv_pg_sec" : "dv_my_sec")
      : isPg
        ? "__dripview_pg"
        : "__dripview_mysql";
    try {
      await attachRemoteWithSecret(
        base.connection,
        params,
        dbAlias,
        secretName,
        ctx.loadedExtensions
      );
      await base.connection.run(`USE ${quoteIdent(dbAlias)}`);
      this.attachedAlias = useShared ? dbAlias : null;
      this.secretName = useShared ? secretName : null;
      return base;
    } catch (err) {
      try {
        await base.connection.run("USE memory");
        await base.connection.run(`DETACH IF EXISTS ${quoteIdent(dbAlias)}`);
        await base.connection.run(`DROP SECRET IF EXISTS ${quoteIdent(secretName)}`);
      } catch {
        /* ignore cleanup */
      }
      closeBaseConnectionOnError(base);
      throw err;
    } finally {
      if (this.refreshParams) {
        this.pendingParams = null;
      }
    }
  }

  async listSchema(
    conn: DuckDBConnection,
    _lazyCounts: boolean,
    ctx: AdapterContext
  ): Promise<SchemaTable[]> {
    return queryRemoteSchemaTables(conn, this.remoteMeta, ctx.schemaCtx);
  }

  async onBeforeCloseConnection(conn: DuckDBConnection): Promise<void> {
    const alias = this.attachedAlias;
    const secret = this.secretName;
    this.attachedAlias = null;
    this.secretName = null;
    if (!alias && !secret) return;
    try {
      await conn.run("USE memory");
      if (alias) {
        await conn.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
      }
      if (secret) {
        await conn.run(`DROP SECRET IF EXISTS ${quoteIdent(secret)}`);
      }
    } catch {
      /* ignore detach errors */
    }
  }
}

export function createDuckDBSourceAdapter(
  filePath: string,
  remoteParams?: RemoteConnectionParams,
  refreshRemoteParams?: () => Promise<RemoteConnectionParams | null>
): DuckDBSourceAdapter {
  if (remoteParams) {
    return new RemoteDbAdapter(remoteParams, refreshRemoteParams);
  }
  if (isXlsxFile(filePath)) {
    return new XlsxAdapter(filePath);
  }
  if (isZipContainerFile(filePath)) {
    return new ZipContainerAdapter(filePath);
  }
  if (isDataFile(filePath)) {
    return new SingleFileAdapter(filePath);
  }
  if (isSqliteFile(filePath)) {
    return new SqliteAdapter(filePath);
  }
  return new DuckDbFileAdapter(filePath);
}
