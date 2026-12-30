import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import type {
  AiAttachSourceInput,
  AiAttachSourceResult,
  AiTableContext,
} from "./aiTypes";
import {
  getRemoteConnectionSchema,
  listRemoteConnections,
  raceWithTimeout,
  resolveRemoteConnectionParams,
  unwrapDuckDbProvider,
} from "./connectionResolver";
import type { DataConnectionSummary, IDataProvider } from "./dataProvider";
import { stripDataExtension } from "./duckdbFormats";
import { promptRemoteDatasetUri } from "./remoteUrlPrompt";
import {
  ATTACHABLE_DATA_EXTENSIONS,
  DATABASE_FILE_EXTENSIONS,
  quoteTableRefForDialect,
  type SchemaInfo,
  type SqlDialect,
} from "./shared/types";

export interface SessionAttachHost {
  readonly provider: IDataProvider | null;
  readonly sourceUri: vscode.Uri;
  readonly attachedSourceAliases: Map<string, string>;
  ensureCachedSchema(): Promise<SchemaInfo>;
  refreshAttachedSchema(): Promise<SchemaInfo>;
  postError(message: string): Promise<void>;
}

export function buildAiTables(
  schema?: SchemaInfo | null,
  dialect: SqlDialect = "duckdb"
): AiTableContext[] {
  const tables = schema?.tables ?? [];
  return tables.map((t) => ({
    name: t.name,
    tableRef: quoteTableRefForDialect(t.name, tables, dialect),
    catalog: t.catalog,
    schema: t.schema,
    tableName: t.tableName,
    rowCount: t.rowCount,
    columns: t.columns,
  }));
}

export function resolveAttachPath(
  sourceUri: vscode.Uri,
  rawPath: string
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("File path is required.");
  }
  if (path.isAbsolute(trimmed)) {
    if (!fs.existsSync(trimmed)) {
      throw new Error(`File not found: ${trimmed}`);
    }
    return path.resolve(trimmed);
  }
  const candidates: string[] = [];
  if (sourceUri.scheme === "file") {
    candidates.push(path.dirname(sourceUri.fsPath));
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    candidates.push(folder.uri.fsPath);
  }
  for (const base of candidates) {
    const candidate = path.resolve(base, trimmed);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`File not found: ${trimmed}`);
}

export async function seedRemoteEstimatesForAlias(
  provider: IDataProvider | null,
  uri: string,
  alias: string
): Promise<void> {
  const duck = unwrapDuckDbProvider(provider);
  if (!duck) return;
  try {
    const remoteSchema = await raceWithTimeout(
      getRemoteConnectionSchema(uri),
      3000,
      "Remote row estimate lookup timed out"
    );
    if (!remoteSchema) return;
    const map = new Map<string, number>();
    for (const t of remoteSchema.tables) {
      if (t.rowCount >= 0) {
        map.set(`${alias}.${t.name}`, t.rowCount);
      }
    }
    if (map.size > 0) {
      duck.setRemoteRowEstimates(map);
    }
  } catch {
    // Best-effort estimate seeding
  }
}

function defaultDialogUri(sourceUri: vscode.Uri): vscode.Uri | undefined {
  if (sourceUri.scheme === "file") {
    return vscode.Uri.file(path.dirname(sourceUri.fsPath));
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

async function attachDataFileDialog(host: SessionAttachHost): Promise<void> {
  if (!host.provider) return;
  const files = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: defaultDialogUri(host.sourceUri),
    openLabel: "Attach Data File",
    filters: {
      "Data Files": [...ATTACHABLE_DATA_EXTENSIONS],
    },
  });
  if (!files || files.length === 0) return;
  const attachPath = files[0].fsPath;
  const alias = stripDataExtension(path.basename(attachPath));
  const actualAlias = await host.provider.attachFile(attachPath, alias);
  host.attachedSourceAliases.set(
    `file:${path.resolve(attachPath)}`,
    actualAlias
  );
  await host.refreshAttachedSchema();
}

async function attachLocalDatabaseDialog(
  host: SessionAttachHost
): Promise<void> {
  if (!host.provider) return;
  const files = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: defaultDialogUri(host.sourceUri),
    openLabel: "Attach Database",
    filters: {
      "Database Files": [...DATABASE_FILE_EXTENSIONS],
    },
  });
  if (!files || files.length === 0) return;
  const dbPath = files[0].fsPath;
  const alias = stripDataExtension(path.basename(dbPath));
  const actualAlias = await host.provider.attachDatabase(dbPath, alias);
  host.attachedSourceAliases.set(`file:${path.resolve(dbPath)}`, actualAlias);
  await host.refreshAttachedSchema();
}

async function attachRemoteConnection(
  host: SessionAttachHost,
  conn: DataConnectionSummary
): Promise<void> {
  if (!host.provider) return;
  const params = await resolveRemoteConnectionParams(conn.uri);
  if (!params) {
    throw new Error(`Database connection '${conn.name}' not found.`);
  }
  const alias = params.database || params.name;
  const actualAlias = await host.provider.attachRemoteDatabase(params, alias);
  host.attachedSourceAliases.set(`remote:${conn.uri}`, actualAlias);
  await seedRemoteEstimatesForAlias(host.provider, conn.uri, actualAlias);
  await host.refreshAttachedSchema();
}

export async function showAttachPicker(
  host: SessionAttachHost,
  opts: { includeDataFiles: boolean }
): Promise<void> {
  if (!host.provider) return;
  if (host.provider.engineKind === "native") {
    const msg =
      "Attaching files or databases requires DuckDB engine mode (unavailable in native database fallback).";
    await host.postError(msg);
    void vscode.window.showErrorMessage(msg);
    return;
  }

  try {
    const { hasProvider, addCommand, connections } =
      await listRemoteConnections();

    type AttachItem = vscode.QuickPickItem & {
      action?:
        | "dataFile"
        | "localDb"
        | "remoteUrl"
        | "remote"
        | "addRemote"
        | "installDripDb";
      conn?: DataConnectionSummary;
    };

    const items: AttachItem[] = [];
    if (opts.includeDataFiles) {
      items.push({
        label: "$(file-add) Attach Data File…",
        description:
          "CSV, TSV, Parquet, Vortex, Arrow, Excel (.xlsx), JSON, .gz/.zst",
        action: "dataFile",
      });
    }
    items.push({
      label: "$(database) Attach Local Database File…",
      description: ".duckdb, .ddb, .sqlite, .sqlite3, .db",
      action: "localDb",
    });
    if (typeof host.provider.attachRemoteUrl === "function") {
      items.push({
        label: "$(globe) Attach Remote Dataset / URL…",
        description: "hf://, s3://, gs://, https://, or MotherDuck (md:)",
        action: "remoteUrl",
      });
    }

    if (connections.length > 0 || hasProvider) {
      items.push({
        label: "Remote Databases (DripDB)",
        kind: vscode.QuickPickItemKind.Separator,
      });
    }
    for (const conn of connections) {
      items.push({
        label: `$(plug) ${conn.name}`,
        description: conn.detail,
        action: "remote",
        conn,
      });
    }
    if (hasProvider && addCommand) {
      items.push({
        label: "$(add) Add New Database Connection…",
        description:
          "Configure a new MySQL or PostgreSQL connection in DripDB and attach it",
        action: "addRemote",
      });
    } else if (!hasProvider) {
      items.push({
        label: "$(extensions) Install DripDB for MySQL / PostgreSQL…",
        description: "dripgrep.dripdb",
        action: "installDripDb",
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: opts.includeDataFiles
        ? "Attach Data File or Database"
        : "Attach Database to DripView",
      placeHolder: opts.includeDataFiles
        ? "Choose a data file, local database, or DripDB connection to attach"
        : "Choose a local database file or DripDB connection to attach",
    });
    if (!picked || !picked.action) return;

    switch (picked.action) {
      case "dataFile":
        await attachDataFileDialog(host);
        break;
      case "localDb":
        await attachLocalDatabaseDialog(host);
        break;
      case "remoteUrl": {
        if (!host.provider.attachRemoteUrl) break;
        const pickedRemote = await promptRemoteDatasetUri({
          title: "Attach Remote Dataset / URL",
          placeHolder:
            "Paste a custom URI or pick a public dataset to attach",
        });
        if (!pickedRemote) break;
        const actualAlias = await host.provider.attachRemoteUrl(
          pickedRemote.parsed.normalizedUri,
          pickedRemote.parsed.tableName,
          pickedRemote.motherDuckToken
        );
        host.attachedSourceAliases.set(
          `remote-url:${pickedRemote.parsed.normalizedUri}`,
          actualAlias
        );
        await host.refreshAttachedSchema();
        break;
      }
      case "remote":
        if (picked.conn) {
          await attachRemoteConnection(host, picked.conn);
        }
        break;
      case "addRemote": {
        if (!addCommand) break;
        const prevIds = new Set(connections.map((c) => c.id));
        const created = await vscode.commands.executeCommand<
          { id?: string } | undefined
        >(addCommand);
        const refreshed = await listRemoteConnections();
        const targetConn =
          (created?.id &&
            refreshed.connections.find((c) => c.id === created.id)) ||
          refreshed.connections.find((c) => !prevIds.has(c.id));
        if (targetConn) {
          await attachRemoteConnection(host, targetConn);
        }
        break;
      }
      case "installDripDb":
        await vscode.commands.executeCommand(
          "extension.open",
          "dripgrep.dripdb"
        );
        break;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    await host.postError(message);
    void vscode.window.showErrorMessage(`Attach failed: ${message}`);
  }
}

export async function performAiAttachSource(
  host: SessionAttachHost,
  input: AiAttachSourceInput
): Promise<AiAttachSourceResult> {
  if (!host.provider) {
    throw new Error("DripView session is not initialized yet.");
  }
  if (host.provider.engineKind !== "duckdb") {
    throw new Error(
      "Attaching files or databases requires DuckDB engine mode (unavailable in native database fallback)."
    );
  }
  const currentSchema = await host.ensureCachedSchema();
  const beforeNames = new Set(currentSchema.tables.map((t) => t.name));

  let attachedAlias: string;
  if (input.kind === "dataFile" || input.kind === "localDb") {
    if (!input.path?.trim()) {
      throw new Error(`'path' is required when attaching a ${input.kind}.`);
    }
    const resolvedPath = resolveAttachPath(host.sourceUri, input.path);
    const sourceKey = `file:${resolvedPath}`;
    const existingAlias = host.attachedSourceAliases.get(sourceKey);
    if (existingAlias) {
      return {
        attachedAlias: existingAlias,
        alreadyAttached: true,
        newTables: [],
        allTables: buildAiTables(currentSchema),
      };
    }
    const desiredAlias =
      input.alias?.trim() || stripDataExtension(path.basename(resolvedPath));
    attachedAlias =
      input.kind === "dataFile"
        ? await host.provider.attachFile(resolvedPath, desiredAlias)
        : await host.provider.attachDatabase(resolvedPath, desiredAlias);
    host.attachedSourceAliases.set(sourceKey, attachedAlias);
  } else if (input.kind === "remote") {
    const target = input.connection?.trim();
    if (!target) {
      throw new Error(
        "'connection' (name, id, or dripdb:// URI) is required when attaching a remote database."
      );
    }
    const { connections } = await listRemoteConnections();
    const targetLower = target.toLowerCase();
    const conn =
      connections.find((c) => c.uri === target || c.id === target) ??
      connections.find((c) => c.name.toLowerCase() === targetLower);
    if (!conn) {
      throw new Error(`DripDB connection '${target}' not found.`);
    }
    const sourceKey = `remote:${conn.uri}`;
    const existingAlias = host.attachedSourceAliases.get(sourceKey);
    if (existingAlias) {
      return {
        attachedAlias: existingAlias,
        alreadyAttached: true,
        newTables: [],
        allTables: buildAiTables(currentSchema),
      };
    }
    const params = await resolveRemoteConnectionParams(conn.uri);
    if (!params) {
      throw new Error(`DripDB connection '${conn.name}' could not be resolved.`);
    }
    const desiredAlias =
      input.alias?.trim() || params.database || params.name;
    attachedAlias = await host.provider.attachRemoteDatabase(
      params,
      desiredAlias
    );
    host.attachedSourceAliases.set(sourceKey, attachedAlias);
    await seedRemoteEstimatesForAlias(host.provider, conn.uri, attachedAlias);
  } else {
    throw new Error(`Unsupported attachment kind: ${String(input.kind)}`);
  }

  const updatedSchema = await host.refreshAttachedSchema();
  const allTables = buildAiTables(updatedSchema);
  const newTables = allTables.filter((t) => !beforeNames.has(t.name));
  return {
    attachedAlias,
    alreadyAttached: false,
    newTables,
    allTables,
  };
}
