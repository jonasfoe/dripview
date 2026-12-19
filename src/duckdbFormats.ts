import * as fs from "fs";
import * as path from "path";
import type { DuckDBResultReader } from "@duckdb/node-api";
import { stripDataExtension } from "./duckdbFormatSpecs";
import type { ColumnInfo } from "./shared/types";

export {
  DIFF_CACHE_TABLE_PREFIX,
  SINGLE_FILE_FORMAT_SPECS,
  ZIP_CONTAINER_EXTENSIONS,
  assignZipContainerTableNames,
  buildZipfsMemberUri,
  escapeSqlLiteral,
  findSingleFileFormatSpec,
  formatBlob,
  getLogicalExtension,
  isArrowFile,
  isDataFile,
  isMzPeakFile,
  isSqliteLockError,
  isTacoZipFile,
  isUncPath,
  isXlsxFile,
  isZipContainerFile,
  isZipContainerMemberSupported,
  quoteIdent,
  quoteTableRef,
  readerFn,
  resolveArchiveMemberTable,
  safeJsonStringify,
  sanitizeRows,
  sanitizeValue,
  stripDataExtension,
  type DuckDBExtensionName,
  type SingleFileFormatSpec,
  type SingleFileRowCountStrategy,
} from "./duckdbFormatSpecs";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

const RESERVED_CATALOG_ALIASES = new Set([
  "memory",
  "temp",
  "system",
  "sqlite_db",
  "mysql_db",
  "pg_db",
]);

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
