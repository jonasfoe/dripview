import * as vscode from "vscode";
import type {
  DataConnectionProviderApiV1,
  DataConnectionSummary,
  IDataProvider,
  IQueryResult,
  MysqlConnectionParams,
} from "./dataProvider";
import { DuckDBProvider } from "./duckdbProvider";
import { RemoteDbProvider } from "./remoteDbProvider";
import type { SchemaInfo, SortDir } from "./shared/types";

export const DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION = 1 as const;

export interface ConnectionProviderRegistration {
  extensionId: string;
  schemes: string[];
  addCommand?: string;
}

export function discoverConnectionProviders(
  extensions: ReadonlyArray<{ id: string; packageJSON?: unknown }>
): ConnectionProviderRegistration[] {
  const providers: ConnectionProviderRegistration[] = [];

  for (const ext of extensions) {
    const pkg = ext.packageJSON;
    if (!pkg || typeof pkg !== "object") continue;

    const raw = (pkg as Record<string, unknown>).dataConnectionProvider;
    if (!raw || typeof raw !== "object") continue;

    const decl = raw as Record<string, unknown>;
    if (decl.version !== DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION) continue;
    if (!Array.isArray(decl.schemes)) continue;

    const schemes = decl.schemes
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim().toLowerCase());
    if (schemes.length === 0) continue;

    const rawSearch = (pkg as Record<string, unknown>).dataSearchSource;
    const addCommand =
      rawSearch &&
      typeof rawSearch === "object" &&
      typeof (rawSearch as Record<string, unknown>).addCommand === "string" &&
      ((rawSearch as Record<string, unknown>).addCommand as string).trim().length > 0
        ? ((rawSearch as Record<string, unknown>).addCommand as string).trim()
        : undefined;

    providers.push({
      extensionId: ext.id,
      schemes,
      addCommand,
    });
  }

  return providers;
}

export async function listRemoteConnections(): Promise<{
  hasProvider: boolean;
  addCommand?: string;
  connections: DataConnectionSummary[];
}> {
  const providers = discoverConnectionProviders(vscode.extensions.all);
  if (providers.length === 0) {
    return { hasProvider: false, connections: [] };
  }
  const connections: DataConnectionSummary[] = [];
  let addCommand: string | undefined;
  for (const p of providers) {
    if (!addCommand && p.addCommand) {
      addCommand = p.addCommand;
    }
    const ext = vscode.extensions.getExtension<DataConnectionProviderApiV1>(
      p.extensionId
    );
    if (!ext) continue;
    try {
      const api = ext.isActive ? ext.exports : await ext.activate();
      if (
        api &&
        api.version === DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION &&
        typeof api.listConnections === "function"
      ) {
        const list = await api.listConnections();
        connections.push(...list);
      }
    } catch {
      // Ignore provider activation/listing errors so local DB options remain usable.
    }
  }
  return { hasProvider: true, addCommand, connections };
}

export async function resolveMysqlConnectionParams(
  uri: string
): Promise<MysqlConnectionParams | null> {
  const parsed = vscode.Uri.parse(uri);
  const scheme = parsed.scheme.toLowerCase();
  const providers = discoverConnectionProviders(vscode.extensions.all);
  const match = providers.find((p) => p.schemes.includes(scheme));
  if (!match) {
    throw new Error(
      `No connection provider extension installed for '${parsed.scheme}://' URIs. Install DripDB (dripgrep.dripdb).`
    );
  }
  const ext = vscode.extensions.getExtension<DataConnectionProviderApiV1>(
    match.extensionId
  );
  if (!ext) {
    throw new Error(`Extension '${match.extensionId}' is not available.`);
  }
  const api = ext.isActive ? ext.exports : await ext.activate();
  if (!api || api.version !== DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION) {
    throw new Error(
      `Extension '${match.extensionId}' does not expose dataConnectionProvider v1.`
    );
  }
  return api.getConnectionParams(uri);
}

class AutoRemoteProvider implements IDataProvider {
  private active: IDataProvider;
  private fellBack = false;

  constructor(
    private readonly uri: string,
    private readonly params: MysqlConnectionParams,
    private readonly api: DataConnectionProviderApiV1,
    private readonly mode: "auto" | "duckdb" | "native"
  ) {
    this.active =
      mode === "native"
        ? new RemoteDbProvider(uri, params, api)
        : DuckDBProvider.forMysql(params);
  }

  get sourceLabel(): string {
    return this.active.sourceLabel;
  }

  get sourceTooltip(): string {
    return this.active.sourceTooltip;
  }

  get engineKind(): "duckdb" | "native" {
    return this.active.engineKind;
  }

  get canAttachFiles(): boolean {
    return this.active.canAttachFiles;
  }

  async connect(): Promise<void> {
    if (this.mode !== "auto" || this.fellBack) {
      await this.active.connect();
      return;
    }

    try {
      await this.active.connect();
    } catch {
      this.active.dispose();
      this.fellBack = true;
      this.active = new RemoteDbProvider(this.uri, this.params, this.api);
      await this.active.connect();
    }
  }

  async reconnect(): Promise<void> {
    await this.active.reconnect();
  }

  async getSchema(): Promise<SchemaInfo> {
    return this.active.getSchema();
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir
  ): Promise<IQueryResult> {
    return this.active.getTableData(table, page, sortCol, sortDirection);
  }

  async runQuery(sql: string, maxRows?: number): Promise<IQueryResult> {
    return this.active.runQuery(sql, maxRows);
  }

  async attachFile(filePath: string, alias: string): Promise<void> {
    return this.active.attachFile(filePath, alias);
  }

  async attachDatabase(filePath: string, alias: string): Promise<void> {
    return this.active.attachDatabase(filePath, alias);
  }

  async attachRemoteDatabase(
    params: MysqlConnectionParams,
    alias: string
  ): Promise<void> {
    return this.active.attachRemoteDatabase(params, alias);
  }

  dispose(): void {
    this.active.dispose();
  }
}

export async function createProviderForUri(
  uri: vscode.Uri
): Promise<IDataProvider> {
  if (uri.scheme === "file") {
    return new DuckDBProvider(uri.fsPath);
  }

  const providers = discoverConnectionProviders(vscode.extensions.all);
  const scheme = uri.scheme.toLowerCase();
  const match = providers.find((p) => p.schemes.includes(scheme));
  if (!match) {
    throw new Error(
      `No connection provider extension installed for '${uri.scheme}://' URIs. Install DripDB (dripgrep.dripdb).`
    );
  }

  const ext = vscode.extensions.getExtension<DataConnectionProviderApiV1>(
    match.extensionId
  );
  if (!ext) {
    throw new Error(`Extension '${match.extensionId}' is not available.`);
  }

  const api = ext.isActive ? ext.exports : await ext.activate();
  if (!api || api.version !== DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION) {
    throw new Error(
      `Extension '${match.extensionId}' does not expose dataConnectionProvider v1.`
    );
  }

  const params = await api.getConnectionParams(uri.toString());
  if (!params) {
    throw new Error(`Database connection not found for ${uri.toString()}.`);
  }

  const engineMode = vscode.workspace
    .getConfiguration("dripview")
    .get<"auto" | "duckdb" | "native">("remoteEngine", "auto");

  return new AutoRemoteProvider(uri.toString(), params, api, engineMode);
}
