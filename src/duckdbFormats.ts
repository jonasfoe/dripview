import * as fs from "fs";
import * as path from "path";
import type { DuckDBResultReader } from "@duckdb/node-api";
import type { ColumnInfo, SchemaTable } from "./shared/types";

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

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

const RESERVED_CATALOG_ALIASES = new Set([
  "memory",
  "temp",
  "system",
  "sqlite_db",
  "mysql_db",
  "pg_db",
]);

export function getLogicalExtension(filePath: string): string {
  const lower = filePath.toLowerCase();
  const compressedCompound = lower.match(
    /(\.(?:csv|tsv|json|jsonl|ndjson))\.(?:gz|zst)$/
  );
  if (compressedCompound && GZIPPABLE_DATA_EXTS.has(compressedCompound[1])) {
    return compressedCompound[1];
  }
  const match = lower.match(/(\.[^./\\]+)$/);
  return match ? match[1] : "";
}

export function stripDataExtension(fileName: string): string {
  return fileName
    .replace(/\.(?:csv|tsv|json|jsonl|ndjson)\.(?:gz|zst)$/i, "")
    .replace(/\.[^.]+$/, "");
}

export function isDataFile(filePath: string): boolean {
  return DATA_FILE_EXTS.has(getLogicalExtension(filePath));
}

export function isArrowFile(filePath: string): boolean {
  return ARROW_FILE_EXTS.has(getLogicalExtension(filePath));
}

export function isXlsxFile(filePath: string): boolean {
  return getLogicalExtension(filePath) === ".xlsx";
}

export function readerFn(filePath: string): string {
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

export function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

export function allocateAlias(
  raw: string,
  opts: {
    isDataFileMode: boolean;
    isSqliteMode: boolean;
    isRemote: boolean;
    filePath: string;
    existingDbs?: readonly string[];
    attachedAliases?: readonly string[];
  }
): string {
  const base =
    raw.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "attached";
  const used = new Set(RESERVED_CATALOG_ALIASES);
  if (opts.isDataFileMode) {
    used.add("data");
  } else if (!opts.isSqliteMode && !opts.isRemote) {
    used.add(stripDataExtension(path.basename(opts.filePath)).toLowerCase());
  }
  for (const dbName of opts.existingDbs ?? []) {
    used.add(dbName.toLowerCase());
  }
  for (const alias of opts.attachedAliases ?? []) {
    used.add(alias.toLowerCase());
  }
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix}`;
    suffix++;
  }
  return candidate;
}

export function isSqliteLockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(
    msg
  );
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

export function extractColumns(reader: DuckDBResultReader): ColumnInfo[] {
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

export function formatBlob(bytes: Uint8Array): string {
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

export function sanitizeRows(rows: unknown[][]): unknown[][] {
  return rows.map((row) => row.map(sanitizeValue));
}

export function sanitizeValue(value: unknown): unknown {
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
