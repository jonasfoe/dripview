import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import type { AiAttachSourceInput } from "./aiTypes";
import {
  getRemoteConnectionSchema,
  listRemoteConnections,
} from "./connectionResolver";
import { DuckDBProvider } from "./duckdbProvider";
import { sessionRegistry, type SessionTargetLike } from "./sessionRegistry";
import { readXlsxSheetNames } from "./xlsxSheets";

export const TOOL_GET_ACTIVE_CONTEXT = "dripview_get_active_context";
export const TOOL_DISCOVER_SOURCES = "dripview_discover_sources";
export const TOOL_ATTACH_SOURCE = "dripview_attach_source";
export const TOOL_RUN_QUERY = "dripview_run_query";

const LOCAL_DB_EXTS = new Set([
  ".duckdb",
  ".ddb",
  ".sqlite",
  ".sqlite3",
  ".db",
]);

const DATA_EXT_SUFFIXES = [
  ".csv.gz",
  ".tsv.gz",
  ".jsonl.gz",
  ".ndjson.gz",
  ".json.gz",
  ".csv.zst",
  ".tsv.zst",
  ".jsonl.zst",
  ".ndjson.zst",
  ".json.zst",
  ".parquet",
  ".geoparquet",
  ".vortex",
  ".arrow",
  ".arrows",
  ".ipc",
  ".feather",
  ".xlsx",
  ".csv",
  ".tsv",
  ".jsonl",
  ".ndjson",
  ".json",
];

const WORKSPACE_DATA_GLOB =
  "**/*.{duckdb,ddb,sqlite,sqlite3,db,parquet,geoparquet,vortex,csv,tsv,xlsx,arrow,arrows,ipc,feather,json,jsonl,ndjson,csv.gz,tsv.gz,jsonl.gz,ndjson.gz,json.gz,csv.zst,tsv.zst,jsonl.zst,ndjson.zst,json.zst}";
const WORKSPACE_EXCLUDE_GLOB =
  "**/{node_modules,.git,target,dist,out,.venv,__pycache__}/**";

const MAX_DISCOVER_FILES = 100;
const MAX_LOCAL_DB_PEEK = 10;
const MAX_XLSX_PEEK = 20;
const REMOTE_SCHEMA_TIMEOUT_MS = 3000;

export interface GetActiveContextInput {
  includeSampleRows?: boolean;
  maxSampleRows?: number;
}

export interface DiscoverSourcesInput {
  query?: string;
  includeRemoteSchemas?: boolean;
  inspectLocalDbSchemas?: boolean;
}

export interface RunQueryInput {
  sql: string;
  previewRows?: number;
}

interface DiscoveredTableSummary {
  name: string;
  rowCount: number;
  columns: string[];
}

interface DiscoveredLocalDb {
  name: string;
  path: string;
  tables?: DiscoveredTableSummary[];
  schemaError?: string;
  matchedQuery?: boolean;
}

interface DiscoveredDataFile {
  name: string;
  path: string;
  sheets?: string[];
  matchedQuery?: boolean;
}

interface DiscoveredRemoteConnection {
  name: string;
  uri: string;
  format: string;
  detail: string;
  tables?: DiscoveredTableSummary[];
  schemaError?: string;
  matchedQuery?: boolean;
}

function isLocalDbFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  for (const ext of LOCAL_DB_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function isSupportedFileName(fileName: string): boolean {
  if (isLocalDbFileName(fileName)) return true;
  const lower = fileName.toLowerCase();
  return DATA_EXT_SUFFIXES.some((ext) => lower.endsWith(ext));
}

function requireActiveSession(): SessionTargetLike {
  const active = sessionRegistry.getActive();
  if (!active) {
    throw new Error(
      "No DripView tab is currently open. Open a CSV, Parquet, DuckDB, SQLite, or DripDB tab first."
    );
  }
  return active.session;
}

function toToolResult(payload: unknown): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([
    new vscode.LanguageModelTextPart(JSON.stringify(payload)),
  ]);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function peekLocalDatabaseSchema(
  dbPath: string
): Promise<{ tables?: DiscoveredTableSummary[]; schemaError?: string }> {
  const provider = new DuckDBProvider(dbPath);
  try {
    await provider.connect();
    const schema = await provider.getSchema();
    return {
      tables: schema.tables.map((t) => ({
        name: t.name,
        rowCount: t.rowCount,
        columns: t.columns.map((c) => c.name),
      })),
    };
  } catch (err: unknown) {
    return {
      schemaError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    provider.dispose();
  }
}

function matchesQuery(
  queryLower: string,
  fields: Array<string | undefined>,
  tables?: DiscoveredTableSummary[]
): boolean {
  if (!queryLower) return true;
  for (const field of fields) {
    if (field && field.toLowerCase().includes(queryLower)) {
      return true;
    }
  }
  if (tables) {
    for (const table of tables) {
      if (table.name.toLowerCase().includes(queryLower)) return true;
      for (const col of table.columns) {
        if (col.toLowerCase().includes(queryLower)) return true;
      }
    }
  }
  return false;
}

export async function execGetActiveContext(
  context: vscode.ExtensionContext,
  input: GetActiveContextInput = {}
): Promise<Record<string, unknown>> {
  const acknowledged = await ensureAiNoticeAcknowledged(context);
  if (!acknowledged) {
    return { ok: false, error: "DripView AI notice was declined by the user." };
  }
  const session = requireActiveSession();
  if (!session.getAiContext) {
    throw new Error("Active DripView session does not support AI context.");
  }
  const ctx = await session.getAiContext({
    includeSampleRows: input.includeSampleRows,
    maxSampleRows: input.maxSampleRows,
  });
  return { ok: true, ...ctx };
}

export async function execDiscoverSources(
  context: vscode.ExtensionContext,
  input: DiscoverSourcesInput = {}
): Promise<Record<string, unknown>> {
  const acknowledged = await ensureAiNoticeAcknowledged(context);
  if (!acknowledged) {
    return { ok: false, error: "DripView AI notice was declined by the user." };
  }

  let activeSourcePath: string | undefined;
  const activeSession = sessionRegistry.getActive()?.session;
  if (activeSession?.getAiContext) {
    try {
      const ctx = await activeSession.getAiContext({ includeSampleRows: false });
      activeSourcePath = ctx.sourcePath ? path.resolve(ctx.sourcePath) : undefined;
    } catch {
      // Active session may still be initializing; discovery can proceed without it.
    }
  }

  const siblingDir = activeSourcePath ? path.dirname(activeSourcePath) : undefined;
  const discoveredByPath = new Map<string, { path: string; isSibling: boolean }>();

  const addCandidatePath = (filePath: string, isSibling: boolean) => {
    const resolved = path.resolve(filePath);
    if (activeSourcePath && resolved === activeSourcePath) return;
    const prev = discoveredByPath.get(resolved);
    if (!prev || (isSibling && !prev.isSibling)) {
      discoveredByPath.set(resolved, { path: resolved, isSibling });
    }
  };

  if (siblingDir) {
    try {
      const entries = fs.readdirSync(siblingDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!isSupportedFileName(entry.name)) continue;
        addCandidatePath(path.join(siblingDir, entry.name), true);
      }
    } catch {
      // Ignore unreadable sibling directories.
    }
  }

  if (typeof vscode.workspace?.findFiles === "function") {
    try {
      const uris = await vscode.workspace.findFiles(
        WORKSPACE_DATA_GLOB,
        WORKSPACE_EXCLUDE_GLOB,
        MAX_DISCOVER_FILES
      );
      for (const uri of uris) {
        if (uri.scheme !== "file") continue;
        const resolved = path.resolve(uri.fsPath);
        const isSibling =
          siblingDir !== undefined && path.dirname(resolved) === siblingDir;
        addCandidatePath(resolved, isSibling);
      }
    } catch {
      // Ignore workspace search failures when no workspace is open.
    }
  }

  const queryLower = input.query?.trim().toLowerCase() ?? "";
  const rawDbs: Array<{ name: string; path: string; isSibling: boolean }> = [];
  const rawFiles: DiscoveredDataFile[] = [];
  let xlsxPeekCount = 0;

  for (const item of discoveredByPath.values()) {
    const name = path.basename(item.path);
    if (isLocalDbFileName(name)) {
      rawDbs.push({ name, path: item.path, isSibling: item.isSibling });
    } else {
      let sheets: string[] | undefined;
      if (name.toLowerCase().endsWith(".xlsx") && xlsxPeekCount < MAX_XLSX_PEEK) {
        xlsxPeekCount++;
        try {
          const found = readXlsxSheetNames(item.path);
          if (found.length > 0) {
            sheets = found;
          }
        } catch {
          // Ignore malformed xlsx headers during discovery.
        }
      }
      rawFiles.push({
        name,
        path: item.path,
        sheets,
        matchedQuery: queryLower
          ? matchesQuery(queryLower, [name, item.path, ...(sheets ?? [])])
          : undefined,
      });
    }
  }

  rawDbs.sort((a, b) => {
    if (a.isSibling !== b.isSibling) return a.isSibling ? -1 : 1;
    if (queryLower) {
      const am = a.name.toLowerCase().includes(queryLower);
      const bm = b.name.toLowerCase().includes(queryLower);
      if (am !== bm) return am ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  const inspectLocal = input.inspectLocalDbSchemas !== false;
  const localDatabases: DiscoveredLocalDb[] = [];
  for (let i = 0; i < rawDbs.length; i++) {
    const db = rawDbs[i];
    if (inspectLocal && i < MAX_LOCAL_DB_PEEK) {
      const peek = await peekLocalDatabaseSchema(db.path);
      localDatabases.push({
        name: db.name,
        path: db.path,
        tables: peek.tables,
        schemaError: peek.schemaError,
        matchedQuery: queryLower
          ? matchesQuery(queryLower, [db.name, db.path], peek.tables)
          : undefined,
      });
    } else {
      localDatabases.push({
        name: db.name,
        path: db.path,
        matchedQuery: queryLower
          ? matchesQuery(queryLower, [db.name, db.path])
          : undefined,
      });
    }
  }

  const { hasProvider, connections } = await listRemoteConnections();
  const includeRemote = input.includeRemoteSchemas !== false;
  const remoteConnections: DiscoveredRemoteConnection[] = await Promise.all(
    connections.slice(0, MAX_LOCAL_DB_PEEK).map(async (conn) => {
      if (!includeRemote) {
        return {
          name: conn.name,
          uri: conn.uri,
          format: conn.format,
          detail: conn.detail,
          matchedQuery: queryLower
            ? matchesQuery(queryLower, [conn.name, conn.detail, conn.uri])
            : undefined,
        };
      }
      try {
        const schema = await withTimeout(
          getRemoteConnectionSchema(conn.uri),
          REMOTE_SCHEMA_TIMEOUT_MS,
          `Timed out fetching schema for ${conn.name}`
        );
        const tables = schema?.tables.map((t) => ({
          name: t.name,
          rowCount: t.rowCount,
          columns: t.columns.map((c) => c.name),
        }));
        return {
          name: conn.name,
          uri: conn.uri,
          format: conn.format,
          detail: conn.detail,
          tables,
          matchedQuery: queryLower
            ? matchesQuery(
                queryLower,
                [conn.name, conn.detail, conn.uri],
                tables
              )
            : undefined,
        };
      } catch (err: unknown) {
        return {
          name: conn.name,
          uri: conn.uri,
          format: conn.format,
          detail: conn.detail,
          schemaError: err instanceof Error ? err.message : String(err),
          matchedQuery: queryLower
            ? matchesQuery(queryLower, [conn.name, conn.detail, conn.uri])
            : undefined,
        };
      }
    })
  );

  let filteredDbs = localDatabases;
  let filteredFiles = rawFiles;
  let filteredRemote = remoteConnections;
  let queryMatchedAny = true;

  if (queryLower) {
    const dbHits = localDatabases.filter((d) => d.matchedQuery);
    const fileHits = rawFiles.filter((f) => f.matchedQuery);
    const remoteHits = remoteConnections.filter((r) => r.matchedQuery);
    if (dbHits.length > 0 || fileHits.length > 0 || remoteHits.length > 0) {
      filteredDbs = dbHits;
      filteredFiles = fileHits;
      filteredRemote = remoteHits;
    } else {
      queryMatchedAny = false;
      filteredDbs = localDatabases.slice(0, 10);
      filteredFiles = rawFiles.slice(0, 20);
      filteredRemote = remoteConnections.slice(0, 10);
    }
  }

  return {
    ok: true,
    query: input.query || undefined,
    queryMatchedAny,
    hasDripDbProvider: hasProvider,
    localDatabases: filteredDbs,
    dataFiles: filteredFiles,
    remoteConnections: filteredRemote,
  };
}

export async function execAttachSource(
  context: vscode.ExtensionContext,
  input: AiAttachSourceInput
): Promise<Record<string, unknown>> {
  const acknowledged = await ensureAiNoticeAcknowledged(context);
  if (!acknowledged) {
    return { ok: false, error: "DripView AI notice was declined by the user." };
  }
  const session = requireActiveSession();
  if (!session.aiAttachSource) {
    throw new Error("Active DripView session does not support attaching sources.");
  }
  const res = await session.aiAttachSource(input);
  return { ok: true, ...res };
}

export async function execRunQuery(
  context: vscode.ExtensionContext,
  input: RunQueryInput
): Promise<Record<string, unknown>> {
  const acknowledged = await ensureAiNoticeAcknowledged(context);
  if (!acknowledged) {
    return { ok: false, error: "DripView AI notice was declined by the user." };
  }
  const session = requireActiveSession();
  if (!session.aiRunQuery) {
    throw new Error("Active DripView session does not support AI SQL execution.");
  }
  const res = await session.aiRunQuery(input.sql, {
    previewRows: input.previewRows,
  });
  return res as unknown as Record<string, unknown>;
}

export function registerDripViewTools(
  context: vscode.ExtensionContext
): vscode.Disposable[] {
  if (typeof vscode.lm?.registerTool !== "function") {
    return [];
  }

  const getContextTool: vscode.LanguageModelTool<GetActiveContextInput> = {
    prepareInvocation() {
      return {
        invocationMessage: "Inspecting active DripView tab schema and context…",
      };
    },
    async invoke(options) {
      return toToolResult(await execGetActiveContext(context, options.input));
    },
  };

  const discoverTool: vscode.LanguageModelTool<DiscoverSourcesInput> = {
    prepareInvocation(options) {
      const q = options.input.query?.trim();
      return {
        invocationMessage: q
          ? `Searching workspace data files and databases for '${q}'…`
          : "Discovering workspace data files and database connections…",
      };
    },
    async invoke(options) {
      return toToolResult(await execDiscoverSources(context, options.input));
    },
  };

  const attachTool: vscode.LanguageModelTool<AiAttachSourceInput> = {
    prepareInvocation(options) {
      const target =
        options.input.path || options.input.connection || options.input.kind;
      return {
        invocationMessage: `Attaching '${target}' (read-only) to DripView…`,
      };
    },
    async invoke(options) {
      return toToolResult(await execAttachSource(context, options.input));
    },
  };

  const runQueryTool: vscode.LanguageModelTool<RunQueryInput> = {
    prepareInvocation() {
      return {
        invocationMessage: "Running read-only DuckDB query in DripView…",
      };
    },
    async invoke(options) {
      return toToolResult(await execRunQuery(context, options.input));
    },
  };

  return [
    vscode.lm.registerTool(TOOL_GET_ACTIVE_CONTEXT, getContextTool),
    vscode.lm.registerTool(TOOL_DISCOVER_SOURCES, discoverTool),
    vscode.lm.registerTool(TOOL_ATTACH_SOURCE, attachTool),
    vscode.lm.registerTool(TOOL_RUN_QUERY, runQueryTool),
  ];
}
