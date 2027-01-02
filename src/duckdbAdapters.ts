import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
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
  runWithGeoCrsFallback,
  type DuckDBExtensionName,
} from "./duckdbExtensions";
import {
  assignZipContainerTableNames,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  findSingleFileFormatSpec,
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
import type {
  DatasetSnapshotInfo,
  DatasetStateMsg,
  DeepLinkTarget,
  SchemaColumn,
  SchemaTable,
} from "./shared/types";
import {
  detectFolderDataset,
  escapeDuckDbGlobLiteral,
  formatFolderDatasetBadge,
  isDirectoryPath,
  type DetectedFolderDataset,
} from "./folderDataset";
import {
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
  type ParsedRemoteDatasetUri,
} from "./remoteDatasetUri";
import { isScratchpadUri } from "./scratchpadUri";
import { readXlsxSheetMetadata } from "./xlsxSheets";

export type DuckDBSourceKind =
  | "single-file"
  | "xlsx"
  | "zip-container"
  | "folder-dataset"
  | "sqlite"
  | "duckdb"
  | "remote-url"
  | "scratchpad"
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
  getDatasetState?(): Omit<DatasetStateMsg, "type"> | undefined;
  selectDatasetSnapshot?(
    conn: DuckDBConnection,
    snapshotId: string | null,
    ctx: AdapterContext
  ): Promise<void>;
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
      const escaped = escapeSqlLiteral(escapeDuckDbGlobLiteral(this.filePath));
      const scope = this.isShared ? "TEMP VIEW" : "VIEW";
      const createSql = `CREATE OR REPLACE ${scope} data AS SELECT * FROM ${readerFn(this.filePath)}('${escaped}')`;
      if (spec?.id === "parquet") {
        await runWithGeoCrsFallback(connection, ctx.loadedExtensions, () =>
          connection.run(createSql)
        );
      } else {
        await connection.run(createSql);
      }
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
  private readonly xlsxSheetColumns = new Map<string, SchemaColumn[]>();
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
      this.xlsxSheetColumns.clear();
      for (const s of sheetMeta) {
        if (s.estimatedRows >= 0) {
          this.xlsxSheetEstimates.set(s.name, s.estimatedRows);
        }
        if (s.columns.length > 0) {
          this.xlsxSheetColumns.set(s.name, s.columns);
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
      const estCols = this.xlsxSheetColumns.get(sheet);
      const columns = estCols ? estCols.map((c) => ({ ...c })) : [];
      const columnsEstimated = columns.length > 0 ? true : undefined;
      if (est !== undefined && est >= 0) {
        return {
          name: sheet,
          rowCount: est,
          rowCountEstimated: true,
          columns,
          columnsEstimated,
        };
      }
      return { name: sheet, rowCount: -1, columns, columnsEstimated };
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
    const normalizedSql = sql.replace(/""/g, '"').toLowerCase();
    const referenced = this.xlsxSheets.filter((sheet) =>
      normalizedSql.includes(sheet.toLowerCase())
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
          const memberSpec = findSingleFileFormatSpec(memberPath);
          const createSql = `CREATE OR REPLACE ${scope} ${quoteIdent(tableName)} AS SELECT * FROM ${readerFn(memberPath)}('${escapedUri}')`;
          if (memberSpec?.id === "parquet") {
            await runWithGeoCrsFallback(connection, ctx.loadedExtensions, () =>
              connection.run(createSql)
            );
          } else {
            await connection.run(createSql);
          }
          this.orderedTables.push(tableName);
          createdCount++;
          if (memberSpec?.rowCountStrategy === "parquet-metadata") {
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

export class FolderDatasetAdapter implements DuckDBSourceAdapter {
  readonly kind = "folder-dataset" as const;
  readonly isInMemoryDataSource = true;
  private isShared = false;
  private detected: DetectedFolderDataset | null = null;
  private orderedTables: string[] = [];
  private snapshots: DatasetSnapshotInfo[] = [];
  private activeSnapshotId: string | null = null;

  constructor(private readonly dirPath: string) {}

  holdsFileLock(): boolean {
    return false;
  }

  private viewScope(): string {
    return this.isShared ? "TEMP VIEW" : "VIEW";
  }

  private async mountIcebergView(
    conn: DuckDBConnection,
    detected: Extract<DetectedFolderDataset, { kind: "iceberg" }>,
    snapshotId: string | null
  ): Promise<void> {
    if (snapshotId !== null && !/^-?\d+$/.test(snapshotId)) {
      throw new Error(`Invalid Iceberg snapshot ID '${snapshotId}'.`);
    }
    const args = [`'${escapeSqlLiteral(detected.scanTarget)}'`];
    if (detected.allowMovedPaths) {
      args.push("allow_moved_paths = true");
    }
    if (snapshotId !== null) {
      args.push(`snapshot_from_id = ${snapshotId}`);
    }
    await conn.run(
      `CREATE OR REPLACE ${this.viewScope()} data AS SELECT * FROM iceberg_scan(${args.join(", ")})`
    );
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    this.isShared = ctx.useSharedInstance !== false;
    const detected = detectFolderDataset(this.dirPath);
    if (!detected) {
      throw new Error(
        `No supported dataset (Delta Lake, Iceberg, Lance, Hive/sharded Parquet, or tabular files) found in folder '${path.basename(this.dirPath)}'.`
      );
    }
    this.detected = detected;
    this.orderedTables = [];
    this.snapshots = [];

    const base = await openBaseConnection(this.isShared);
    try {
      const { connection } = base;
      const scope = this.viewScope();

      switch (detected.kind) {
        case "delta": {
          await ensureDuckDBExtension(connection, ctx.loadedExtensions, "delta");
          const escapedDir = escapeSqlLiteral(detected.dirPath);
          try {
            await connection.run(
              `CREATE OR REPLACE ${scope} data AS SELECT * FROM delta_scan('${escapedDir}')`
            );
          } catch {
            const fileUrl = escapeSqlLiteral(
              pathToFileURL(detected.dirPath).href
            );
            await connection.run(
              `CREATE OR REPLACE ${scope} data AS SELECT * FROM delta_scan('${fileUrl}')`
            );
          }
          this.orderedTables = ["data"];
          break;
        }

        case "iceberg": {
          await ensureDuckDBExtension(
            connection,
            ctx.loadedExtensions,
            "iceberg"
          );
          await this.mountIcebergView(
            connection,
            detected,
            this.activeSnapshotId
          );
          this.orderedTables = ["data"];
          try {
            const snapReader = await connection.runAndReadAll(
              `SELECT sequence_number, snapshot_id, timestamp_ms FROM iceberg_snapshots('${escapeSqlLiteral(detected.scanTarget)}') ORDER BY sequence_number DESC`
            );
            for (const row of snapReader.getRows()) {
              const rawId = row[1];
              if (rawId === null || rawId === undefined) continue;
              const tsRaw = row[2];
              const timestampMs =
                tsRaw instanceof Date ? tsRaw.getTime() : Number(tsRaw ?? 0);
              this.snapshots.push({
                snapshotId: String(rawId),
                sequenceNumber: Number(row[0] ?? 0),
                timestampMs: Number.isFinite(timestampMs) ? timestampMs : 0,
              });
            }
          } catch {
            /* iceberg_snapshots is best-effort for snapshot picker UI */
          }
          break;
        }

        case "lance": {
          await ensureDuckDBExtension(connection, ctx.loadedExtensions, "lance");
          const escapedDir = escapeSqlLiteral(detected.dirPath);
          await connection.run(
            `CREATE OR REPLACE ${scope} data AS SELECT * FROM '${escapedDir}'`
          );
          this.orderedTables = ["data"];
          break;
        }

        case "lance-catalog": {
          await ensureDuckDBExtension(connection, ctx.loadedExtensions, "lance");
          let createdCount = 0;
          for (const ds of detected.datasets) {
            try {
              await connection.run(
                `CREATE OR REPLACE ${scope} ${quoteIdent(ds.tableName)} AS SELECT * FROM '${escapeSqlLiteral(ds.dirPath)}'`
              );
              this.orderedTables.push(ds.tableName);
              createdCount++;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              console.warn(
                `[DripView] Skipping unreadable Lance dataset '${ds.dirPath}': ${msg}`
              );
            }
          }
          if (createdCount === 0) {
            throw new Error(
              `No readable Lance datasets found in '${path.basename(this.dirPath)}'.`
            );
          }
          break;
        }

        case "hive-parquet": {
          const allGeoParquet = detected.parquetFiles.every((f) =>
            f.toLowerCase().endsWith(".geoparquet")
          );
          const extGlob = allGeoParquet ? "*.geoparquet" : "*.parquet";
          let sourceSql: string;
          if (!detected.truncated && detected.parquetFiles.length > 0) {
            const fileList = detected.parquetFiles
              .map((f) => `'${escapeSqlLiteral(escapeDuckDbGlobLiteral(f))}'`)
              .join(", ");
            sourceSql = `[${fileList}]`;
          } else if (detected.hiveDirPaths.length > 0) {
            const globs = detected.hiveDirPaths
              .map(
                (d) =>
                  `'${escapeSqlLiteral(escapeDuckDbGlobLiteral(d.replace(/\\/g, "/")))}/**/${extGlob}'`
              )
              .join(", ");
            sourceSql = `[${globs}]`;
          } else {
            sourceSql = `'${escapeSqlLiteral(detected.globPattern)}'`;
          }
          await runWithGeoCrsFallback(connection, ctx.loadedExtensions, () =>
            connection.run(
              `CREATE OR REPLACE ${scope} data AS SELECT * FROM read_parquet(${sourceSql}, hive_partitioning = true, union_by_name = true)`
            )
          );
          this.orderedTables = ["data"];
          if (
            detected.parquetFiles.length > 0 &&
            detected.parquetFiles.length <= 200
          ) {
            try {
              const fileList = detected.parquetFiles
                .map((f) => `'${escapeSqlLiteral(escapeDuckDbGlobLiteral(f))}'`)
                .join(", ");
              const metaReader = await connection.runAndReadAll(
                `SELECT SUM(num_rows)::BIGINT FROM parquet_file_metadata([${fileList}])`
              );
              const count = Number(metaReader.getRows()[0]?.[0]);
              if (Number.isFinite(count) && count >= 0) {
                ctx.schemaCtx.tableRowCountCache.set("data", {
                  count,
                  estimated: false,
                });
              }
            } catch {
              /* fallback to lazy counting if metadata sum fails */
            }
          }
          break;
        }

        case "sharded-parquet": {
          const fileList = detected.parquetFiles
            .map((f) => `'${escapeSqlLiteral(escapeDuckDbGlobLiteral(f))}'`)
            .join(", ");
          await runWithGeoCrsFallback(connection, ctx.loadedExtensions, () =>
            connection.run(
              `CREATE OR REPLACE ${scope} data AS SELECT * FROM read_parquet([${fileList}], union_by_name = true)`
            )
          );
          this.orderedTables = ["data"];
          if (detected.parquetFiles.length <= 200) {
            try {
              const metaReader = await connection.runAndReadAll(
                `SELECT SUM(num_rows)::BIGINT FROM parquet_file_metadata([${fileList}])`
              );
              const count = Number(metaReader.getRows()[0]?.[0]);
              if (Number.isFinite(count) && count >= 0) {
                ctx.schemaCtx.tableRowCountCache.set("data", {
                  count,
                  estimated: false,
                });
              }
            } catch {
              /* fallback to lazy counting */
            }
          }
          break;
        }

        case "multi-file": {
          const parquetPaths: string[] = [];
          const parquetPathToTable = new Map<string, string>();
          const smallNonParquetTables: string[] = [];
          let createdCount = 0;

          for (const entry of detected.entries) {
            try {
              if (entry.requiredExtension) {
                await ensureDuckDBExtension(
                  connection,
                  ctx.loadedExtensions,
                  entry.requiredExtension
                );
              }
              const escaped = escapeSqlLiteral(
                escapeDuckDbGlobLiteral(entry.filePath)
              );
              const createSql = `CREATE OR REPLACE ${scope} ${quoteIdent(entry.tableName)} AS SELECT * FROM ${entry.readerFn}('${escaped}')`;
              if (entry.formatId === "parquet") {
                await runWithGeoCrsFallback(
                  connection,
                  ctx.loadedExtensions,
                  () => connection.run(createSql)
                );
              } else {
                await connection.run(createSql);
              }
              this.orderedTables.push(entry.tableName);
              createdCount++;
              if (entry.formatId === "parquet") {
                parquetPaths.push(entry.filePath);
                parquetPathToTable.set(
                  entry.filePath.replace(/\\/g, "/").toLowerCase(),
                  entry.tableName
                );
              } else if (entry.sizeBytes <= SMALL_CONTAINER_MEMBER_BYTES) {
                smallNonParquetTables.push(entry.tableName);
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              console.warn(
                `[DripView] Skipping unreadable dataset file '${entry.relPath}': ${msg}`
              );
            }
          }

          if (createdCount === 0) {
            throw new Error(
              `No readable data files found in '${path.basename(this.dirPath)}'.`
            );
          }

          if (parquetPaths.length > 0 && parquetPaths.length <= 200) {
            try {
              const fileList = parquetPaths
                .map((f) => `'${escapeSqlLiteral(escapeDuckDbGlobLiteral(f))}'`)
                .join(", ");
              const metaReader = await connection.runAndReadAll(
                `SELECT file_name, num_rows FROM parquet_file_metadata([${fileList}])`
              );
              for (const row of metaReader.getRows()) {
                const rawName = typeof row[0] === "string" ? row[0] : "";
                const normName = rawName.replace(/\\/g, "/").toLowerCase();
                const tableName = parquetPathToTable.get(normName);
                const count = Number(row[1]);
                if (tableName && Number.isFinite(count) && count >= 0) {
                  ctx.schemaCtx.tableRowCountCache.set(tableName, {
                    count,
                    estimated: false,
                  });
                }
              }
            } catch {
              /* fallback to lazy counting */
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
              /* ignore count failure on optional text files */
            }
          }
          break;
        }
      }

      return base;
    } catch (err) {
      closeBaseConnectionOnError(base);
      throw err;
    }
  }

  getDatasetState(): Omit<DatasetStateMsg, "type"> | undefined {
    if (!this.detected) return undefined;
    const { badgeLabel, badgeTooltip } = formatFolderDatasetBadge(this.detected);
    return {
      datasetKind: this.detected.kind,
      badgeLabel,
      badgeTooltip,
      ...(this.detected.kind === "iceberg"
        ? {
            snapshots: this.snapshots,
            activeSnapshotId: this.activeSnapshotId,
          }
        : {}),
    };
  }

  async selectDatasetSnapshot(
    conn: DuckDBConnection,
    snapshotId: string | null,
    ctx: AdapterContext
  ): Promise<void> {
    if (this.detected?.kind !== "iceberg") {
      return;
    }
    await this.mountIcebergView(conn, this.detected, snapshotId);
    this.activeSnapshotId = snapshotId;
    ctx.schemaCtx.tableRowCountCache.clear();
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
      const allowed = new Set(this.orderedTables);
      const order = new Map(this.orderedTables.map((name, idx) => [name, idx]));
      const filtered = primary.filter((t) => allowed.has(t.name));
      filtered.sort(
        (a, b) =>
          (order.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.name) ?? Number.MAX_SAFE_INTEGER)
      );
      return filtered;
    }
    return primary;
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
        const escaped = escapeSqlLiteral(escapeDuckDbGlobLiteral(this.filePath));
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
  private readonly verifyWriteAllowed?: () => Promise<boolean>;

  constructor(
    remoteParams: RemoteConnectionParams,
    refreshParams?: () => Promise<RemoteConnectionParams | null>,
    verifyWriteAllowed?: () => Promise<boolean>
  ) {
    this.remoteMeta = {
      dialect: remoteParams.dialect,
      database: remoteParams.database,
    };
    this.pendingParams = remoteParams;
    this.refreshParams = refreshParams;
    this.verifyWriteAllowed = verifyWriteAllowed;
  }

  async resolveWriteParams(): Promise<RemoteConnectionParams> {
    if (this.verifyWriteAllowed) {
      const allowed = await this.verifyWriteAllowed();
      if (!allowed) {
        throw new Error(
          "Write access is disabled for this database connection. Enable Write Access in DripDB to run read/write SQL."
        );
      }
    }
    const params = this.refreshParams
      ? await this.refreshParams()
      : this.pendingParams;
    if (!params) {
      throw new Error(
        "Unable to obtain database credentials for DuckDB ATTACH write execution."
      );
    }
    return params;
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

export class RemoteUrlAdapter implements DuckDBSourceAdapter {
  readonly kind = "remote-url" as const;
  private isShared = false;
  private attachedAlias: string | null = null;
  private isAttachedDb = false;

  get isInMemoryDataSource(): boolean {
    return !this.isAttachedDb;
  }

  constructor(
    private readonly parsed: ParsedRemoteDatasetUri,
    private motherDuckToken?: string
  ) {}

  holdsFileLock(): boolean {
    return false;
  }

  async open(ctx: AdapterContext): Promise<AdapterOpenResult> {
    this.isShared = ctx.useSharedInstance !== false;
    this.attachedAlias = null;
    this.isAttachedDb = false;
    const base = await openBaseConnection(this.isShared);
    const { connection } = base;
    try {
      if (this.parsed.isMotherDuck) {
        await ensureDuckDBExtension(
          connection,
          ctx.loadedExtensions,
          "motherduck"
        );
        const token = this.motherDuckToken || process.env.MOTHERDUCK_TOKEN;
        if (token) {
          await connection.run(
            `SET motherduck_token = '${escapeSqlLiteral(token)}'`
          );
        }
        const dbAlias = this.isShared
          ? allocateInternalAlias("md")
          : "__dripview_md";
        await connection.run(
          `ATTACH '${escapeSqlLiteral(this.parsed.normalizedUri)}' AS ${quoteIdent(dbAlias)} (READ_ONLY)`
        );
        await connection.run(`USE ${quoteIdent(dbAlias)}`);
        this.attachedAlias = dbAlias;
        this.isAttachedDb = true;
        return base;
      }

      await ensureDuckDBExtension(connection, ctx.loadedExtensions, "httpfs");

      if (
        (this.parsed.scheme === "s3" || this.parsed.scheme === "s3a") &&
        (process.env.AWS_ACCESS_KEY_ID ||
          process.env.AWS_PROFILE ||
          process.env.AWS_SESSION_TOKEN)
      ) {
        try {
          await connection.run(
            `CREATE OR REPLACE TEMP SECRET __dripview_s3 (TYPE s3, PROVIDER credential_chain)`
          );
        } catch {
          // Non-fatal so public S3 buckets continue working cleanly.
        }
      }

      const lowerFile = this.parsed.fileName.toLowerCase();
      if (
        !this.parsed.isGlob &&
        (lowerFile.endsWith(".duckdb") || lowerFile.endsWith(".ddb"))
      ) {
        const dbAlias = this.isShared
          ? allocateInternalAlias("remote_db")
          : "__dripview_remote_db";
        await connection.run(
          `ATTACH '${escapeSqlLiteral(this.parsed.normalizedUri)}' AS ${quoteIdent(dbAlias)} (READ_ONLY)`
        );
        await connection.run(`USE ${quoteIdent(dbAlias)}`);
        this.attachedAlias = dbAlias;
        this.isAttachedDb = true;
        return base;
      }

      const spec = findSingleFileFormatSpec(this.parsed.fileName);
      if (spec?.requiredExtension) {
        await ensureDuckDBExtension(
          connection,
          ctx.loadedExtensions,
          spec.requiredExtension
        );
      }

      const escaped = escapeSqlLiteral(this.parsed.normalizedUri);
      const fnName = spec ? spec.readerFn : "read_parquet";
      const scope = this.isShared ? "TEMP VIEW" : "VIEW";
      const viewName = quoteIdent(this.parsed.tableName);
      const createSql = `CREATE OR REPLACE ${scope} ${viewName} AS SELECT * FROM ${fnName}('${escaped}')`;
      if (!spec || spec.id === "parquet") {
        await runWithGeoCrsFallback(connection, ctx.loadedExtensions, () =>
          connection.run(createSql)
        );
      } else {
        await connection.run(createSql);
      }

      if (!this.parsed.isGlob && (!spec || spec.rowCountStrategy === "parquet-metadata")) {
        try {
          const metaReader = await connection.runAndReadAll(
            `SELECT num_rows FROM parquet_file_metadata('${escaped}')`
          );
          const raw = metaReader.getRows()[0]?.[0];
          const count = Number(raw);
          if (Number.isFinite(count) && count >= 0) {
            ctx.schemaCtx.tableRowCountCache.set(this.parsed.tableName, {
              count,
              estimated: false,
            });
          }
        } catch {
          // Leave row count lazy on metadata errors to avoid full remote scans.
        }
      }
      return base;
    } catch (err) {
      if (this.attachedAlias) {
        try {
          await connection.run("USE memory");
          await connection.run(
            `DETACH IF EXISTS ${quoteIdent(this.attachedAlias)}`
          );
        } catch {
          /* ignore cleanup */
        }
        this.attachedAlias = null;
        this.isAttachedDb = false;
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
    if (this.isAttachedDb) {
      return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup, {
        useTempCatalog: false,
        excludeTempNames: ctx.excludeTempNames,
      });
    }
    // Always use lazy counts for remote views without metadata so multi-GB files open instantly.
    return queryPrimarySchemaTables(conn, true, ctx.schemaCtx, estLookup, {
      useTempCatalog: this.isShared,
      excludeTempNames: ctx.excludeTempNames,
    });
  }

  async onBeforeCloseConnection(conn: DuckDBConnection): Promise<void> {
    const alias = this.attachedAlias;
    this.attachedAlias = null;
    this.isAttachedDb = false;
    if (!alias) return;
    try {
      await conn.run("USE memory");
      await conn.run(`DETACH IF EXISTS ${quoteIdent(alias)}`);
    } catch {
      /* ignore detach errors */
    }
  }
}

export class ScratchpadAdapter implements DuckDBSourceAdapter {
  readonly kind = "scratchpad" as const;
  readonly isInMemoryDataSource = true;

  holdsFileLock(): boolean {
    return false;
  }

  async open(_ctx: AdapterContext): Promise<AdapterOpenResult> {
    // Dedicated in-memory instance so user DDL/ATTACH persist per tab and stay isolated.
    return openBaseConnection(false);
  }

  async listSchema(
    conn: DuckDBConnection,
    lazyCounts: boolean,
    ctx: AdapterContext,
    estLookup?: { currentDb: string; estimates: Map<string, number> }
  ): Promise<SchemaTable[]> {
    return queryPrimarySchemaTables(conn, lazyCounts, ctx.schemaCtx, estLookup, {
      useTempCatalog: false,
      excludeTempNames: ctx.excludeTempNames,
    });
  }
}

export function createDuckDBSourceAdapter(
  filePath: string,
  remoteParams?: RemoteConnectionParams,
  refreshRemoteParams?: () => Promise<RemoteConnectionParams | null>,
  motherDuckToken?: string,
  verifyWriteAllowed?: () => Promise<boolean>
): DuckDBSourceAdapter {
  if (remoteParams) {
    return new RemoteDbAdapter(
      remoteParams,
      refreshRemoteParams,
      verifyWriteAllowed
    );
  }
  if (isScratchpadUri(filePath)) {
    return new ScratchpadAdapter();
  }
  if (isRemoteDatasetUri(filePath)) {
    return new RemoteUrlAdapter(parseRemoteDatasetUri(filePath), motherDuckToken);
  }
  if (isDirectoryPath(filePath)) {
    return new FolderDatasetAdapter(filePath);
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
