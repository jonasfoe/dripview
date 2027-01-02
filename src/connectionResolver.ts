import * as vscode from "vscode";
import {
  createCredentialRequest,
  receiveConnectionParams,
} from "./credentialInbox";
export { receiveConnectionParams };
import type {
  CancellationTokenLike,
  DataConnectionProviderApiV1,
  DataConnectionSummary,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  IDataProvider,
  IQueryResult,
  RemoteConnectionParams,
  RemoteWhereFilter,
  RunQueryOptions,
} from "./dataProvider";
import {
  DuckDBTlsPolicyError,
  resolveDuckDBRemoteTlsConfig,
} from "./duckdbExtensions";
import { DuckDBProvider } from "./duckdbProvider";
import { materializeVirtualUri } from "./gitSupport";
import {
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
  redactRemoteDatasetUri,
} from "./remoteDatasetUri";
import {
  SCRATCHPAD_URI_SCHEME,
  formatScratchpadLabel,
} from "./scratchpadUri";
import { BorrowedSessionProvider } from "./sqlRunner/borrowedProvider";
import {
  SQL_COMPANION_URI_SCHEME,
  parseCompanionUri,
} from "./sqlRunner/companionUri";
import { RemoteDbProvider } from "./remoteDbProvider";
import {
  buildFallbackDiagramData,
  type ColumnFilter,
  type DiagramSchemaData,
  type SchemaInfo,
  type SortDir,
  type SqlDialect,
} from "./shared/types";

export const DATA_CONNECTION_PROVIDER_PROTOCOL_VERSION = 1 as const;

export function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  const safeMs = Math.max(50, Math.floor(timeoutMs));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, safeMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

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

async function findConnectionProviderApi(
  uri: string
): Promise<DataConnectionProviderApiV1 | null> {
  const parsed = vscode.Uri.parse(uri);
  const scheme = parsed.scheme.toLowerCase();
  const providers = discoverConnectionProviders(vscode.extensions.all);
  const match = providers.find((p) => p.schemes.includes(scheme));
  if (!match) {
    return null;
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
  return api;
}

async function resolveParamsWithApi(
  uri: string,
  api: DataConnectionProviderApiV1
): Promise<RemoteConnectionParams | null> {
  if (typeof api.deliverCredentials === "function") {
    const { requestId, promise, cancel } = createCredentialRequest(5000);
    try {
      const delivered = await api.deliverCredentials(
        uri,
        requestId,
        "dripgrep.dripview"
      );
      if (!delivered) {
        cancel();
        return null;
      }
      return await promise;
    } catch (err) {
      cancel();
      throw err;
    }
  }
  if (typeof api.getConnectionParams === "function") {
    return api.getConnectionParams(uri);
  }
  return null;
}

export async function resolveRemoteConnectionParams(
  uri: string
): Promise<RemoteConnectionParams | null> {
  const api = await findConnectionProviderApi(uri);
  if (!api) {
    const parsed = vscode.Uri.parse(uri);
    throw new Error(
      `No connection provider extension installed for '${parsed.scheme}://' URIs. Install DripDB (dripgrep.dripdb).`
    );
  }
  return resolveParamsWithApi(uri, api);
}

export async function getRemoteConnectionSchema(
  uri: string
): Promise<SchemaInfo | null> {
  const api = await findConnectionProviderApi(uri);
  if (!api) {
    return null;
  }
  return api.getSchema(uri);
}

export const resolveMysqlConnectionParams = resolveRemoteConnectionParams;

function fallbackSummaryFromUri(uri: vscode.Uri): DataConnectionSummary {
  const cleanPath = uri.path.replace(/^\/+/, "");
  const dialect =
    uri.authority?.toLowerCase() === "postgres" ? "postgres" : "mysql";
  return {
    id: cleanPath || uri.toString(),
    uri: uri.toString(),
    name: cleanPath || uri.toString(),
    detail: `${dialect} connection`,
    format: dialect,
  };
}

class AutoRemoteProvider implements IDataProvider {
  private active: IDataProvider;
  private fellBack = false;
  private _fallbackReason?: string;
  private readonly fallbackDialect: "mysql" | "postgres";

  constructor(
    private readonly uri: string,
    params: RemoteConnectionParams,
    private readonly summary: DataConnectionSummary,
    private readonly api: DataConnectionProviderApiV1,
    private readonly mode: "auto" | "duckdb" | "native"
  ) {
    this.fallbackDialect = params.dialect;
    this.active =
      mode === "native"
        ? new RemoteDbProvider(uri, summary, api)
        : DuckDBProvider.forRemote(
            params,
            () => resolveParamsWithApi(uri, api),
            async () => {
              const list = (await api.listConnections?.()) ?? [];
              return Boolean(list.find((c) => c.uri === uri)?.allowWrite);
            }
          );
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

  get dialect(): "mysql" | "postgres" | undefined {
    return this.active.dialect ?? this.fallbackDialect;
  }

  get canAttachFiles(): boolean {
    return this.active.canAttachFiles;
  }

  get fallbackReason(): string | undefined {
    return this._fallbackReason ?? this.active.fallbackReason;
  }

  private async runWithAutoFallback(
    op: (provider: IDataProvider) => Promise<void>
  ): Promise<void> {
    if (this.mode !== "auto" || this.fellBack) {
      await op(this.active);
      return;
    }

    try {
      await op(this.active);
    } catch (err: unknown) {
      if (err instanceof DuckDBTlsPolicyError && !err.allowNativeFallback) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      this.active.dispose();
      this.fellBack = true;
      this._fallbackReason = reason;
      this.active = new RemoteDbProvider(this.uri, this.summary, this.api, reason);
      await this.active.connect();
    }
  }

  async connect(): Promise<void> {
    await this.runWithAutoFallback((provider) => provider.connect());
  }

  async reconnect(): Promise<void> {
    await this.runWithAutoFallback((provider) => provider.reconnect());
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    const schema = await this.active.getSchema(opts);
    if (this.active instanceof DuckDBProvider) {
      try {
        const remoteSchema = await raceWithTimeout(
          this.api.getSchema(this.uri),
          3000,
          "Remote row estimate lookup timed out"
        );
        const estMap = new Map<string, number>();
        const infoByName = new Map(remoteSchema.tables.map((t) => [t.name, t]));
        for (const t of remoteSchema.tables) {
          if (t.rowCount >= 0) {
            estMap.set(t.name, t.rowCount);
          }
        }
        if (estMap.size > 0) {
          this.active.setRemoteRowEstimates(estMap);
        }
        return {
          tables: schema.tables.map((tbl) => {
            if (tbl.catalog === "memory" || tbl.catalog === "temp") {
              return tbl;
            }
            const match = infoByName.get(tbl.name);
            if (!match) return tbl;
            if (tbl.rowCount >= 0 && !tbl.rowCountEstimated) {
              return tbl;
            }
            return {
              ...tbl,
              rowCount: match.rowCount,
              rowCountEstimated: match.rowCountEstimated ?? true,
            };
          }),
        };
      } catch {
        // Best-effort estimate enrichment; DuckDB schema still succeeds cleanly.
      }
    }
    return schema;
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize?: number,
    isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
  ): Promise<IQueryResult> {
    return this.active.getTableData(
      table,
      page,
      sortCol,
      sortDirection,
      where,
      pageSize,
      isStale,
      filters
    );
  }

  async countTableRows(table: string): Promise<number> {
    if (
      this.active instanceof DuckDBProvider &&
      typeof this.api.countTableRows === "function" &&
      !table.includes(".")
    ) {
      try {
        const count = await this.api.countTableRows(this.uri, table);
        this.active.setExactRowCount(table, count);
        return count;
      } catch {
        // Fallback to DuckDB provider count if native helper fails or table is local/memory
      }
    }
    if (this.active.countTableRows) {
      return this.active.countTableRows(table);
    }
    throw new Error("countTableRows is not supported by the active provider.");
  }

  async describeTable(table: string): Promise<IQueryResult> {
    if (this.active.describeTable) {
      return this.active.describeTable(table);
    }
    throw new Error("describeTable is only implemented in native engine mode.");
  }

  async runQuery(
    sql: string,
    maxRows?: number,
    opts?: RunQueryOptions
  ): Promise<IQueryResult> {
    return this.active.runQuery(sql, maxRows, opts);
  }

  async executeUserSql(
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    if (this.active.executeUserSql) {
      return this.active.executeUserSql(sql, opts, token);
    }
    const res = await this.active.runQuery(sql, opts.maxRows);
    return {
      entries: [
        {
          kind: "rows",
          columns: res.columns,
          rows: res.rows,
          totalRows: res.totalRows,
          ...(res.truncated ? { truncated: true } : {}),
          timeMs: res.timeMs,
        },
      ],
      totalTimeMs: res.timeMs,
    };
  }

  async attachFile(filePath: string, alias: string): Promise<string> {
    return this.active.attachFile(filePath, alias);
  }

  async attachDatabase(filePath: string, alias: string): Promise<string> {
    return this.active.attachDatabase(filePath, alias);
  }

  async attachRemoteDatabase(
    params: RemoteConnectionParams,
    alias: string
  ): Promise<string> {
    return this.active.attachRemoteDatabase(params, alias);
  }

  async getDiagramMetadata(schema: SchemaInfo): Promise<DiagramSchemaData> {
    if (typeof this.active.getDiagramMetadata === "function") {
      return this.active.getDiagramMetadata(schema);
    }
    return buildFallbackDiagramData(schema);
  }

  getDuckDbProvider(): DuckDBProvider | null {
    return this.active instanceof DuckDBProvider ? this.active : null;
  }

  interrupt(): void {
    this.active.interrupt?.();
  }

  getDatasetState() {
    return this.active.getDatasetState?.();
  }

  async selectDatasetSnapshot(snapshotId: string | null): Promise<void> {
    if (this.active.selectDatasetSnapshot) {
      await this.active.selectDatasetSnapshot(snapshotId);
    }
  }

  resolveDeepLinkTable(
    target: Parameters<NonNullable<IDataProvider["resolveDeepLinkTable"]>>[0],
    tableNames: readonly string[]
  ): string | undefined {
    return this.active.resolveDeepLinkTable?.(target, tableNames);
  }

  async attachRemoteUrl(
    rawUri: string,
    alias?: string,
    motherDuckToken?: string
  ): Promise<string> {
    if (!this.active.attachRemoteUrl) {
      throw new Error(
        "Attaching remote URLs is only supported in DuckDB engine mode."
      );
    }
    return this.active.attachRemoteUrl(rawUri, alias, motherDuckToken);
  }

  dispose(): void {
    this.active.dispose();
  }
}

export function unwrapDuckDbProvider(
  provider: IDataProvider | null | undefined
): DuckDBProvider | null {
  if (!provider) return null;
  if (provider instanceof DuckDBProvider) return provider;
  if (provider instanceof AutoRemoteProvider) {
    return provider.getDuckDbProvider();
  }
  return null;
}

export interface RemoteEngineInspection {
  engineKind: "duckdb" | "native";
  sqlDialect: SqlDialect;
  isRemote: boolean;
  remoteDialect?: "mysql" | "postgres";
  canSwitchEngine: boolean;
  switchTarget?: "duckdb" | "native";
  switchBlockedReason?: string;
  fallbackReason?: string;
}

export async function inspectRemoteEngineSwitch(
  uri: vscode.Uri,
  activeProvider: IDataProvider
): Promise<RemoteEngineInspection> {
  const isRemote = uri.scheme === "dripdb" || Boolean(activeProvider.dialect);
  const engineKind = activeProvider.engineKind;
  const remoteDialect =
    activeProvider.dialect ??
    (uri.authority?.toLowerCase() === "postgres" ? "postgres" : "mysql");
  const sqlDialect: SqlDialect =
    engineKind === "native" ? remoteDialect : "duckdb";

  if (!isRemote) {
    return {
      engineKind,
      sqlDialect: "duckdb",
      isRemote: false,
      canSwitchEngine: false,
    };
  }

  if (engineKind === "duckdb") {
    return {
      engineKind,
      sqlDialect,
      isRemote: true,
      remoteDialect,
      canSwitchEngine: true,
      switchTarget: "native",
    };
  }

  let switchBlockedReason: string | undefined;
  try {
    const uriStr = uri.toString();
    const api = await findConnectionProviderApi(uriStr);
    if (!api) {
      switchBlockedReason =
        "DripDB connection provider extension is unavailable.";
    } else {
      const params = await resolveParamsWithApi(uriStr, api);
      if (!params) {
        switchBlockedReason =
          "Unable to obtain database credentials for DuckDB ATTACH (check dripgrepDb.trustedCredentialExtensions).";
      } else {
        const tls = resolveDuckDBRemoteTlsConfig(params);
        if (!tls.supported) {
          switchBlockedReason = tls.reason;
        }
      }
    }
  } catch (err: unknown) {
    switchBlockedReason = err instanceof Error ? err.message : String(err);
  }

  return {
    engineKind,
    sqlDialect,
    isRemote: true,
    remoteDialect,
    canSwitchEngine: !switchBlockedReason,
    switchTarget: "duckdb",
    ...(switchBlockedReason ? { switchBlockedReason } : {}),
    ...(activeProvider.fallbackReason
      ? { fallbackReason: activeProvider.fallbackReason }
      : {}),
  };
}

const transientMotherDuckTokens = new Map<string, string>();
const rawRemoteDatasetUris = new Map<string, string>();

export function registerRawRemoteDatasetUri(
  vscodeUriKey: string,
  normalizedUri: string
): void {
  if (vscodeUriKey && normalizedUri) {
    rawRemoteDatasetUris.set(vscodeUriKey, normalizedUri);
  }
}

export function resolveRawRemoteDatasetUri(uri: vscode.Uri): string {
  return rawRemoteDatasetUris.get(uri.toString()) ?? uri.toString(false);
}

export function setTransientMotherDuckToken(
  normalizedUri: string,
  token: string
): void {
  if (token.trim()) {
    transientMotherDuckTokens.set(normalizedUri, token.trim());
  }
}

export function consumeTransientMotherDuckToken(
  normalizedUri: string
): string | undefined {
  const token = transientMotherDuckTokens.get(normalizedUri);
  transientMotherDuckTokens.delete(normalizedUri);
  return token;
}

export async function createProviderForUri(
  uri: vscode.Uri,
  opts?: {
    engineOverride?: "duckdb" | "native";
    fileSearchPaths?: readonly string[];
  }
): Promise<IDataProvider> {
  if (uri.scheme === "file") {
    return new DuckDBProvider(uri.fsPath, undefined, undefined, {
      fileSearchPaths: opts?.fileSearchPaths,
    });
  }

  if (uri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME) {
    const parsed = parseCompanionUri(uri);
    if (!parsed) {
      throw new Error(`Invalid DripView SQL companion URI: ${uri.toString()}`);
    }
    if (parsed.kind === "file") {
      return new DuckDBProvider(parsed.fsPath, undefined, undefined, {
        sourceLabel: parsed.label,
        sourceTooltip: parsed.fsPath,
        fileSearchPaths: opts?.fileSearchPaths,
      });
    }
    if (parsed.kind === "tab") {
      return new BorrowedSessionProvider(parsed.sessionKey, parsed.label);
    }
    return createProviderForUri(vscode.Uri.parse(parsed.dripDbUri), {
      engineOverride: opts?.engineOverride ?? parsed.engine,
      fileSearchPaths: opts?.fileSearchPaths,
    });
  }

  if (uri.scheme.toLowerCase() === "git") {
    const mat = await materializeVirtualUri(uri);
    return new DuckDBProvider(mat.filePath, undefined, undefined, {
      sourceLabel: mat.label,
      sourceTooltip: mat.tooltip,
      gitContext: mat.gitContext,
      onReconnect: mat.onReconnect,
      onDispose: mat.cleanup,
    });
  }

  const rawRemoteCandidate = resolveRawRemoteDatasetUri(uri);
  const uriStr = uri.toString(true);
  if (uri.scheme.toLowerCase() === SCRATCHPAD_URI_SCHEME) {
    const label = formatScratchpadLabel(uri);
    return new DuckDBProvider(uriStr, undefined, undefined, {
      sourceLabel: label,
      sourceTooltip: `${label} (in-memory DuckDB)`,
      fileSearchPaths: opts?.fileSearchPaths,
    });
  }
  if (isRemoteDatasetUri(rawRemoteCandidate)) {
    const parsed = parseRemoteDatasetUri(rawRemoteCandidate);
    const motherDuckToken = consumeTransientMotherDuckToken(parsed.normalizedUri);
    return new DuckDBProvider(parsed.normalizedUri, undefined, undefined, {
      sourceLabel: parsed.displayLabel,
      sourceTooltip: redactRemoteDatasetUri(parsed.normalizedUri),
      motherDuckToken,
    });
  }

  const api = await findConnectionProviderApi(uriStr);
  if (!api) {
    if (uri.scheme.toLowerCase() === "dripdb") {
      throw new Error(
        `No connection provider extension installed for '${uri.scheme}://' URIs. Install DripDB (dripgrep.dripdb).`
      );
    }
    const mat = await materializeVirtualUri(uri);
    return new DuckDBProvider(mat.filePath, undefined, undefined, {
      sourceLabel: mat.label,
      sourceTooltip: mat.tooltip,
      gitContext: mat.gitContext,
      onReconnect: mat.onReconnect,
      onDispose: mat.cleanup,
    });
  }

  const list = (await api.listConnections?.()) ?? [];
  const summary =
    list.find((c) => c.uri === uriStr) ?? fallbackSummaryFromUri(uri);

  const configuredMode = vscode.workspace
    .getConfiguration("dripview")
    .get<"auto" | "duckdb" | "native">("remoteEngine", "auto");
  const engineMode = opts?.engineOverride ?? configuredMode;

  if (engineMode === "native") {
    const reason = opts?.engineOverride
      ? "Switched to native mode."
      : "Configured to use native driver (dripview.remoteEngine = 'native').";
    return new RemoteDbProvider(uriStr, summary, api, reason);
  }

  const params = await resolveParamsWithApi(uriStr, api);
  if (!params) {
    if (engineMode === "duckdb") {
      throw new Error(
        "Unable to obtain database credentials for DuckDB ATTACH (check dripgrepDb.trustedCredentialExtensions or switch dripview.remoteEngine to 'native')."
      );
    }
    return new RemoteDbProvider(
      uriStr,
      summary,
      api,
      "Unable to obtain database credentials for DuckDB ATTACH."
    );
  }

  const tls = resolveDuckDBRemoteTlsConfig(params);
  if (!tls.supported) {
    if (!tls.allowNativeFallback || engineMode === "duckdb") {
      throw new DuckDBTlsPolicyError(tls.reason, tls.allowNativeFallback);
    }
    return new RemoteDbProvider(uriStr, summary, api, tls.reason);
  }

  return new AutoRemoteProvider(uriStr, params, summary, api, engineMode);
}
