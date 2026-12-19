import * as duckdb from "@duckdb/duckdb-wasm";
import type {
  IDataProvider,
  IQueryResult,
  RemoteConnectionParams,
  RemoteWhereFilter,
} from "../dataProvider";
import {
  DIFF_CACHE_TABLE_PREFIX,
  escapeSqlLiteral,
  formatBlob,
  quoteIdent,
  quoteTableRef,
  safeJsonStringify,
  stripDataExtension,
} from "../duckdbFormatSpecs";
import {
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildWhereClauseSql,
  type ColumnFilter,
  type ColumnInfo,
  type SchemaColumn,
  type SchemaInfo,
  type SchemaTable,
  type SortDir,
} from "../shared/types";
import { formatWkbAsWkt } from "../wkb";

export type WebFileKind =
  | "parquet"
  | "csv"
  | "tsv"
  | "json"
  | "arrow"
  | "duckdb";

const SQLITE_MAGIC_BYTES = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74,
  0x20, 0x33, 0x00,
] as const;

const RESERVED_ALIASES = new Set([
  "memory",
  "temp",
  "system",
  "main",
  "information_schema",
  "pg_catalog",
]);

function hasSqliteMagic(bytes?: Uint8Array): boolean {
  if (!bytes || bytes.byteLength < SQLITE_MAGIC_BYTES.length) return false;
  for (let i = 0; i < SQLITE_MAGIC_BYTES.length; i++) {
    if (bytes[i] !== SQLITE_MAGIC_BYTES[i]) return false;
  }
  return true;
}

function getFileExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  const compound = lower.match(/(\.(?:csv|tsv|json|jsonl|ndjson)\.(?:gz|zst))$/);
  if (compound) return compound[1];
  const m = lower.match(/(\.[^./\\]+)$/);
  return m ? m[1] : "";
}

export function classifyWebFileFormat(
  fileName: string,
  bytes?: Uint8Array
):
  | { supported: true; kind: WebFileKind; ext: string }
  | { supported: false; ext: string; reason: string } {
  const ext = getFileExtension(fileName);
  switch (ext) {
    case ".parquet":
    case ".geoparquet":
      return { supported: true, kind: "parquet", ext };
    case ".csv":
      return { supported: true, kind: "csv", ext };
    case ".tsv":
      return { supported: true, kind: "tsv", ext };
    case ".json":
    case ".jsonl":
    case ".ndjson":
      return { supported: true, kind: "json", ext };
    case ".arrow":
    case ".arrows":
    case ".ipc":
    case ".feather":
      return { supported: true, kind: "arrow", ext };
    case ".duckdb":
    case ".ddb":
      return { supported: true, kind: "duckdb", ext };
    case ".db":
      if (hasSqliteMagic(bytes)) {
        return {
          supported: false,
          ext,
          reason:
            "SQLite databases (.sqlite, .sqlite3, or SQLite .db files) require DripView Desktop.",
        };
      }
      return { supported: true, kind: "duckdb", ext };
    case ".sqlite":
    case ".sqlite3":
      return {
        supported: false,
        ext,
        reason:
          "SQLite databases are not bundled in DripView Web yet. Open this file in DripView Desktop.",
      };
    case ".xlsx":
      return {
        supported: false,
        ext,
        reason:
          "Excel (.xlsx) workbooks are not bundled in DripView Web yet. Open this file in DripView Desktop.",
      };
    case ".vortex":
      return {
        supported: false,
        ext,
        reason:
          "Vortex (.vortex) files require DripView Desktop.",
      };
    case ".mzpeak":
    case ".tacozip":
    case ".zip":
      return {
        supported: false,
        ext,
        reason: `Archive container files (${ext}) are not supported in DripView Web yet. Open this file in DripView Desktop.`,
      };
    default:
      if (ext.endsWith(".gz") || ext.endsWith(".zst")) {
        return {
          supported: false,
          ext,
          reason: `Compressed files (${ext}) are not supported in DripView Web yet. Open this file in DripView Desktop.`,
        };
      }
      return {
        supported: false,
        ext,
        reason: `Unsupported file format (${ext || "unknown"}) in DripView Web. Supported formats: Parquet, GeoParquet, CSV, TSV, JSON/JSONL, Arrow/Feather, and DuckDB.`,
      };
  }
}

function sanitizeIdentifierBase(raw: string): string {
  return (
    raw.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "data"
  );
}

function baseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function formatIsoDateUtc(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  return d.toISOString().slice(0, 10);
}

function formatIsoTimestampUtc(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  return d.toISOString();
}

function arrowDecimalToString(raw: Uint32Array, scale: number): string {
  // Little-endian two's complement 128-bit integer in Uint32Array(4).
  const words = raw.length;
  const isNeg = words > 0 && (raw[words - 1] & 0x80000000) !== 0;
  let value = 0n;
  for (let i = words - 1; i >= 0; i--) {
    value = (value << 32n) | BigInt(raw[i] >>> 0);
  }
  if (isNeg) {
    const mod = 1n << BigInt(words * 32);
    value -= mod;
  }
  const neg = value < 0n;
  let digits = (neg ? -value : value).toString();
  if (scale <= 0) {
    return neg ? `-${digits}` : digits;
  }
  if (digits.length <= scale) {
    digits = digits.padStart(scale + 1, "0");
  }
  const split = digits.length - scale;
  const intPart = digits.slice(0, split);
  const fracPart = digits.slice(split);
  return `${neg ? "-" : ""}${intPart}.${fracPart}`;
}

function arrowTypeToDuckDbString(type: { toString(): string } & Record<string, unknown>): string {
  const raw = type.toString();
  const upper = raw.toUpperCase();
  if (upper.startsWith("INT8")) return "TINYINT";
  if (upper.startsWith("INT16")) return "SMALLINT";
  if (upper.startsWith("INT32")) return "INTEGER";
  if (upper.startsWith("INT64")) return "BIGINT";
  if (upper.startsWith("UINT8")) return "UTINYINT";
  if (upper.startsWith("UINT16")) return "USMALLINT";
  if (upper.startsWith("UINT32")) return "UINTEGER";
  if (upper.startsWith("UINT64")) return "UBIGINT";
  if (upper.startsWith("FLOAT32")) return "FLOAT";
  if (upper.startsWith("FLOAT64")) return "DOUBLE";
  if (upper === "BOOL") return "BOOLEAN";
  if (upper === "UTF8" || upper === "LARGEUTF8") return "VARCHAR";
  if (upper === "BINARY" || upper === "LARGEBINARY" || upper.startsWith("FIXEDSIZEBINARY")) return "BLOB";
  if (upper.startsWith("DATE32") || upper === "DATE<DAY>") return "DATE";
  if (upper.startsWith("DATE64") || upper.startsWith("TIMESTAMP")) return "TIMESTAMP";
  if (upper.startsWith("DECIMAL")) return raw.toUpperCase();
  if (upper === "NULL") return "SQLNULL";
  return raw;
}

function normalizeArrowCell(
  val: unknown,
  fieldType: { toString(): string; typeId?: number; unit?: number; scale?: number },
  declaredType: string
): unknown {
  if (val === null || val === undefined) return null;

  const upperType = declaredType.toUpperCase();
  const arrowStr = fieldType.toString().toUpperCase();

  if (val instanceof Uint8Array) {
    if (upperType.includes("GEOMETRY") || arrowStr.includes("GEOMETRY")) {
      const wkt = formatWkbAsWkt(val);
      if (wkt !== null) return wkt;
    }
    return formatBlob(val);
  }

  if (val instanceof Uint32Array && arrowStr.startsWith("DECIMAL")) {
    const scale = typeof fieldType.scale === "number" ? fieldType.scale : 0;
    return arrowDecimalToString(val, scale);
  }

  if (val instanceof Date) {
    return upperType === "DATE"
      ? val.toISOString().slice(0, 10)
      : val.toISOString();
  }

  if (typeof val === "number") {
    if (arrowStr.startsWith("DATE")) {
      return formatIsoDateUtc(val);
    }
    if (arrowStr.startsWith("TIMESTAMP")) {
      // Arrow JS converts Timestamp vectors to ms when calling vector.get(i).
      return formatIsoTimestampUtc(val);
    }
    return val;
  }

  if (typeof val === "bigint") {
    if (arrowStr.startsWith("TIMESTAMP")) {
      // Scale unit: 0=s, 1=ms, 2=us, 3=ns
      const unit = typeof fieldType.unit === "number" ? fieldType.unit : 2;
      let ms: bigint;
      if (unit === 0) ms = val * 1000n;
      else if (unit === 1) ms = val;
      else if (unit === 2) ms = val / 1000n;
      else ms = val / 1_000_000n;
      return formatIsoTimestampUtc(Number(ms));
    }
    if (Number.MIN_SAFE_INTEGER <= val && val <= Number.MAX_SAFE_INTEGER) {
      return Number(val);
    }
    return val.toString();
  }

  if (typeof val === "object") {
    const maybeToJson = (val as { toJSON?: () => unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      try {
        return safeJsonStringify(maybeToJson.call(val));
      } catch {
        // Fall through
      }
    }
    return safeJsonStringify(val);
  }

  return val;
}

export interface DuckDBWasmAssets {
  wasmUrl: string;
  workerUrl: string;
}

export interface DuckDBWasmInitOptions {
  fileName: string;
  filePath: string;
  bytes: Uint8Array;
  assets: DuckDBWasmAssets;
}

interface PrimaryTableEntry {
  name: string;
  catalog?: string;
  schema?: string;
  tableName?: string;
  kind: WebFileKind;
  vfsPath?: string;
}

async function createBlobWorker(workerUrl: string): Promise<Worker> {
  // Fetch worker source and boot from a same-origin Blob URL (required inside VS Code Webviews).
  try {
    const res = await fetch(workerUrl);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching DuckDB worker`);
    }
    const code = await res.text();
    const blob = new Blob([code], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    // Revoking is safe after the worker starts loading, though deferring slightly avoids races.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return worker;
  } catch (fetchErr) {
    // Fallback to importScripts shim in case fetch is blocked but worker importScripts is allowed.
    const shim = `importScripts(${JSON.stringify(workerUrl)});`;
    const blob = new Blob([shim], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      const worker = new Worker(url);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      return worker;
    } catch {
      URL.revokeObjectURL(url);
      throw fetchErr;
    }
  }
}

export class DuckDBWasmProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly engineKind = "duckdb" as const;
  public readonly canAttachFiles = true;

  private db: duckdb.AsyncDuckDB | null = null;
  private conn: duckdb.AsyncDuckDBConnection | null = null;
  private cachedSchema: SchemaInfo | null = null;
  private readonly primaryEntries = new Map<string, PrimaryTableEntry>();
  private readonly rowCountCache = new Map<string, { count: number; estimated: boolean }>();
  private readonly attachedAliases = new Set<string>();
  private readonly attachedCatalogs = new Set<string>();
  private readonly registeredVfsFiles = new Set<string>();
  private currentBytes: Uint8Array;
  private readonly fileName: string;
  private readonly filePath: string;
  private readonly assets: DuckDBWasmAssets;
  private primaryCatalog: string | null = null;
  private primaryFileKind: WebFileKind | null = null;
  private nextVfsId = 1;
  private disposed = false;

  constructor(opts: DuckDBWasmInitOptions) {
    this.fileName = opts.fileName;
    this.filePath = opts.filePath;
    this.currentBytes = opts.bytes;
    this.assets = opts.assets;
    this.sourceLabel = baseName(opts.fileName || opts.filePath);
    this.sourceTooltip = `${opts.filePath} (DuckDB-Wasm)`;
  }

  public updateBytes(fileName: string, bytes: Uint8Array): void {
    this.currentBytes = bytes;
    if (fileName && fileName !== this.fileName) {
      // Keep original sourceLabel; reload uses latest bytes.
    }
  }

  async connect(): Promise<void> {
    if (this.conn) return;

    const classified = classifyWebFileFormat(this.fileName, this.currentBytes);
    if (!classified.supported) {
      throw new Error(classified.reason);
    }

    const worker = await createBlobWorker(this.assets.workerUrl);
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    try {
      await db.instantiate(this.assets.wasmUrl);
      await db.open({});
      const conn = await db.connect();
      this.db = db;
      this.conn = conn;
      await this.mountPrimaryFile(classified.kind, this.fileName, this.currentBytes);
    } catch (err) {
      await db.terminate().catch(() => {});
      throw err;
    }
  }

  async reconnect(): Promise<void> {
    this.cachedSchema = null;
    this.primaryEntries.clear();
    this.rowCountCache.clear();
    this.attachedAliases.clear();
    this.attachedCatalogs.clear();
    this.primaryCatalog = null;
    this.primaryFileKind = null;
    await this.disposeAsync();
    this.disposed = false;
    await this.connect();
  }

  private allocVfsPath(fileName: string): string {
    const clean = baseName(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
    return `/dripview_${this.nextVfsId++}_${clean}`;
  }

  private async mountPrimaryFile(
    kind: WebFileKind,
    fileName: string,
    bytes: Uint8Array
  ): Promise<void> {
    if (!this.db || !this.conn) {
      throw new Error("DuckDB-Wasm is not initialized.");
    }
    if (bytes.byteLength === 0) {
      throw new Error("File is empty (0 bytes).");
    }
    this.primaryFileKind = kind;
    const baseTable = stripDataExtension(baseName(fileName)) || "data";

    if (kind === "duckdb") {
      const vfsPath = this.allocVfsPath(fileName);
      await this.db.registerFileBuffer(vfsPath, bytes.slice());
      this.registeredVfsFiles.add(vfsPath);
      const catalog = sanitizeIdentifierBase(baseTable);
      const safeCatalog = RESERVED_ALIASES.has(catalog.toLowerCase())
        ? `${catalog}_db`
        : catalog;
      await this.conn.query(
        `ATTACH '${escapeSqlLiteral(vfsPath)}' AS ${quoteIdent(safeCatalog)} (READ_ONLY)`
      );
      this.primaryCatalog = safeCatalog;
      return;
    }

    if (kind === "arrow") {
      await this.conn.insertArrowFromIPCStream(bytes, {
        name: baseTable,
        create: true,
      });
      this.primaryEntries.set(baseTable, {
        name: baseTable,
        tableName: baseTable,
        kind,
      });
      return;
    }

    const vfsPath = this.allocVfsPath(fileName);
    await this.db.registerFileBuffer(vfsPath, bytes.slice());
    this.registeredVfsFiles.add(vfsPath);

    const readerExpr = this.buildReaderExpr(kind, vfsPath);
    await this.conn.query(
      `CREATE OR REPLACE TEMP VIEW ${quoteIdent(baseTable)} AS SELECT * FROM ${readerExpr}`
    );
    this.primaryEntries.set(baseTable, {
      name: baseTable,
      catalog: "temp",
      schema: "main",
      tableName: baseTable,
      kind,
      vfsPath,
    });
  }

  private buildReaderExpr(kind: Exclude<WebFileKind, "duckdb" | "arrow">, vfsPath: string): string {
    const escaped = escapeSqlLiteral(vfsPath);
    switch (kind) {
      case "parquet":
        return `read_parquet('${escaped}')`;
      case "csv":
        return `read_csv_auto('${escaped}')`;
      case "tsv":
        return `read_csv_auto('${escaped}', delim='\\t')`;
      case "json":
        return `read_json_auto('${escaped}')`;
    }
  }

  private async runArrowQuery(
    sql: string,
    declaredTypes?: readonly string[]
  ): Promise<{
    columns: ColumnInfo[];
    rows: unknown[][];
    timeMs: number;
  }> {
    if (!this.conn) {
      throw new Error("DuckDB-Wasm is not connected.");
    }
    const start = performance.now();
    const table = await this.conn.query(sql);
    const timeMs = Math.round(performance.now() - start);
    const fields = table.schema.fields;
    const columns: ColumnInfo[] = fields.map((f, ci) => ({
      name: f.name,
      type:
        declaredTypes?.[ci] ??
        arrowTypeToDuckDbString(
          f.type as unknown as { toString(): string } & Record<string, unknown>
        ),
    }));

    const rows: unknown[][] = new Array(table.numRows);
    const vectors = fields.map((_, ci) => table.getChildAt(ci));
    for (let r = 0; r < table.numRows; r++) {
      const row: unknown[] = new Array(fields.length);
      for (let c = 0; c < fields.length; c++) {
        const vec = vectors[c];
        const raw = vec ? vec.get(r) : null;
        row[c] = normalizeArrowCell(
          raw,
          fields[c].type as unknown as { toString(): string; typeId?: number; unit?: number; scale?: number },
          columns[c].type
        );
      }
      rows[r] = row;
    }

    return { columns, rows, timeMs };
  }

  private async fetchExactTypesForRelation(relSql: string): Promise<ColumnInfo[]> {
    try {
      const res = await this.runArrowQuery(`DESCRIBE SELECT * FROM ${relSql}`);
      return res.rows.map((r) => ({
        name: String(r[0] ?? ""),
        type: String(r[1] ?? "VARCHAR"),
      }));
    } catch {
      return [];
    }
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    if (!this.conn) {
      await this.connect();
    }
    const lazyCounts = opts?.lazyCounts ?? false;
    const tables: SchemaTable[] = [];

    if (this.primaryFileKind === "duckdb" && this.primaryCatalog) {
      const catalogEsc = escapeSqlLiteral(this.primaryCatalog);
      const colRes = await this.runArrowQuery(`
        SELECT table_schema, table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_catalog = '${catalogEsc}'
          AND table_schema NOT IN ('information_schema', 'pg_catalog')
        ORDER BY CASE WHEN table_schema = 'main' THEN 0 ELSE 1 END,
                 table_schema,
                 table_name,
                 ordinal_position
      `);

      const estMap = new Map<string, number>();
      try {
        const estRes = await this.runArrowQuery(`
          SELECT schema_name, table_name, estimated_size
          FROM duckdb_tables()
          WHERE database_name = '${catalogEsc}'
        `);
        for (const row of estRes.rows) {
          const schema = String(row[0] ?? "");
          const tbl = String(row[1] ?? "");
          const size = Number(row[2] ?? 0);
          if (Number.isFinite(size)) {
            estMap.set(`${schema}\0${tbl}`, size);
          }
        }
      } catch {
        // Ignore if metadata query unavailable
      }

      const grouped = new Map<string, SchemaTable>();
      for (const row of colRes.rows) {
        const schema = String(row[0] ?? "main");
        const tableName = String(row[1] ?? "");
        if (tableName.startsWith(DIFF_CACHE_TABLE_PREFIX)) continue;
        const colName = String(row[2] ?? "");
        const colType = String(row[3] ?? "VARCHAR");
        const displayName =
          schema === "main" ? tableName : `${schema}.${tableName}`;
        let entry = grouped.get(displayName);
        if (!entry) {
          entry = {
            name: displayName,
            catalog: this.primaryCatalog,
            schema,
            tableName,
            rowCount: -1,
            columns: [],
          };
          grouped.set(displayName, entry);
        }
        entry.columns.push({ name: colName, type: colType });
      }

      for (const entry of grouped.values()) {
        const cached = this.rowCountCache.get(entry.name);
        if (cached) {
          entry.rowCount = cached.count;
          if (cached.estimated) entry.rowCountEstimated = true;
        } else if (lazyCounts) {
          const est = estMap.get(`${entry.schema}\0${entry.tableName}`);
          if (est !== undefined && est >= 0) {
            entry.rowCount = est;
            entry.rowCountEstimated = true;
          } else {
            entry.rowCount = -1;
          }
        } else {
          entry.rowCount = await this.countTableRowsInternal(entry);
        }
        tables.push(entry);
      }
    } else {
      for (const meta of this.primaryEntries.values()) {
        const relSql = this.quotePrimaryEntry(meta);
        const cols = await this.fetchExactTypesForRelation(relSql);
        let rowCount = -1;
        let rowCountEstimated = false;
        const cached = this.rowCountCache.get(meta.name);
        if (cached) {
          rowCount = cached.count;
          rowCountEstimated = cached.estimated;
        } else if (meta.kind === "parquet" && meta.vfsPath) {
          try {
            const cntRes = await this.runArrowQuery(
              `SELECT COALESCE(SUM(num_rows), 0)::BIGINT FROM parquet_file_metadata('${escapeSqlLiteral(meta.vfsPath)}')`
            );
            const n = Number(cntRes.rows[0]?.[0] ?? 0);
            if (Number.isFinite(n) && n >= 0) {
              rowCount = n;
              this.rowCountCache.set(meta.name, { count: n, estimated: false });
            }
          } catch {
            // Fall through to lazy/exact
          }
        } else if (!lazyCounts) {
          rowCount = await this.countTableRowsInternal({
            name: meta.name,
            catalog: meta.catalog,
            schema: meta.schema,
            tableName: meta.tableName,
            rowCount: -1,
            columns: cols,
          });
        }

        tables.push({
          name: meta.name,
          catalog: meta.catalog,
          schema: meta.schema,
          tableName: meta.tableName,
          rowCount,
          ...(rowCountEstimated ? { rowCountEstimated: true } : {}),
          columns: cols.map((c) => ({ name: c.name, type: c.type }) satisfies SchemaColumn),
        });
      }
    }

    // Include any attached DuckDB catalogs from attachFileBuffer
    for (const catalog of this.attachedCatalogs) {
      const catalogEsc = escapeSqlLiteral(catalog);
      const colRes = await this.runArrowQuery(`
        SELECT table_schema, table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_catalog = '${catalogEsc}'
          AND table_schema NOT IN ('information_schema', 'pg_catalog')
        ORDER BY CASE WHEN table_schema = 'main' THEN 0 ELSE 1 END,
                 table_schema,
                 table_name,
                 ordinal_position
      `);
      const grouped = new Map<string, SchemaTable>();
      for (const row of colRes.rows) {
        const schema = String(row[0] ?? "main");
        const tableName = String(row[1] ?? "");
        if (tableName.startsWith(DIFF_CACHE_TABLE_PREFIX)) continue;
        const colName = String(row[2] ?? "");
        const colType = String(row[3] ?? "VARCHAR");
        const displayName =
          schema === "main"
            ? `${catalog}.${tableName}`
            : `${catalog}.${schema}.${tableName}`;
        let entry = grouped.get(displayName);
        if (!entry) {
          entry = {
            name: displayName,
            catalog,
            schema,
            tableName,
            rowCount: -1,
            columns: [],
          };
          grouped.set(displayName, entry);
        }
        entry.columns.push({ name: colName, type: colType });
      }
      for (const entry of grouped.values()) {
        const cached = this.rowCountCache.get(entry.name);
        if (cached) {
          entry.rowCount = cached.count;
          if (cached.estimated) entry.rowCountEstimated = true;
        } else if (!lazyCounts) {
          entry.rowCount = await this.countTableRowsInternal(entry);
        }
        tables.push(entry);
      }
    }

    // Include any attached temp views/tables from attachFileBuffer
    for (const alias of this.attachedAliases) {
      if (tables.some((t) => t.name === alias)) continue;
      const relSql = `${quoteIdent("temp")}.${quoteIdent("main")}.${quoteIdent(alias)}`;
      const cols = await this.fetchExactTypesForRelation(relSql);
      const cached = this.rowCountCache.get(alias);
      let rowCount = cached?.count ?? -1;
      if (!cached && !lazyCounts) {
        rowCount = await this.countTableRowsInternal({
          name: alias,
          catalog: "temp",
          schema: "main",
          tableName: alias,
          rowCount: -1,
          columns: cols,
        });
      }
      tables.push({
        name: alias,
        catalog: "temp",
        schema: "main",
        tableName: alias,
        rowCount,
        ...(cached?.estimated ? { rowCountEstimated: true } : {}),
        columns: cols,
      });
    }

    this.cachedSchema = { tables };
    return this.cachedSchema;
  }

  private quotePrimaryEntry(meta: PrimaryTableEntry): string {
    if (meta.catalog === "temp") {
      return `${quoteIdent("temp")}.${quoteIdent("main")}.${quoteIdent(meta.tableName ?? meta.name)}`;
    }
    if (meta.catalog && meta.tableName) {
      if (meta.schema && meta.schema !== "main") {
        return `${quoteIdent(meta.catalog)}.${quoteIdent(meta.schema)}.${quoteIdent(meta.tableName)}`;
      }
      return `${quoteIdent(meta.catalog)}.${quoteIdent(meta.tableName)}`;
    }
    return quoteIdent(meta.tableName ?? meta.name);
  }

  private async countTableRowsInternal(entry: SchemaTable): Promise<number> {
    try {
      const ref = quoteTableRef(entry.name, [entry]);
      const res = await this.runArrowQuery(`SELECT COUNT(*)::BIGINT FROM ${ref}`);
      const n = Number(res.rows[0]?.[0] ?? 0);
      if (Number.isFinite(n) && n >= 0) {
        this.rowCountCache.set(entry.name, { count: n, estimated: false });
        return n;
      }
    } catch {
      // Ignore count failures
    }
    return -1;
  }

  async countTableRows(table: string): Promise<number> {
    if (!this.cachedSchema) {
      await this.getSchema({ lazyCounts: true });
    }
    const entry = this.cachedSchema?.tables.find((t) => t.name === table);
    const ref = quoteTableRef(table, this.cachedSchema?.tables);
    const res = await this.runArrowQuery(`SELECT COUNT(*)::BIGINT FROM ${ref}`);
    const n = Number(res.rows[0]?.[0] ?? 0);
    if (Number.isFinite(n) && n >= 0) {
      this.rowCountCache.set(table, { count: n, estimated: false });
      if (entry) {
        entry.rowCount = n;
        entry.rowCountEstimated = undefined;
      }
      return n;
    }
    return -1;
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize = PAGE_SIZE,
    isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
  ): Promise<IQueryResult> {
    if (!this.conn) {
      await this.connect();
    }
    if (!this.cachedSchema) {
      await this.getSchema({ lazyCounts: true });
    }

    const ref = quoteTableRef(table, this.cachedSchema?.tables);
    const whereClauses: string[] = [];
    const builtWhere = buildWhereClauseSql(filters, { dialect: "duckdb" });
    if (builtWhere) {
      whereClauses.push(builtWhere.replace(/^WHERE\s+/i, ""));
    }
    if (where?.column && where.value !== undefined) {
      const qCol = quoteIdent(where.column);
      const valEsc = escapeSqlLiteral(where.value);
      whereClauses.push(
        where.matchCase
          ? `CAST(${qCol} AS VARCHAR) = '${valEsc}'`
          : `LOWER(CAST(${qCol} AS VARCHAR)) = LOWER('${valEsc}')`
      );
    }
    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    const dir: SortDir = sortDirection === "DESC" ? "DESC" : "ASC";
    const orderSql = sortCol ? ` ORDER BY ${quoteIdent(sortCol)} ${dir}` : "";
    const offset = Math.max(0, page) * pageSize;

    const start = performance.now();
    const schemaEntry = this.cachedSchema?.tables.find((t) => t.name === table);
    const declaredTypes = schemaEntry?.columns.map((c) => c.type);
    const dataRes = await this.runArrowQuery(
      `SELECT * FROM ${ref}${whereSql}${orderSql} LIMIT ${pageSize} OFFSET ${offset}`,
      declaredTypes
    );
    if (isStale?.()) {
      return {
        columns: dataRes.columns,
        rows: [],
        totalRows: 0,
        timeMs: Math.round(performance.now() - start),
      };
    }

    // Prefer DuckDB DESCRIBE types for accurate display (e.g. GEOMETRY, DECIMAL, DATE).
    const descCols = await this.fetchExactTypesForRelation(ref);
    const columns =
      descCols.length === dataRes.columns.length
        ? descCols
        : dataRes.columns;

    let totalRows = -1;
    let totalRowsEstimated = false;
    if (whereClauses.length === 0) {
      const cached = this.rowCountCache.get(table);
      if (cached) {
        totalRows = cached.count;
        totalRowsEstimated = cached.estimated;
      } else {
        const schemaEntry = this.cachedSchema?.tables.find((t) => t.name === table);
        if (schemaEntry && schemaEntry.rowCount >= 0) {
          totalRows = schemaEntry.rowCount;
          totalRowsEstimated = Boolean(schemaEntry.rowCountEstimated);
        }
      }
    } else {
      const cntRes = await this.runArrowQuery(
        `SELECT COUNT(*)::BIGINT FROM ${ref}${whereSql}`
      );
      totalRows = Number(cntRes.rows[0]?.[0] ?? 0);
    }

    // If WKB geometry column wasn't decoded because Arrow field didn't carry GEOMETRY metadata, re-run with exact types.
    const rows = dataRes.rows;

    return {
      columns,
      rows,
      totalRows,
      ...(totalRowsEstimated ? { totalRowsEstimated: true } : {}),
      hasMore: totalRows < 0 ? dataRes.rows.length === pageSize : undefined,
      timeMs: Math.round(performance.now() - start),
    };
  }

  async describeTable(table: string): Promise<IQueryResult> {
    if (!this.conn) await this.connect();
    const ref = quoteTableRef(table, this.cachedSchema?.tables);
    const res = await this.runArrowQuery(`DESCRIBE ${ref}`);
    return {
      columns: res.columns,
      rows: res.rows,
      totalRows: res.rows.length,
      timeMs: res.timeMs,
    };
  }

  async runQuery(sql: string, maxRows = MAX_QUERY_ROWS): Promise<IQueryResult> {
    if (!this.conn) await this.connect();
    const start = performance.now();
    const trimmed = sql.trim().replace(/;+\s*$/, "");
    const isSelectLike = /^(?:SELECT|WITH|FROM|VALUES|TABLE|DESCRIBE|SHOW|SUMMARIZE|PRAGMA)\b/i.test(
      trimmed.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    );
    const effectiveLimit = Math.max(1, maxRows);

    if (isSelectLike) {
      const wrapped = `SELECT * FROM (\n${trimmed}\n) AS _dv_q LIMIT ${effectiveLimit + 1}`;
      try {
        const res = await this.runArrowQuery(wrapped);
        const truncated = res.rows.length > effectiveLimit;
        const rows = truncated ? res.rows.slice(0, effectiveLimit) : res.rows;
        return {
          columns: res.columns,
          rows,
          totalRows: rows.length,
          timeMs: Math.round(performance.now() - start),
          ...(truncated ? { truncated: true } : {}),
        };
      } catch {
        // Fall through to direct execution (e.g., DESCRIBE / EXPLAIN / statements DuckDB won't wrap).
      }
    }

    const res = await this.runArrowQuery(trimmed);
    const truncated = res.rows.length > effectiveLimit;
    const rows = truncated ? res.rows.slice(0, effectiveLimit) : res.rows;
    return {
      columns: res.columns,
      rows,
      totalRows: rows.length,
      timeMs: Math.round(performance.now() - start),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  interrupt(): void {
    void this.conn?.cancelSent().catch(() => {});
  }

  async attachFileBuffer(
    fileName: string,
    rawAlias: string,
    bytes: Uint8Array
  ): Promise<string> {
    if (!this.db || !this.conn) {
      await this.connect();
    }
    if (!this.db || !this.conn) {
      throw new Error("DuckDB-Wasm is not initialized.");
    }
    const classified = classifyWebFileFormat(fileName, bytes);
    if (!classified.supported) {
      throw new Error(classified.reason);
    }

    const existing = new Set<string>([
      ...RESERVED_ALIASES,
      ...this.primaryEntries.keys(),
      ...this.attachedAliases,
      ...this.attachedCatalogs,
    ]);
    if (this.primaryCatalog) {
      existing.add(this.primaryCatalog.toLowerCase());
    }
    const base = sanitizeIdentifierBase(rawAlias || stripDataExtension(baseName(fileName)));
    let alias = base;
    let suffix = 2;
    while (existing.has(alias.toLowerCase())) {
      alias = `${base}_${suffix++}`;
    }

    if (classified.kind === "duckdb") {
      const vfsPath = this.allocVfsPath(fileName);
      await this.db.registerFileBuffer(vfsPath, bytes.slice());
      this.registeredVfsFiles.add(vfsPath);
      await this.conn.query(
        `ATTACH '${escapeSqlLiteral(vfsPath)}' AS ${quoteIdent(alias)} (READ_ONLY)`
      );
      this.attachedCatalogs.add(alias);
      this.cachedSchema = null;
      return alias;
    }

    if (classified.kind === "arrow") {
      await this.conn.insertArrowFromIPCStream(bytes, {
        name: alias,
        create: true,
      });
      this.attachedAliases.add(alias);
      this.cachedSchema = null;
      return alias;
    }

    const vfsPath = this.allocVfsPath(fileName);
    await this.db.registerFileBuffer(vfsPath, bytes.slice());
    this.registeredVfsFiles.add(vfsPath);
    const readerExpr = this.buildReaderExpr(classified.kind, vfsPath);
    await this.conn.query(
      `CREATE OR REPLACE TEMP VIEW ${quoteIdent(alias)} AS SELECT * FROM ${readerExpr}`
    );
    this.attachedAliases.add(alias);
    this.cachedSchema = null;
    return alias;
  }

  async exportQueryToBytes(
    sql: string,
    format: "csv" | "parquet" | "json"
  ): Promise<Uint8Array> {
    if (!this.db || !this.conn) {
      throw new Error("DuckDB-Wasm is not connected.");
    }
    const cleanSql = sql.trim().replace(/;+\s*$/, "");
    if (!cleanSql) {
      throw new Error("No exportable query is currently active.");
    }
    const vfsOut = `/dripview_export_${Date.now()}.${format}`;
    try {
      await this.conn.query(
        `COPY (\n${cleanSql}\n) TO '${escapeSqlLiteral(vfsOut)}' (FORMAT '${format}')`
      );
      const bytes = await this.db.copyFileToBuffer(vfsOut);
      return bytes;
    } finally {
      await this.db.dropFile(vfsOut).catch(() => {});
    }
  }

  async attachFile(_filePath: string, _alias: string): Promise<string> {
    throw new Error("Use attachFileBuffer in browser environments.");
  }

  async attachDatabase(_filePath: string, _alias: string): Promise<string> {
    throw new Error("Use attachFileBuffer in browser environments.");
  }

  async attachRemoteDatabase(
    _params: RemoteConnectionParams,
    _alias: string
  ): Promise<string> {
    throw new Error("Remote database connections require DripView Desktop.");
  }

  private async disposeAsync(): Promise<void> {
    const conn = this.conn;
    const db = this.db;
    this.conn = null;
    this.db = null;
    if (conn) {
      await conn.close().catch(() => {});
    }
    if (db) {
      for (const vfs of this.registeredVfsFiles) {
        await db.dropFile(vfs).catch(() => {});
      }
      this.registeredVfsFiles.clear();
      await db.terminate().catch(() => {});
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.disposeAsync();
  }
}
