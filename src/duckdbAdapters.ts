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
}

export interface AdapterOpenResult {
  instance: DuckDBInstance;
  connection: DuckDBConnection;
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
  onCloseHandles?(): void;
  onReconnect?(): void;
  dispose?(): void;
}

const SMALL_CONTAINER_MEMBER_BYTES = 1_048_576;

export class SingleFileAdapter implements DuckDBSourceAdapter {
  readonly kind = "single-file" as const;
  readonly isInMemoryDataSource = true;

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create();
    const connection = await instance.connect();
    const spec = findSingleFileFormatSpec(this.filePath);
    if (spec?.requiredExtension) {
      await ensureDuckDBExtension(
        connection,
        ctx.loadedExtensions,
        spec.requiredExtension
      );
    }
    const escaped = escapeSqlLiteral(this.filePath);
    await connection.run(
      `CREATE OR REPLACE VIEW data AS SELECT * FROM ${readerFn(this.filePath)}('${escaped}')`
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
    return { instance, connection };
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
  }
}

export class XlsxAdapter implements DuckDBSourceAdapter {
  readonly kind = "xlsx" as const;
  readonly isInMemoryDataSource = true;
  private xlsxSheets: string[] = [];
  private readonly xlsxSheetEstimates = new Map<string, number>();
  private readonly loadedXlsxSheets = new Set<string>();

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create();
    const connection = await instance.connect();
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
      await loadXlsxTableOrFallback(connection, this.filePath, "data");
    }
    return { instance, connection };
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    if (this.xlsxSheets.length === 0) {
      return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
    }
    const loadedMap =
      this.loadedXlsxSheets.size > 0
        ? new Map(
            (
              await queryPrimarySchemaTables(
                conn,
                lazyCounts,
                ctx.schemaCtx,
                estLookup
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
      await loadXlsxTableOrFallback(conn, this.filePath, table, table);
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
  private orderedTables: string[] = [];

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create();
    const connection = await instance.connect();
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

    for (const { memberPath, tableName } of entries) {
      const zipUri = buildZipfsMemberUri(this.filePath, memberPath);
      const escapedUri = escapeSqlLiteral(zipUri);
      try {
        await connection.run(
          `CREATE OR REPLACE VIEW ${quoteIdent(tableName)} AS SELECT * FROM ${readerFn(memberPath)}('${escapedUri}')`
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

    return { instance, connection };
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
      estLookup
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

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return this.attachMode !== "immutable" && this.attachMode !== "snapshot";
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create();
    const connection = await instance.connect();
    await ensureDuckDBExtension(connection, ctx.loadedExtensions, "sqlite");
    const attached = await attachPrimarySqlite(
      connection,
      this.filePath,
      this.attachMode
    );
    this.attachMode = attached.mode;
    if (attached.tempDir) {
      this.tempDir = attached.tempDir;
    }
    return { instance, connection };
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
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

  constructor(private readonly filePath: string) {}

  holdsFileLock(): boolean {
    return true;
  }

  async open(): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create(this.filePath, {
      access_mode: "READ_ONLY",
    });
    const connection = await instance.connect();
    return { instance, connection };
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup);
  }
}

export class RemoteDbAdapter implements DuckDBSourceAdapter {
  readonly kind = "remote" as const;
  readonly isInMemoryDataSource = false;

  constructor(private readonly remoteParams: RemoteConnectionParams) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    const instance = await DuckDBInstance.create();
    const connection = await instance.connect();
    const isPg = this.remoteParams.dialect === "postgres";
    const dbAlias = isPg ? "pg_db" : "mysql_db";
    const secretName = isPg ? "__dripview_pg" : "__dripview_mysql";
    await attachRemoteWithSecret(
      connection,
      this.remoteParams,
      dbAlias,
      secretName,
      ctx.loadedExtensions
    );
    await connection.run(`USE ${dbAlias}`);
    return { instance, connection };
  }

  async listSchema(
    conn: DuckDBConnection,
    _lazyCounts: boolean,
    ctx: AdapterContext
  ): Promise<SchemaTable[]> {
    return queryRemoteSchemaTables(conn, this.remoteParams, ctx.schemaCtx);
  }
}

export function createDuckDBSourceAdapter(
  filePath: string,
  remoteParams?: RemoteConnectionParams
): DuckDBSourceAdapter {
  if (remoteParams) {
    return new RemoteDbAdapter(remoteParams);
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
