import type { SchemaTable } from "./shared/types";

export type DuckDBExtensionName =
  | "nanoarrow"
  | "vortex"
  | "spatial"
  | "sqlite"
  | "excel"
  | "zipfs"
  | "delta"
  | "iceberg"
  | "lance"
  | "mysql"
  | "postgres";

export type SingleFileRowCountStrategy = "parquet-metadata" | "exact" | "lazy";

export interface SingleFileFormatSpec {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly readerFn: string;
  readonly requiredExtension?: DuckDBExtensionName;
  readonly rowCountStrategy: SingleFileRowCountStrategy;
  readonly zipContainerSupported: boolean;
}

export const SINGLE_FILE_FORMAT_SPECS: readonly SingleFileFormatSpec[] = [
  {
    id: "parquet",
    extensions: [".parquet", ".geoparquet"],
    readerFn: "read_parquet",
    rowCountStrategy: "parquet-metadata",
    zipContainerSupported: true,
  },
  {
    id: "vortex",
    extensions: [".vortex"],
    readerFn: "read_vortex",
    requiredExtension: "vortex",
    rowCountStrategy: "exact",
    zipContainerSupported: false,
  },
  {
    id: "arrow_ipc",
    extensions: [".arrow", ".arrows", ".ipc", ".feather"],
    readerFn: "read_arrow",
    requiredExtension: "nanoarrow",
    rowCountStrategy: "exact",
    zipContainerSupported: false,
  },
  {
    id: "csv",
    extensions: [".csv"],
    readerFn: "read_csv_auto",
    rowCountStrategy: "exact",
    zipContainerSupported: true,
  },
  {
    id: "tsv",
    extensions: [".tsv"],
    readerFn: "read_csv_auto",
    rowCountStrategy: "exact",
    zipContainerSupported: true,
  },
  {
    id: "json",
    extensions: [".json", ".jsonl", ".ndjson"],
    readerFn: "read_json_auto",
    rowCountStrategy: "exact",
    zipContainerSupported: true,
  },
];

const SINGLE_FILE_SPEC_BY_EXT = new Map<string, SingleFileFormatSpec>();
for (const spec of SINGLE_FILE_FORMAT_SPECS) {
  for (const ext of spec.extensions) {
    SINGLE_FILE_SPEC_BY_EXT.set(ext, spec);
  }
}

export const ZIP_CONTAINER_EXTENSIONS = [
  ".mzpeak",
  ".tacozip",
  ".zip",
] as const;
const ZIP_CONTAINER_EXTS = new Set<string>(ZIP_CONTAINER_EXTENSIONS);

const DATA_FILE_EXTS = new Set<string>([
  ...SINGLE_FILE_SPEC_BY_EXT.keys(),
  ".xlsx",
  ...ZIP_CONTAINER_EXTENSIONS,
]);

const ARROW_FILE_EXTS = new Set([".arrow", ".arrows", ".ipc", ".feather"]);
const GZIPPABLE_DATA_EXTS = new Set([
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
]);

export const DIFF_CACHE_TABLE_PREFIX = "__dripview_diff_";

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

export function findSingleFileFormatSpec(
  filePath: string
): SingleFileFormatSpec | undefined {
  return SINGLE_FILE_SPEC_BY_EXT.get(getLogicalExtension(filePath));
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

export function isZipContainerFile(filePath: string): boolean {
  return ZIP_CONTAINER_EXTS.has(getLogicalExtension(filePath));
}

export function isMzPeakFile(filePath: string): boolean {
  return getLogicalExtension(filePath) === ".mzpeak";
}

export function isTacoZipFile(filePath: string): boolean {
  return getLogicalExtension(filePath) === ".tacozip";
}

function normalizeMemberPath(memberPath: string): string {
  return memberPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isZipContainerMemberSupported(memberPath: string): boolean {
  const normalized = normalizeMemberPath(memberPath);
  if (!normalized || normalized.endsWith("/")) {
    return false;
  }
  if (normalized.startsWith("__MACOSX/")) {
    return false;
  }
  const baseName = normalized.split("/").pop() ?? "";
  if (baseName.startsWith("._") || baseName === ".DS_Store") {
    return false;
  }
  return Boolean(findSingleFileFormatSpec(normalized)?.zipContainerSupported);
}

export function buildZipfsMemberUri(
  archivePath: string,
  memberPath: string
): string {
  const normalizedArchive = archivePath.replace(/\\/g, "/");
  const normalizedMember = normalizeMemberPath(memberPath);
  return `zip://${normalizedArchive}!/${normalizedMember}`;
}

function zipMemberSortGroup(memberPath: string): number {
  const ext = getLogicalExtension(memberPath);
  if (ext === ".parquet" || ext === ".geoparquet") return 0;
  if (ext === ".json") return 2;
  return 1;
}

export function assignZipContainerTableNames(
  memberPaths: readonly string[]
): Array<{ memberPath: string; tableName: string }> {
  const normalized = memberPaths
    .map(normalizeMemberPath)
    .filter(Boolean)
    .sort((a, b) => {
      const ga = zipMemberSortGroup(a);
      const gb = zipMemberSortGroup(b);
      if (ga !== gb) return ga - gb;
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });

  const baseCounts = new Map<string, number>();
  const strippedNames = normalized.map((m) => stripDataExtension(m));
  for (const name of strippedNames) {
    baseCounts.set(name, (baseCounts.get(name) ?? 0) + 1);
  }

  return normalized.map((memberPath, idx) => {
    const stripped = strippedNames[idx];
    const collides = (baseCounts.get(stripped) ?? 0) > 1;
    return {
      memberPath,
      tableName: collides ? memberPath : stripped,
    };
  });
}

export function resolveArchiveMemberTable(
  memberPath: string,
  tableNames: readonly string[]
): string | undefined {
  const normalized = normalizeMemberPath(memberPath);
  if (!normalized) return undefined;
  const stripped = stripDataExtension(normalized);

  if (tableNames.includes(normalized)) return normalized;
  if (tableNames.includes(stripped)) return stripped;

  const lowerNorm = normalized.toLowerCase();
  const lowerStripped = stripped.toLowerCase();
  const ciExact = tableNames.find((t) => t.toLowerCase() === lowerNorm);
  if (ciExact) return ciExact;
  return tableNames.find((t) => t.toLowerCase() === lowerStripped);
}

export function readerFn(filePath: string): string {
  if (isXlsxFile(filePath)) {
    return "read_xlsx";
  }
  return findSingleFileFormatSpec(filePath)?.readerFn ?? "read_csv_auto";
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

const MAX_BLOB_PREVIEW_BYTES = 256;
const HEX_DIGITS = "0123456789abcdef";

export function formatBlob(bytes: Uint8Array): string {
  const len = Math.min(bytes.byteLength, MAX_BLOB_PREVIEW_BYTES);
  let hex = "";
  for (let i = 0; i < len; i++) {
    const b = bytes[i];
    hex += HEX_DIGITS[b >>> 4] + HEX_DIGITS[b & 0x0f];
  }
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
