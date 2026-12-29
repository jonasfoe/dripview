import * as fs from "fs";
import * as path from "path";
import type { DuckDBExtensionName } from "./duckdbExtensions";
import {
  findSingleFileFormatSpec,
  getLogicalExtension,
  stripDataExtension,
  type SingleFileRowCountStrategy,
} from "./duckdbFormats";

export type FolderDatasetKind =
  | "delta"
  | "iceberg"
  | "lance"
  | "lance-catalog"
  | "hive-parquet"
  | "sharded-parquet"
  | "multi-file";

export interface FolderDatasetFileEntry {
  filePath: string;
  relPath: string;
  tableName: string;
  sizeBytes: number;
  formatId: string;
  readerFn: string;
  requiredExtension?: DuckDBExtensionName;
  rowCountStrategy: SingleFileRowCountStrategy;
}

export interface LanceCatalogDatasetEntry {
  dirPath: string;
  tableName: string;
}

export type DetectedFolderDataset =
  | {
      kind: "delta";
      dirPath: string;
      tableName: "data";
    }
  | {
      kind: "iceberg";
      dirPath: string;
      scanTarget: string;
      allowMovedPaths: boolean;
      tableName: "data";
    }
  | {
      kind: "lance";
      dirPath: string;
      tableName: "data";
    }
  | {
      kind: "lance-catalog";
      dirPath: string;
      datasets: LanceCatalogDatasetEntry[];
    }
  | {
      kind: "hive-parquet";
      dirPath: string;
      globPattern: string;
      partitionKeys: string[];
      parquetFiles: string[];
      hiveDirPaths: string[];
      truncated: boolean;
      tableName: "data";
    }
  | {
      kind: "sharded-parquet";
      dirPath: string;
      parquetFiles: string[];
      tableName: "data";
    }
  | {
      kind: "multi-file";
      dirPath: string;
      entries: FolderDatasetFileEntry[];
      strippedPrefix?: string;
    };

const MAX_SCAN_DEPTH = 6;
const MAX_SCANNED_FILES = 2000;
const HIVE_PARTITION_DIR_RE = /^[A-Za-z0-9_.-]+=.+$/;
const COLUMNAR_FORMAT_IDS = new Set(["parquet", "vortex", "arrow_ipc"]);

export function escapeDuckDbGlobLiteral(rawPath: string): string {
  return rawPath.replace(/[[\]*?]/g, (ch) => {
    switch (ch) {
      case "[":
        return "[[]";
      case "]":
        return "[]]";
      case "*":
        return "[*]";
      case "?":
        return "[?]";
      default:
        return ch;
    }
  });
}

export function isDirectoryPath(filePath: string): boolean {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isIgnoredEntryName(name: string): boolean {
  return (
    name === ".git" ||
    name === "node_modules" ||
    name === "__pycache__" ||
    name === ".DS_Store" ||
    name === "__MACOSX" ||
    name.startsWith("._")
  );
}

function readDirSafe(dirPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirectoryEntry(parentDir: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink()) {
    return isDirectoryPath(path.join(parentDir, entry.name));
  }
  return false;
}

function statFileSize(filePath: string): number | null {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

function isLanceDatasetDirectory(dirPath: string): boolean {
  if (dirPath.toLowerCase().endsWith(".lance")) {
    return true;
  }
  const entries = readDirSafe(dirPath);
  let hasVersions = false;
  let hasData = false;
  for (const entry of entries) {
    if (!isDirectoryEntry(dirPath, entry)) continue;
    if (entry.name === "_versions") hasVersions = true;
    else if (entry.name === "data") hasData = true;
  }
  return hasVersions && hasData;
}

function parseIcebergMetadataVersion(fileName: string): number | null {
  const vMatch = /^v(\d+)\.metadata\.json$/i.exec(fileName);
  if (vMatch) return Number(vMatch[1]);
  const numMatch = /^(\d+)-.*\.metadata\.json$/i.exec(fileName);
  if (numMatch) return Number(numMatch[1]);
  return null;
}

function pickLatestIcebergMetadataFile(metadataDir: string): string | null {
  const entries = readDirSafe(metadataDir);
  const candidates: Array<{
    name: string;
    version: number | null;
    mtimeMs: number;
  }> = [];

  for (const entry of entries) {
    if (isIgnoredEntryName(entry.name)) continue;
    if (!entry.name.toLowerCase().endsWith(".metadata.json")) continue;
    const fullPath = path.join(metadataDir, entry.name);
    if (statFileSize(fullPath) === null) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(fullPath).mtimeMs;
    } catch {
      /* ignore */
    }
    candidates.push({
      name: entry.name,
      version: parseIcebergMetadataVersion(entry.name),
      mtimeMs,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.version !== null && b.version !== null && a.version !== b.version) {
      return b.version - a.version;
    }
    if (a.version !== null && b.version === null) return -1;
    if (a.version === null && b.version !== null) return 1;
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name, undefined, { sensitivity: "base" });
  });

  return candidates[0].name;
}

function isParquetFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".parquet") || lower.endsWith(".geoparquet");
}

function stripParquetExt(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".geoparquet")) {
    return name.slice(0, -".geoparquet".length);
  }
  return name.slice(0, -".parquet".length);
}

function collectParquetFilesBounded(
  rootDir: string,
  budget: { remaining: number },
  depth = 0
): string[] {
  if (depth > MAX_SCAN_DEPTH || budget.remaining <= 0) {
    return [];
  }
  const entries = readDirSafe(rootDir).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  );
  const out: string[] = [];

  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    if (isIgnoredEntryName(entry.name)) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (isDirectoryEntry(rootDir, entry)) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      out.push(...collectParquetFilesBounded(fullPath, budget, depth + 1));
    } else if (isParquetFileName(entry.name)) {
      if (statFileSize(fullPath) !== null) {
        budget.remaining--;
        out.push(fullPath);
      }
    }
  }
  return out;
}

export function isShardedParquetSet(fileNames: readonly string[]): boolean {
  if (fileNames.length < 2) return false;
  const stems: string[] = [];
  for (const name of fileNames) {
    if (!isParquetFileName(name)) {
      return false;
    }
    stems.push(stripParquetExt(name));
  }

  const allPartOrNumeric = stems.every(
    (s) => /^part(?:[-_.].*|\d+)$/i.test(s) || /^\d+$/.test(s)
  );
  if (allPartOrNumeric) {
    return true;
  }

  let sharedPrefix: string | null = null;
  for (const stem of stems) {
    const match = /^(.+?)[-_.](\d+)(?:[-_.]of[-_.]\d+)?$/i.exec(stem);
    if (!match || !match[1]) {
      return false;
    }
    const prefixLower = match[1].toLowerCase();
    if (sharedPrefix === null) {
      sharedPrefix = prefixLower;
    } else if (sharedPrefix !== prefixLower) {
      return false;
    }
  }
  return sharedPrefix !== null;
}

interface RawDiscoveredFile {
  filePath: string;
  relPath: string;
  sizeBytes: number;
  formatId: string;
  readerFn: string;
  requiredExtension?: DuckDBExtensionName;
  rowCountStrategy: SingleFileRowCountStrategy;
  depth: number;
}

function collectReadableFiles(dirPath: string, relPrefix: string, depth: number): RawDiscoveredFile[] {
  const entries = readDirSafe(dirPath);
  const out: RawDiscoveredFile[] = [];
  for (const entry of entries) {
    if (isIgnoredEntryName(entry.name) || entry.name.startsWith(".")) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (isDirectoryEntry(dirPath, entry)) continue;
    const spec = findSingleFileFormatSpec(entry.name);
    if (!spec) continue;
    const sizeBytes = statFileSize(fullPath);
    if (sizeBytes === null) continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    out.push({
      filePath: fullPath,
      relPath,
      sizeBytes,
      formatId: spec.id,
      readerFn: spec.readerFn,
      requiredExtension: spec.requiredExtension,
      rowCountStrategy: spec.rowCountStrategy,
      depth,
    });
  }
  return out;
}

function multiFileSortGroup(relPath: string, formatId: string): number {
  if (COLUMNAR_FORMAT_IDS.has(formatId)) return 0;
  if (getLogicalExtension(relPath) === ".json") return 2;
  return 1;
}

function detectQpxPrefixSimplification(
  files: readonly RawDiscoveredFile[]
): { prefix: string; viewByRelPath: Map<string, string> } | undefined {
  const rootColumnar = files.filter(
    (f) => f.depth === 0 && COLUMNAR_FORMAT_IDS.has(f.formatId)
  );
  if (rootColumnar.length < 2) return undefined;

  let commonPrefix: string | null = null;
  const viewByRelPath = new Map<string, string>();
  const usedViews = new Set<string>();

  for (const f of rootColumnar) {
    const stripped = stripDataExtension(f.relPath);
    const dotIdx = stripped.indexOf(".");
    if (dotIdx <= 0 || dotIdx === stripped.length - 1) {
      return undefined;
    }
    const prefix = stripped.slice(0, dotIdx);
    const view = stripped.slice(dotIdx + 1);
    if (!view) return undefined;
    if (commonPrefix === null) {
      commonPrefix = prefix;
    } else if (commonPrefix !== prefix) {
      return undefined;
    }
    if (usedViews.has(view.toLowerCase())) {
      return undefined;
    }
    usedViews.add(view.toLowerCase());
    viewByRelPath.set(f.relPath, view);
  }

  if (!commonPrefix) return undefined;

  for (const f of files) {
    if (viewByRelPath.has(f.relPath)) continue;
    const otherStripped = stripDataExtension(f.relPath).toLowerCase();
    if (usedViews.has(otherStripped)) {
      return undefined;
    }
  }

  return { prefix: commonPrefix, viewByRelPath };
}

export function detectFolderDataset(
  dirPath: string
): DetectedFolderDataset | null {
  if (!isDirectoryPath(dirPath)) {
    return null;
  }

  const rootEntries = readDirSafe(dirPath);

  // 1. Delta Lake (_delta_log/)
  const hasDeltaLog = rootEntries.some(
    (e) =>
      e.name === "_delta_log" &&
      isDirectoryEntry(dirPath, e) &&
      readDirSafe(path.join(dirPath, "_delta_log")).length > 0
  );
  if (hasDeltaLog) {
    return { kind: "delta", dirPath, tableName: "data" };
  }

  // 2. Apache Iceberg (metadata/version-hint.text or metadata/*.metadata.json)
  const hasMetadataDir = rootEntries.some(
    (e) => e.name === "metadata" && isDirectoryEntry(dirPath, e)
  );
  if (hasMetadataDir) {
    const metadataDir = path.join(dirPath, "metadata");
    const versionHintPath = path.join(metadataDir, "version-hint.text");
    if (statFileSize(versionHintPath) !== null) {
      return {
        kind: "iceberg",
        dirPath,
        scanTarget: dirPath,
        allowMovedPaths: true,
        tableName: "data",
      };
    }
    const latestMeta = pickLatestIcebergMetadataFile(metadataDir);
    if (latestMeta) {
      return {
        kind: "iceberg",
        dirPath,
        scanTarget: path.join(metadataDir, latestMeta),
        allowMovedPaths: false,
        tableName: "data",
      };
    }
  }

  // 3. Lance (.lance directory or _versions/ + data/, or directory of *.lance datasets)
  if (isLanceDatasetDirectory(dirPath)) {
    return { kind: "lance", dirPath, tableName: "data" };
  }

  const topLevelFiles = collectReadableFiles(dirPath, "", 0);

  const lanceSubdirs: LanceCatalogDatasetEntry[] = [];
  for (const entry of rootEntries) {
    if (isIgnoredEntryName(entry.name) || entry.name.startsWith(".")) continue;
    if (!isDirectoryEntry(dirPath, entry)) continue;
    const subPath = path.join(dirPath, entry.name);
    if (isLanceDatasetDirectory(subPath)) {
      lanceSubdirs.push({
        dirPath: subPath,
        tableName: stripDataExtension(entry.name) || entry.name,
      });
    }
  }
  if (lanceSubdirs.length > 0 && topLevelFiles.length === 0) {
    lanceSubdirs.sort((a, b) =>
      a.tableName.localeCompare(b.tableName, undefined, { sensitivity: "base" })
    );
    return { kind: "lance-catalog", dirPath, datasets: lanceSubdirs };
  }

  // 4. Hive-partitioned Parquet (key=val/.../*.parquet)
  const hiveDirs = rootEntries
    .filter(
      (e) =>
        !isIgnoredEntryName(e.name) &&
        !e.name.startsWith(".") &&
        !e.name.startsWith("_") &&
        isDirectoryEntry(dirPath, e) &&
        HIVE_PARTITION_DIR_RE.test(e.name)
    )
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );

  if (hiveDirs.length > 0) {
    const budget = { remaining: MAX_SCANNED_FILES };
    const parquetFiles: string[] = [];
    const partitionKeys: string[] = [];
    const hiveDirPaths: string[] = [];
    const seenKeys = new Set<string>();
    for (const hDir of hiveDirs) {
      const key = hDir.name.slice(0, hDir.name.indexOf("="));
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        partitionKeys.push(key);
      }
      const fullHiveDir = path.join(dirPath, hDir.name);
      hiveDirPaths.push(fullHiveDir);
      parquetFiles.push(
        ...collectParquetFilesBounded(fullHiveDir, budget, 1)
      );
      if (budget.remaining <= 0) break;
    }
    if (parquetFiles.length > 0) {
      const allGeoParquet = parquetFiles.every((f) =>
        f.toLowerCase().endsWith(".geoparquet")
      );
      const extGlob = allGeoParquet ? "*.geoparquet" : "*.parquet";
      const escapedBase = escapeDuckDbGlobLiteral(dirPath.replace(/\\/g, "/"));
      const globPattern = `${escapedBase}/**/${extGlob}`;
      return {
        kind: "hive-parquet",
        dirPath,
        globPattern,
        partitionKeys,
        parquetFiles,
        hiveDirPaths,
        truncated: budget.remaining <= 0,
        tableName: "data",
      };
    }
  }

  // 5. Sharded Parquet vs. Multi-file / QPX folder
  let discovered = topLevelFiles;
  if (discovered.length === 0) {
    const subFiles: RawDiscoveredFile[] = [];
    for (const entry of rootEntries) {
      if (
        isIgnoredEntryName(entry.name) ||
        entry.name.startsWith(".") ||
        entry.name.startsWith("_")
      ) {
        continue;
      }
      if (!isDirectoryEntry(dirPath, entry)) continue;
      subFiles.push(
        ...collectReadableFiles(path.join(dirPath, entry.name), entry.name, 1)
      );
      if (subFiles.length >= MAX_SCANNED_FILES) {
        subFiles.length = MAX_SCANNED_FILES;
        break;
      }
    }
    discovered = subFiles;
  }

  if (discovered.length === 0) {
    return null;
  }

  const allSameDir = discovered.every(
    (d) => path.dirname(d.relPath) === path.dirname(discovered[0].relPath)
  );
  if (
    allSameDir &&
    isShardedParquetSet(discovered.map((d) => path.basename(d.relPath)))
  ) {
    const sorted = [...discovered].sort((a, b) =>
      a.relPath.localeCompare(b.relPath, undefined, { sensitivity: "base" })
    );
    return {
      kind: "sharded-parquet",
      dirPath,
      parquetFiles: sorted.map((d) => d.filePath),
      tableName: "data",
    };
  }

  const sorted = [...discovered].sort((a, b) => {
    const ga = multiFileSortGroup(a.relPath, a.formatId);
    const gb = multiFileSortGroup(b.relPath, b.formatId);
    if (ga !== gb) return ga - gb;
    return a.relPath.localeCompare(b.relPath, undefined, { sensitivity: "base" });
  });

  const qpx = detectQpxPrefixSimplification(sorted);
  const candidateNames = sorted.map(
    (f) => qpx?.viewByRelPath.get(f.relPath) ?? stripDataExtension(f.relPath)
  );
  const nameCounts = new Map<string, number>();
  for (const name of candidateNames) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const entries: FolderDatasetFileEntry[] = sorted.map((f, idx) => {
    const candidate = candidateNames[idx];
    const collides = (nameCounts.get(candidate) ?? 0) > 1;
    return {
      filePath: f.filePath,
      relPath: f.relPath,
      tableName: collides ? f.relPath : candidate,
      sizeBytes: f.sizeBytes,
      formatId: f.formatId,
      readerFn: f.readerFn,
      requiredExtension: f.requiredExtension,
      rowCountStrategy: f.rowCountStrategy,
    };
  });

  return {
    kind: "multi-file",
    dirPath,
    entries,
    ...(qpx ? { strippedPrefix: qpx.prefix } : {}),
  };
}

export function formatFolderDatasetBadge(
  detected: DetectedFolderDataset
): { badgeLabel: string; badgeTooltip: string } {
  switch (detected.kind) {
    case "delta":
      return {
        badgeLabel: "Delta Lake",
        badgeTooltip: `Delta Lake table (${detected.dirPath})`,
      };
    case "iceberg":
      return {
        badgeLabel: "Iceberg",
        badgeTooltip: `Apache Iceberg table (${detected.dirPath})`,
      };
    case "lance":
      return {
        badgeLabel: "Lance",
        badgeTooltip: `Lance dataset (${detected.dirPath})`,
      };
    case "lance-catalog":
      return {
        badgeLabel: `Lance (${detected.datasets.length})`,
        badgeTooltip: `Lance dataset folder with ${detected.datasets.length} table(s)`,
      };
    case "hive-parquet": {
      const keys =
        detected.partitionKeys.length > 0
          ? ` [${detected.partitionKeys.join(", ")}]`
          : "";
      return {
        badgeLabel: "Hive Parquet",
        badgeTooltip: `Hive-partitioned Parquet (${detected.parquetFiles.length} files${keys})`,
      };
    }
    case "sharded-parquet":
      return {
        badgeLabel: `Sharded Parquet (${detected.parquetFiles.length} files)`,
        badgeTooltip: `Unified view across ${detected.parquetFiles.length} Parquet shard files`,
      };
    case "multi-file":
      return {
        badgeLabel: `Multi-file (${detected.entries.length} tables)`,
        badgeTooltip: detected.strippedPrefix
          ? `Multi-file folder (${detected.entries.length} tables, prefix '${detected.strippedPrefix}.' simplified)`
          : `Multi-file folder (${detected.entries.length} tables)`,
      };
  }
}
