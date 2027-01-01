import type * as duckdb from "@duckdb/duckdb-wasm/browser-blocking";

// DuckDBDataProtocol.HTTP === 4 (avoid runtime import of duckdb-wasm in provider module).
const DUCKDB_HTTP_PROTOCOL = 4 as duckdb.DuckDBDataProtocol;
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
import { extractDuckDbDiagramMetadata } from "../diagramMetadata";
import {
  MAX_BUFFERED_RESULT_IMAGE_BYTES,
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildWhereClauseSql,
  extractImageFromRawCell,
  type ColumnFilter,
  type ColumnInfo,
  type DiagramSchemaData,
  type SchemaColumn,
  type SchemaInfo,
  type SchemaTable,
  type SortDir,
  type StoredCellImage,
} from "../shared/types";
import { formatWkbAsWkt } from "../wkb";
import { allocateWebInternalId } from "./wasmRuntime";

export const WEB_MAX_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB soft ceiling for 32-bit WASM linear memory

export const WEB_SUPPORTED_EXTENSIONS = [
  "parquet",
  "geoparquet",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "duckdb",
  "ddb",
  "arrow",
  "arrows",
  "ipc",
  "feather",
] as const;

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
        reason: "Vortex (.vortex) files require DripView Desktop.",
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
  return raw.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "data";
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

function arrowTypeToDuckDbString(
  type: { toString(): string } & Record<string, unknown>
): string {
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
  if (
    upper === "BINARY" ||
    upper === "LARGEBINARY" ||
    upper.startsWith("FIXEDSIZEBINARY")
  )
    return "BLOB";
  if (upper.startsWith("DATE32") || upper === "DATE<DAY>") return "DATE";
  if (upper.startsWith("DATE64") || upper.startsWith("TIMESTAMP"))
    return "TIMESTAMP";
  if (upper.startsWith("DECIMAL")) return raw.toUpperCase();
  if (upper === "NULL") return "SQLNULL";
  return raw;
}

function normalizeArrowCell(
  val: unknown,
  fieldType: {
    toString(): string;
    typeId?: number;
    unit?: number;
    scale?: number;
  },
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

export interface DuckDBWasmInitOptions {
  fileName: string;
  filePath: string;
  bytes?: Uint8Array;
  remoteUrl?: string;
  scratchpad?: boolean;
  getSharedDb: () => Promise<duckdb.DuckDBBindings>;
}

interface PrimaryTableEntry {
  name: string;
  catalog?: string;
  schema?: string;
  tableName?: string;
  kind: WebFileKind;
  vfsPath?: string;
}

interface AttachedCatalogEntry {
  internalCatalog: string;
  displayAlias: string;
}

export class DuckDBWasmProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly engineKind = "duckdb" as const;
  public readonly canAttachFiles = true;

  private db: duckdb.DuckDBBindings | null = null;
  private conn: duckdb.DuckDBConnection | null = null;
  private cachedSchema: SchemaInfo | null = null;
  private readonly primaryEntries = new Map<string, PrimaryTableEntry>();
  private readonly rowCountCache = new Map<
    string,
    { count: number; estimated: boolean }
  >();
  private readonly attachedAliases = new Set<string>();
  private readonly remoteAttachedAliases = new Set<string>();
  private readonly attachedCatalogs: AttachedCatalogEntry[] = [];
  private readonly ownedCatalogs = new Set<string>();
  private readonly ownedBackingTables = new Set<string>();
  private readonly preExistingMemoryTables = new Set<string>();
  private readonly registeredVfsFiles = new Set<string>();
  private currentBytes?: Uint8Array;
  private readonly remoteUrl?: string;
  private readonly scratchpad: boolean;
  private readonly fileName: string;
  private readonly getSharedDb: () => Promise<duckdb.DuckDBBindings>;
  private primaryCatalog: string | null = null;
  private primaryFileKind: WebFileKind | null = null;
  private disposed = false;

  constructor(opts: DuckDBWasmInitOptions) {
    this.fileName = opts.fileName;
    this.currentBytes = opts.bytes;
    this.remoteUrl = opts.remoteUrl;
    this.scratchpad = Boolean(opts.scratchpad);
    this.getSharedDb = opts.getSharedDb;
    if (this.scratchpad) {
      this.sourceLabel = opts.fileName || "SQL Scratchpad";
      this.sourceTooltip = `${this.sourceLabel} (in-memory DuckDB-Wasm)`;
    } else {
      this.sourceLabel = baseName(opts.fileName || opts.filePath);
      this.sourceTooltip = opts.remoteUrl
        ? `${opts.filePath} (DuckDB-Wasm HTTP)`
        : `${opts.filePath} (DuckDB-Wasm)`;
    }
  }

  public updateBytes(_fileName: string, bytes: Uint8Array): void {
    this.currentBytes = bytes;
  }

  async connect(): Promise<void> {
    if (this.conn) return;

    if (this.scratchpad) {
      const db = await this.getSharedDb();
      if (this.disposed) return;
      this.db = db;
      this.conn = db.connect();
      this.preExistingMemoryTables.clear();
      try {
        const res = this.runArrowQuerySync(
          `SELECT table_name FROM information_schema.tables WHERE table_catalog = 'memory' AND table_schema = 'main'`
        );
        for (const row of res.rows) {
          const name = String(row[0] ?? "");
          if (name) this.preExistingMemoryTables.add(name);
        }
      } catch {
        // Ignore snapshot failures on empty memory catalog.
      }
      return;
    }

    const classified = classifyWebFileFormat(this.fileName, this.currentBytes);
    if (!classified.supported) {
      throw new Error(classified.reason);
    }

    const db = await this.getSharedDb();
    if (this.disposed) return;

    const conn = db.connect();
    this.db = db;
    this.conn = conn;
    try {
      if (this.remoteUrl) {
        await this.mountRemoteUrl(classified.kind, this.fileName, this.remoteUrl);
      } else if (this.currentBytes) {
        this.mountPrimaryFile(classified.kind, this.fileName, this.currentBytes);
      } else {
        throw new Error("No file bytes or remote URL provided.");
      }
    } catch (err) {
      this.cleanupTabResources();
      throw err;
    }
  }

  private async fetchRemoteBytesWithGuard(
    remoteUrl: string,
    corsHint: string
  ): Promise<Uint8Array> {
    try {
      const resp = await fetch(remoteUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      const buf = await resp.arrayBuffer();
      if (buf.byteLength > WEB_MAX_FILE_BYTES) {
        const mb = Math.round(buf.byteLength / (1024 * 1024));
        const limitMb = Math.round(WEB_MAX_FILE_BYTES / (1024 * 1024));
        throw new Error(
          `Remote file is ${mb} MiB, exceeding the ${limitMb} MiB in-browser memory limit. Open it in DripView Desktop for streaming access.`
        );
      }
      return new Uint8Array(buf);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail.includes("in-browser memory limit")) throw err;
      throw new Error(`${corsHint} (${detail})`);
    }
  }

  private async mountRemoteUrl(
    kind: WebFileKind,
    fileName: string,
    remoteUrl: string
  ): Promise<void> {
    if (!this.db || !this.conn) {
      throw new Error("DuckDB-Wasm is not initialized.");
    }
    const corsHint =
      "Could not fetch remote URL from the browser (the remote server may not send CORS headers or allow Range requests). Try a CORS-enabled URL (e.g. Hugging Face or GitHub Raw), or open the same URI in DripView Desktop for unrestricted access.";

    if (kind === "duckdb" || kind === "arrow") {
      const bytes = await this.fetchRemoteBytesWithGuard(remoteUrl, corsHint);
      this.mountPrimaryFile(kind, fileName, bytes);
      return;
    }

    this.primaryFileKind = kind;
    const baseTable = stripDataExtension(baseName(fileName)) || "data";
    const vfsPath = this.allocVfsPath(fileName);
    try {
      this.db.registerFileURL(
        vfsPath,
        remoteUrl,
        DUCKDB_HTTP_PROTOCOL,
        false
      );
      this.registeredVfsFiles.add(vfsPath);
      const readerExpr = this.buildReaderExpr(kind, vfsPath);
      this.conn.query(
        `CREATE OR REPLACE TEMP VIEW ${quoteIdent(baseTable)} AS SELECT * FROM ${readerExpr}`
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${corsHint} (${detail})`);
    }
    this.primaryEntries.set(baseTable, {
      name: baseTable,
      catalog: "temp",
      schema: "main",
      tableName: baseTable,
      kind,
      vfsPath,
    });
  }

  async reconnect(): Promise<void> {
    this.cachedSchema = null;
    this.primaryEntries.clear();
    this.rowCountCache.clear();
    this.attachedAliases.clear();
    this.remoteAttachedAliases.clear();
    this.attachedCatalogs.length = 0;
    this.primaryCatalog = null;
    this.primaryFileKind = null;
    this.cleanupTabResources();
    this.disposed = false;
    await this.connect();
  }

  private allocVfsPath(fileName: string): string {
    const clean = baseName(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
    return `/${allocateWebInternalId("vfs")}_${clean}`;
  }

  private mountPrimaryFile(
    kind: WebFileKind,
    fileName: string,
    bytes: Uint8Array
  ): void {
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
      this.db.registerFileBuffer(vfsPath, bytes.slice());
      this.registeredVfsFiles.add(vfsPath);
      const internalCatalog = allocateWebInternalId("db");
      this.conn.query(
        `ATTACH '${escapeSqlLiteral(vfsPath)}' AS ${quoteIdent(internalCatalog)} (READ_ONLY)`
      );
      this.conn.query(`USE ${quoteIdent(internalCatalog)}`);
      this.ownedCatalogs.add(internalCatalog);
      this.primaryCatalog = internalCatalog;
      return;
    }

    if (kind === "arrow") {
      const backingTable = allocateWebInternalId("arrow");
      this.conn.insertArrowFromIPCStream(bytes, {
        name: backingTable,
        create: true,
      });
      this.ownedBackingTables.add(backingTable);
      this.conn.query(
        `CREATE OR REPLACE TEMP VIEW ${quoteIdent(baseTable)} AS SELECT * FROM ${quoteIdent("memory")}.${quoteIdent("main")}.${quoteIdent(backingTable)}`
      );
      this.primaryEntries.set(baseTable, {
        name: baseTable,
        catalog: "temp",
        schema: "main",
        tableName: baseTable,
        kind,
      });
      return;
    }

    const vfsPath = this.allocVfsPath(fileName);
    this.db.registerFileBuffer(vfsPath, bytes.slice());
    this.registeredVfsFiles.add(vfsPath);

    const readerExpr = this.buildReaderExpr(kind, vfsPath);
    this.conn.query(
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

  private buildReaderExpr(
    kind: Exclude<WebFileKind, "duckdb" | "arrow">,
    vfsPath: string
  ): string {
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

  private runArrowQuerySync(
    sql: string,
    declaredTypes?: readonly string[]
  ): {
    columns: ColumnInfo[];
    rows: unknown[][];
    timeMs: number;
    cellImages?: Map<string, StoredCellImage>;
  } {
    if (!this.conn) {
      throw new Error("DuckDB-Wasm is not connected.");
    }
    const start = performance.now();
    const table = this.conn.query(sql);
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
    const cellImages = new Map<string, StoredCellImage>();
    let bufferedBytes = 0;

    for (let r = 0; r < table.numRows; r++) {
      const row: unknown[] = new Array(fields.length);
      for (let c = 0; c < fields.length; c++) {
        const vec = vectors[c];
        const raw = vec ? vec.get(r) : null;
        const upperType = columns[c].type.toUpperCase();
        const arrowStr = fields[c].type.toString().toUpperCase();
        if (
          raw !== null &&
          raw !== undefined &&
          !upperType.includes("GEOMETRY") &&
          !arrowStr.includes("GEOMETRY")
        ) {
          const detected = extractImageFromRawCell(raw);
          if (detected) {
            const canBuffer =
              detected.byteLength <= MAX_IMAGE_PREVIEW_BYTES &&
              bufferedBytes + detected.byteLength <= MAX_BUFFERED_RESULT_IMAGE_BYTES;
            if (canBuffer) {
              bufferedBytes += detected.byteLength;
              cellImages.set(`${r}:${c}`, {
                sourceKind: detected.sourceKind,
                mime: detected.mime,
                formatLabel: detected.formatLabel,
                byteLength: detected.byteLength,
                ...(detected.width !== undefined ? { width: detected.width } : {}),
                ...(detected.height !== undefined ? { height: detected.height } : {}),
                ...(detected.path !== undefined ? { path: detected.path } : {}),
                bytes: detected.bytes,
              });
            } else {
              cellImages.set(`${r}:${c}`, {
                sourceKind: detected.sourceKind,
                mime: detected.mime,
                formatLabel: detected.formatLabel,
                byteLength: detected.byteLength,
                ...(detected.width !== undefined ? { width: detected.width } : {}),
                ...(detected.height !== undefined ? { height: detected.height } : {}),
                ...(detected.path !== undefined ? { path: detected.path } : {}),
                bytes: null,
              });
            }
          }
        }
        row[c] = normalizeArrowCell(
          raw,
          fields[c].type as unknown as {
            toString(): string;
            typeId?: number;
            unit?: number;
            scale?: number;
          },
          columns[c].type
        );
      }
      rows[r] = row;
    }

    return {
      columns,
      rows,
      timeMs,
      ...(cellImages.size > 0 ? { cellImages } : {}),
    };
  }

  private fetchExactTypesForRelation(relSql: string): ColumnInfo[] {
    try {
      const res = this.runArrowQuerySync(`DESCRIBE SELECT * FROM ${relSql}`);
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
      const colRes = this.runArrowQuerySync(`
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
        const estRes = this.runArrowQuerySync(`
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
          entry.rowCount = this.countTableRowsInternal(entry);
        }
        tables.push(entry);
      }
    } else {
      for (const meta of this.primaryEntries.values()) {
        const relSql = this.quotePrimaryEntry(meta);
        const cols = this.fetchExactTypesForRelation(relSql);
        let rowCount = -1;
        let rowCountEstimated = false;
        const cached = this.rowCountCache.get(meta.name);
        if (cached) {
          rowCount = cached.count;
          rowCountEstimated = cached.estimated;
        } else if (meta.kind === "parquet" && meta.vfsPath) {
          try {
            const cntRes = this.runArrowQuerySync(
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
          rowCount = this.countTableRowsInternal({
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
          columns: cols.map(
            (c) => ({ name: c.name, type: c.type }) satisfies SchemaColumn
          ),
        });
      }
    }

    // Include any attached DuckDB catalogs from attachFileBuffer
    for (const attached of this.attachedCatalogs) {
      const catalogEsc = escapeSqlLiteral(attached.internalCatalog);
      const colRes = this.runArrowQuerySync(`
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
            ? `${attached.displayAlias}.${tableName}`
            : `${attached.displayAlias}.${schema}.${tableName}`;
        let entry = grouped.get(displayName);
        if (!entry) {
          entry = {
            name: displayName,
            catalog: attached.internalCatalog,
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
          entry.rowCount = this.countTableRowsInternal(entry);
        }
        tables.push(entry);
      }
    }

    // Include any attached temp views from attachFileBuffer / attachRemoteUrl
    for (const alias of this.attachedAliases) {
      if (tables.some((t) => t.name === alias)) continue;
      const relSql = `${quoteIdent("temp")}.${quoteIdent("main")}.${quoteIdent(alias)}`;
      const cols = this.fetchExactTypesForRelation(relSql);
      const cached = this.rowCountCache.get(alias);
      let rowCount = cached?.count ?? -1;
      if (!cached && !lazyCounts && !this.remoteAttachedAliases.has(alias)) {
        rowCount = this.countTableRowsInternal({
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

    // Include user-created tables/views in scratchpad sessions
    if (this.scratchpad) {
      try {
        const userRes = this.runArrowQuerySync(`
          SELECT table_catalog, table_name, column_name, data_type
          FROM information_schema.columns
          WHERE ((table_catalog = 'temp' AND table_schema = 'main')
              OR (table_catalog = 'memory' AND table_schema = 'main'))
          ORDER BY table_catalog, table_name, ordinal_position
        `);
        const userMap = new Map<string, SchemaTable>();
        for (const row of userRes.rows) {
          const catalog = String(row[0] ?? "memory");
          const tableName = String(row[1] ?? "");
          if (
            !tableName ||
            tableName.startsWith(DIFF_CACHE_TABLE_PREFIX) ||
            tableName.startsWith("__") ||
            tables.some((t) => t.name === tableName)
          ) {
            continue;
          }
          const colName = String(row[2] ?? "");
          const colType = String(row[3] ?? "VARCHAR");
          let entry = userMap.get(tableName);
          if (!entry) {
            entry = {
              name: tableName,
              catalog,
              schema: "main",
              tableName,
              rowCount: this.rowCountCache.get(tableName)?.count ?? -1,
              columns: [],
            };
            userMap.set(tableName, entry);
          }
          entry.columns.push({ name: colName, type: colType });
        }
        for (const entry of userMap.values()) {
          if (!lazyCounts && entry.rowCount < 0) {
            entry.rowCount = this.countTableRowsInternal(entry);
          }
          tables.push(entry);
        }
      } catch {
        // Ignore if metadata query is unavailable
      }
    }

    this.cachedSchema = { tables };
    return this.cachedSchema;
  }

  async getDiagramMetadata(schema: SchemaInfo): Promise<DiagramSchemaData> {
    return extractDuckDbDiagramMetadata(schema, (sql) =>
      this.runQuery(sql, 50_000)
    );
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

  private countTableRowsInternal(entry: SchemaTable): number {
    try {
      const ref = quoteTableRef(entry.name, [entry]);
      const res = this.runArrowQuerySync(`SELECT COUNT(*)::BIGINT FROM ${ref}`);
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
    const res = this.runArrowQuerySync(`SELECT COUNT(*)::BIGINT FROM ${ref}`);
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
    const whereSql =
      whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    const dir: SortDir = sortDirection === "DESC" ? "DESC" : "ASC";
    const orderSql = sortCol ? ` ORDER BY ${quoteIdent(sortCol)} ${dir}` : "";
    const offset = Math.max(0, page) * pageSize;

    const start = performance.now();
    const schemaEntry = this.cachedSchema?.tables.find((t) => t.name === table);
    const declaredTypes = schemaEntry?.columns.map((c) => c.type);
    const dataRes = this.runArrowQuerySync(
      `SELECT * FROM ${ref}${whereSql}${orderSql} LIMIT ${pageSize + 1} OFFSET ${offset}`,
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

    const hasMore = dataRes.rows.length > pageSize;
    const rows = hasMore ? dataRes.rows.slice(0, pageSize) : dataRes.rows;
    let cellImages = dataRes.cellImages;
    if (hasMore && cellImages) {
      const filtered = new Map<string, StoredCellImage>();
      for (const [k, v] of cellImages) {
        const r = Number(k.slice(0, k.indexOf(":")));
        if (r < pageSize) filtered.set(k, v);
      }
      cellImages = filtered.size > 0 ? filtered : undefined;
    }

    const cachedCols =
      schemaEntry && schemaEntry.columns.length === dataRes.columns.length
        ? schemaEntry.columns
        : undefined;
    const columns =
      cachedCols ??
      (() => {
        const descCols = this.fetchExactTypesForRelation(ref);
        return descCols.length === dataRes.columns.length
          ? descCols
          : dataRes.columns;
      })();

    let totalRows: number;
    let totalRowsEstimated: boolean;
    const cached = whereClauses.length === 0 ? this.rowCountCache.get(table) : undefined;

    if (!hasMore) {
      totalRows = offset + rows.length;
      totalRowsEstimated = false;
      if (whereClauses.length === 0) {
        this.rowCountCache.set(table, { count: totalRows, estimated: false });
      }
    } else if (whereClauses.length > 0) {
      const cntRes = this.runArrowQuerySync(
        `SELECT COUNT(*)::BIGINT FROM ${ref}${whereSql}`
      );
      totalRows = Number(cntRes.rows[0]?.[0] ?? 0);
      totalRowsEstimated = false;
    } else if (cached) {
      totalRows = cached.count;
      totalRowsEstimated = cached.estimated;
    } else if (schemaEntry && schemaEntry.rowCount >= 0) {
      totalRows = schemaEntry.rowCount;
      totalRowsEstimated = Boolean(schemaEntry.rowCountEstimated);
    } else {
      totalRows = -1;
      totalRowsEstimated = true;
    }

    return {
      columns,
      rows,
      totalRows,
      ...(totalRowsEstimated ? { totalRowsEstimated: true } : {}),
      hasMore,
      timeMs: Math.round(performance.now() - start),
      ...(cellImages ? { cellImages } : {}),
    };
  }

  async describeTable(table: string): Promise<IQueryResult> {
    if (!this.conn) await this.connect();
    const ref = quoteTableRef(table, this.cachedSchema?.tables);
    const res = this.runArrowQuerySync(`DESCRIBE ${ref}`);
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
    const isWrappableSelect =
      /^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i.test(
        trimmed.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
      );
    const effectiveLimit = Math.max(1, maxRows);

    if (isWrappableSelect) {
      const wrapped = `SELECT * FROM (\n${trimmed}\n) AS _dv_q LIMIT ${effectiveLimit + 1}`;
      try {
        const res = this.runArrowQuerySync(wrapped);
        const truncated = res.rows.length > effectiveLimit;
        const rows = truncated ? res.rows.slice(0, effectiveLimit) : res.rows;
        let cellImages = res.cellImages;
        if (truncated && cellImages) {
          const filtered = new Map<string, StoredCellImage>();
          for (const [k, v] of cellImages) {
            const r = Number(k.slice(0, k.indexOf(":")));
            if (r < effectiveLimit) filtered.set(k, v);
          }
          cellImages = filtered.size > 0 ? filtered : undefined;
        }
        return {
          columns: res.columns,
          rows,
          totalRows: rows.length,
          timeMs: Math.round(performance.now() - start),
          ...(truncated ? { truncated: true } : {}),
          ...(cellImages ? { cellImages } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/\bParser Error\b/i.test(msg)) {
          throw err;
        }
        // Fall through to direct execution only for syntax DuckDB cannot wrap as a subquery.
      }
    }

    const res = this.runArrowQuerySync(trimmed);
    const truncated = res.rows.length > effectiveLimit;
    const rows = truncated ? res.rows.slice(0, effectiveLimit) : res.rows;
    let cellImages = res.cellImages;
    if (truncated && cellImages) {
      const filtered = new Map<string, StoredCellImage>();
      for (const [k, v] of cellImages) {
        const r = Number(k.slice(0, k.indexOf(":")));
        if (r < effectiveLimit) filtered.set(k, v);
      }
      cellImages = filtered.size > 0 ? filtered : undefined;
    }
    return {
      columns: res.columns,
      rows,
      totalRows: rows.length,
      timeMs: Math.round(performance.now() - start),
      ...(truncated ? { truncated: true } : {}),
      ...(cellImages ? { cellImages } : {}),
    };
  }

  interrupt(): void {
    // Blocking bindings run synchronously in the Web Extension Host worker.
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

    const displayAlias = this.allocateDisplayAlias(rawAlias, fileName);

    if (classified.kind === "duckdb") {
      const vfsPath = this.allocVfsPath(fileName);
      this.db.registerFileBuffer(vfsPath, bytes.slice());
      this.registeredVfsFiles.add(vfsPath);
      this.conn.query(
        `ATTACH '${escapeSqlLiteral(vfsPath)}' AS ${quoteIdent(displayAlias)} (READ_ONLY)`
      );
      this.ownedCatalogs.add(displayAlias);
      this.attachedCatalogs.push({
        internalCatalog: displayAlias,
        displayAlias,
      });
      this.cachedSchema = null;
      return displayAlias;
    }

    if (classified.kind === "arrow") {
      const backingTable = allocateWebInternalId("arrow");
      this.conn.insertArrowFromIPCStream(bytes, {
        name: backingTable,
        create: true,
      });
      this.ownedBackingTables.add(backingTable);
      this.conn.query(
        `CREATE OR REPLACE TEMP VIEW ${quoteIdent(displayAlias)} AS SELECT * FROM ${quoteIdent("memory")}.${quoteIdent("main")}.${quoteIdent(backingTable)}`
      );
      this.attachedAliases.add(displayAlias);
      this.cachedSchema = null;
      return displayAlias;
    }

    const vfsPath = this.allocVfsPath(fileName);
    this.db.registerFileBuffer(vfsPath, bytes.slice());
    this.registeredVfsFiles.add(vfsPath);
    const readerExpr = this.buildReaderExpr(classified.kind, vfsPath);
    this.conn.query(
      `CREATE OR REPLACE TEMP VIEW ${quoteIdent(displayAlias)} AS SELECT * FROM ${readerExpr}`
    );
    this.attachedAliases.add(displayAlias);
    this.cachedSchema = null;
    return displayAlias;
  }

  private allocateDisplayAlias(rawAlias: string, fileName: string): string {
    const existing = new Set<string>([
      ...RESERVED_ALIASES,
      ...Array.from(this.primaryEntries.keys(), (k) => k.toLowerCase()),
      ...Array.from(this.attachedAliases, (k) => k.toLowerCase()),
      ...this.attachedCatalogs.map((c) => c.displayAlias.toLowerCase()),
    ]);
    if (this.primaryCatalog) {
      existing.add(this.primaryCatalog.toLowerCase());
    }
    if (this.conn) {
      try {
        const dbRes = this.runArrowQuerySync(
          "SELECT database_name FROM duckdb_databases()"
        );
        for (const row of dbRes.rows) {
          if (typeof row[0] === "string" && row[0].length > 0) {
            existing.add(row[0].toLowerCase());
          }
        }
      } catch {
        // Ignore metadata query failure
      }
    }
    const base = sanitizeIdentifierBase(
      rawAlias || stripDataExtension(baseName(fileName))
    );
    let displayAlias = base;
    let suffix = 2;
    while (existing.has(displayAlias.toLowerCase())) {
      displayAlias = `${base}_${suffix++}`;
    }
    return displayAlias;
  }

  async attachRemoteUrl(
    fileName: string,
    rawAlias: string,
    remoteUrl: string
  ): Promise<string> {
    if (!this.db || !this.conn) {
      await this.connect();
    }
    if (!this.db || !this.conn) {
      throw new Error("DuckDB-Wasm is not initialized.");
    }
    const classified = classifyWebFileFormat(fileName);
    if (!classified.supported) {
      throw new Error(classified.reason);
    }
    const corsHint =
      "Could not fetch remote URL from the browser (the remote server may not send CORS headers or allow Range requests). Try a CORS-enabled URL (e.g. Hugging Face or GitHub Raw), or open the same URI in DripView Desktop for unrestricted access.";

    if (classified.kind === "duckdb" || classified.kind === "arrow") {
      const bytes = await this.fetchRemoteBytesWithGuard(remoteUrl, corsHint);
      return this.attachFileBuffer(fileName, rawAlias, bytes);
    }

    const displayAlias = this.allocateDisplayAlias(rawAlias, fileName);
    const vfsPath = this.allocVfsPath(fileName);
    try {
      this.db.registerFileURL(
        vfsPath,
        remoteUrl,
        DUCKDB_HTTP_PROTOCOL,
        false
      );
      this.registeredVfsFiles.add(vfsPath);
      const readerExpr = this.buildReaderExpr(classified.kind, vfsPath);
      this.conn.query(
        `CREATE OR REPLACE TEMP VIEW ${quoteIdent(displayAlias)} AS SELECT * FROM ${readerExpr}`
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${corsHint} (${detail})`);
    }
    this.attachedAliases.add(displayAlias);
    this.remoteAttachedAliases.add(displayAlias);
    this.cachedSchema = null;
    return displayAlias;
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
    const vfsOut = `${allocateWebInternalId("export")}.${format}`;
    try {
      this.conn.query(
        `COPY (\n${cleanSql}\n) TO '${escapeSqlLiteral(vfsOut)}' (FORMAT '${format}')`
      );
      return this.db.copyFileToBuffer(vfsOut);
    } finally {
      try {
        this.db.dropFile(vfsOut);
      } catch {
        // Ignore cleanup failure
      }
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

  private cleanupTabResources(): void {
    const conn = this.conn;
    const db = this.db;
    this.conn = null;
    this.db = null;

    if (conn) {
      for (const table of this.ownedBackingTables) {
        try {
          conn.query(
            `DROP TABLE IF EXISTS ${quoteIdent("memory")}.${quoteIdent("main")}.${quoteIdent(table)}`
          );
        } catch {
          // Ignore cleanup errors
        }
      }
      this.ownedBackingTables.clear();

      if (this.scratchpad) {
        try {
          const curRes = conn.query(
            `SELECT table_name, table_type FROM information_schema.tables WHERE table_catalog = 'memory' AND table_schema = 'main'`
          );
          const curRows = curRes.toArray();
          for (const row of curRows) {
            const obj = row.toJSON() as { table_name?: unknown; table_type?: unknown };
            const name = String(obj.table_name ?? "");
            const type = String(obj.table_type ?? "").toUpperCase();
            if (
              !name ||
              name.startsWith("__") ||
              name.startsWith(DIFF_CACHE_TABLE_PREFIX) ||
              this.preExistingMemoryTables.has(name)
            ) {
              continue;
            }
            const kind = type.includes("VIEW") ? "VIEW" : "TABLE";
            try {
              conn.query(
                `DROP ${kind} IF EXISTS ${quoteIdent("memory")}.${quoteIdent("main")}.${quoteIdent(name)}`
              );
            } catch {
              // Ignore individual drop errors
            }
          }
        } catch {
          // Ignore scratchpad metadata lookup errors on close
        }
      }
      this.preExistingMemoryTables.clear();

      try {
        conn.query("USE memory");
      } catch {
        // Ignore reset errors on close
      }
      for (const catalog of this.ownedCatalogs) {
        try {
          conn.query(`DETACH DATABASE IF EXISTS ${quoteIdent(catalog)}`);
        } catch {
          // Ignore cleanup errors
        }
      }
      this.ownedCatalogs.clear();

      try {
        conn.close();
      } catch {
        // Ignore close errors
      }
    } else {
      this.ownedBackingTables.clear();
      this.ownedCatalogs.clear();
    }

    if (db) {
      for (const vfs of this.registeredVfsFiles) {
        try {
          db.dropFile(vfs);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    this.registeredVfsFiles.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cleanupTabResources();
  }
}
