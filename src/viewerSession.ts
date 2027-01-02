import * as path from "path";
import * as vscode from "vscode";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import { validateReadOnlySql } from "./aiSqlGuard";
import type {
  AiAttachSourceInput,
  AiAttachSourceResult,
  AiRunQueryResult,
  AiSessionContext,
} from "./aiTypes";
import { computeTableColumnSparklines } from "./columnSparklines";
import { computeTableColumnSummary } from "./columnSummary";
import {
  createProviderForUri,
  inspectRemoteEngineSwitch,
  unwrapDuckDbProvider,
} from "./connectionResolver";
import { CoreViewerSession, type CoreSessionHost } from "./coreViewerSession";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormats";
import { DuckDBProvider } from "./duckdbProvider";
import { formatVirtualDisplayLabel } from "./gitSupport";
import { isRemoteDatasetUri } from "./remoteDatasetUri";
import { quoteRemoteTable } from "./remoteDbProvider";
import {
  buildWrappedQuerySql,
  buildWrappedSortedSql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
} from "./resultState";
import { ResultStore } from "./resultStore";
import {
  SCRATCHPAD_URI_SCHEME,
  formatScratchpadLabel,
  isSchemaMutatingSql,
} from "./scratchpadUri";
import {
  buildAiTables,
  performAiAttachSource,
  showAttachPicker,
  type SessionAttachHost,
} from "./sessionAttach";
import {
  SessionDiffController,
  canDropDuckDbDiffCache,
  type GitDiffSessionConfig,
  type SessionDiffHost,
} from "./sessionDiff";
import { exportSqlToFile, truncateAiPreviewRows } from "./sessionExport";
import {
  sessionRegistry,
  type CompanionModeState,
  type SessionUriLike,
} from "./sessionRegistry";
import {
  SQL_COMPANION_URI_SCHEME,
  formatCompanionTabLabel,
  parseCompanionUri,
} from "./sqlRunner/companionUri";
import {
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildWhereClauseSql,
  decodeImageDataUrl,
  extractHighlightSearch,
  imageMimeLabel,
  imageMimeToExt,
  normalizeMaxAutoColWidth,
  normalizePageSize,
  resolveSchemaTargetMode,
  runDuckDbChartQuery,
  type ColumnFilter,
  type CompanionModeMsg,
  type DatasetStateMsg,
  type DeepLinkTarget,
  type EngineStateMsg,
  type ExtensionMessage,
  type GitContextMsg,
  type HighlightSearch,
  type ResultTabsMsg,
  type SchemaInfo,
  type SettingsUpdatedMsg,
  type SortDir,
  type SqlDialect,
  type StatusResultMsg,
  type ViewerSettings,
} from "./shared/types";
import { getViewerHtml } from "./viewerHtml";

export type { GitDiffSessionConfig };

type SessionInitState =
  | { kind: "idle" }
  | { kind: "initializing"; gen: number }
  | { kind: "ready"; gen: number; schema: SchemaInfo }
  | { kind: "error"; gen: number; message: string };

export { getViewerHtml };
export { computeTableColumnSparklines };
export { computeTableColumnSummary };
export {
  buildWrappedQuerySql,
  buildWrappedSortedSql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
};

const HISTORY_KEY = "dripview.queryHistory";
const MAX_HISTORY = 50;

let cachedHasAiChatPromise: Promise<boolean> | null = null;

function detectHasAiChat(): Promise<boolean> {
  if (!cachedHasAiChatPromise) {
    cachedHasAiChatPromise = (async () => {
      if (typeof vscode.lm?.registerTool !== "function") {
        return false;
      }
      try {
        const commands = await vscode.commands.getCommands(true);
        return commands.includes("workbench.action.chat.open");
      } catch {
        return false;
      }
    })();
  }
  return cachedHasAiChatPromise;
}

interface ComputedTargetResult {
  result: IQueryResult;
  source: ActiveResultSource;
  page?: number;
  highlightRow?: number;
  highlightColumn?: string;
  highlightFieldPath?: string;
  highlightSearch?: HighlightSearch;
  executedSql?: string;
  lazySchemaTable?: string;
}

type PrefetchedTargetOutcome =
  | { ok: true; computed: ComputedTargetResult | null }
  | { ok: false; error: unknown };

interface PrefetchedInitialState {
  gen: number;
  settled: boolean;
  outcome: PrefetchedTargetOutcome | null;
  promise: Promise<PrefetchedTargetOutcome>;
}

export interface DripViewSessionOptions {
  engineOverride?: "duckdb" | "native";
  fileSearchPaths?: readonly string[];
  companion?: CompanionModeState;
  isCustomEditor?: boolean;
}

export class DripViewSession implements vscode.Disposable {
  private provider: IDataProvider | null = null;
  private readonly disposables: vscode.Disposable[] = [];
  private initState: SessionInitState = { kind: "idle" };
  private webviewReady = false;
  private initialStateSent = false;
  private pendingTarget: DeepLinkTarget | undefined;
  private prefetchedInitial: PrefetchedInitialState | null = null;
  private hasSentInitialTable = false;
  private disposed = false;
  private engineOverride?: "duckdb" | "native";
  private fileSearchPaths?: readonly string[];
  private companionState: CompanionModeState | null = null;
  private readonly isCustomEditor: boolean;
  private readonly resultStore = new ResultStore();
  private activeResultEntryId: number | null = null;
  private nextPendingResultId = -1;
  private lastResultTabsSig: string | null = null;
  private activeUserSqlCancel: vscode.CancellationTokenSource | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly attachedSourceAliases = new Map<string, string>();
  private readonly diffCtrl: SessionDiffController = new SessionDiffController(
    this.getDiffHost()
  );
  private readonly core: CoreViewerSession = new CoreViewerSession(
    this.getCoreHost()
  );

  private get cachedSchema(): SchemaInfo | null {
    return this.initState.kind === "ready" ? this.initState.schema : null;
  }

  private set cachedSchema(schema: SchemaInfo | null) {
    if (schema) {
      this.initState = {
        kind: "ready",
        gen:
          this.initState.kind === "ready"
            ? this.initState.gen
            : this.core.getNavGen(),
        schema,
      };
    } else if (this.initState.kind === "ready") {
      this.initState = { kind: "idle" };
    }
  }

  private getDiffHost(): SessionDiffHost {
    const session = this;
    return {
      get provider() {
        return session.provider;
      },
      get cachedSchema() {
        return session.cachedSchema;
      },
      get pageSize() {
        return session.core.currentPageSize;
      },
      setPageSize: (pageSize: number) => {
        session.core.currentPageSize = pageSize;
      },
      ensureCachedSchema: async () => {
        if (!session.provider) {
          throw new Error("DripView session is not initialized yet.");
        }
        if (!session.cachedSchema) {
          session.cachedSchema = await session.provider.getSchema({
            lazyCounts: true,
          });
        }
        return session.cachedSchema;
      },
      ensureDuckDbEngine: (actionLabel: string) =>
        session.ensureDuckDbEngineForAction(actionLabel),
      collectActiveDatasetRows: (limit: number) =>
        session.core.collectActiveDatasetRows(limit),
      getActiveResultId: () => session.core.activeResult?.id ?? null,
      getMaxQueryRows: () => session.getMaxQueryRows(),
      postMessage: async (msg) => {
        await session.webview.postMessage(msg);
      },
      canDropDiffCache: (provider) => canDropDuckDbDiffCache(provider),
      pickCompareTable: async (sourceTable, candidates) => {
        const picked = await vscode.window.showQuickPick(
          candidates.map((t) => ({
            label: t.name,
            description:
              t.rowCount >= 0
                ? `${t.rowCount.toLocaleString()} rows · ${t.colCount} cols`
                : `${t.colCount} cols`,
          })),
          {
            title: `Compare "${sourceTable}" with…`,
            placeHolder: "Select the target table to compare against",
          }
        );
        return picked?.label;
      },
      notifyInfo: (message) => {
        void vscode.window.showInformationMessage(message);
      },
      getResultStoreProvider: () =>
        session.disposed ? null : session.resultStore.asDiffProvider(),
      getActiveMaterializedRel: () => {
        if (session.activeResultEntryId === null) return null;
        const entry = session.resultStore.getEntry(session.activeResultEntryId);
        if (!entry || entry.columns.length === 0) return null;
        return {
          entryId: entry.id,
          rel: entry.qualifiedRef,
          label: entry.label,
          truncated: entry.truncated,
        };
      },
      getMaterializedRelById: (entryId) => {
        const entry = session.resultStore.getEntry(entryId);
        if (!entry || entry.columns.length === 0) return null;
        return {
          entryId: entry.id,
          rel: entry.qualifiedRef,
          label: entry.label,
          truncated: entry.truncated,
        };
      },
      markSnapshotEntry: async (entryId) => {
        await session.resultStore.markSnapshot(entryId);
        await session.postResultTabsState();
      },
    };
  }

  private getCoreHost(): CoreSessionHost {
    const session = this;
    return {
      get provider() {
        return session.provider;
      },
      get disposed() {
        return session.disposed;
      },
      get cachedSchema() {
        return session.cachedSchema;
      },
      setCachedSchema: (schema) => {
        session.cachedSchema = schema;
      },
      getMaxQueryRows: () => session.getMaxQueryRows(),
      getSqlDialect: () => session.getSqlDialect(),
      quoteTable: (table) =>
        session.provider?.engineKind === "native"
          ? quoteRemoteTable(table, session.provider.dialect ?? "mysql")
          : quoteTableRef(table, session.cachedSchema?.tables),
      isRemoteSource: () => {
        const duckSpark = unwrapDuckDbProvider(session.provider);
        const isRemoteDataset =
          isRemoteDatasetUri(session.sourceUri.toString()) ||
          Boolean(duckSpark && isRemoteDatasetUri(duckSpark.filePath));
        return (
          !session.provider ||
          session.provider.dialect !== undefined ||
          isRemoteDataset
        );
      },
      getSparklinesAutoPaused: (source, pageRowCount, totalRows, hasMore) =>
        session.getSparklinesAutoPaused(
          source,
          pageRowCount,
          totalRows,
          hasMore
        ),
      postMessage: async (msg) => {
        await session.webview.postMessage(msg);
      },
      writeClipboard: async (text) => {
        await vscode.env.clipboard.writeText(text);
      },
      getHistory: () =>
        session.context.globalState.get<string[]>(HISTORY_KEY, []),
      addToHistory: (sql) => session.addToHistory(sql),
      ensureDuckDbEngine: (actionLabel) =>
        session.ensureDuckDbEngineForAction(actionLabel),
      onAfterSelectTable: (table, result) =>
        session.maybeUpdateLazySchema(table, result),
      onAfterPostQueryResult: ({ result, source, resultId, navGen }) => {
        if (
          source.kind === "table" &&
          result.totalRowsEstimated &&
          result.hasMore &&
          !session.isRemoteSession()
        ) {
          void session.runBackgroundRowCount(
            source.table,
            resultId,
            source.filters,
            navGen
          );
        }
      },
      onTableResultPosted: async () => {
        if (session.activeResultEntryId !== null) {
          session.activeResultEntryId = null;
          await session.postResultTabsState();
        }
      },
      onMaterializeQueryResult: async ({
        resultId,
        result,
        storedRows,
        truncated,
        source,
        executedSql,
        preserveTabId,
      }) => {
        if (session.disposed) return;
        if (preserveTabId !== undefined) {
          const existing = session.resultStore.getEntry(preserveTabId);
          if (existing) {
            existing.resultId = resultId;
            session.activeResultEntryId = existing.id;
            await session.postResultTabsState();
            return;
          }
        }
        if (result.columns.length === 0) {
          session.activeResultEntryId = null;
          await session.postResultTabsState();
          return;
        }
        const entry = await session.resultStore.materializeResult({
          resultId,
          result: { ...result, rows: storedRows, truncated },
          sql:
            executedSql ??
            (source.kind === "query" ? source.baseSql : undefined),
          replaceUnpinned: true,
          activeEntryId: session.activeResultEntryId,
        });
        entry.filters = source.filters?.length ? [...source.filters] : undefined;
        entry.sortColumn = source.sortColumn;
        entry.sortDir = source.sortDir;
        result.columns = entry.columns;
        session.activeResultEntryId = entry.id;
        await session.postResultTabsState();
      },
      isResultBackedByStore: (resultId) => {
        const entry = session.resultStore.getEntryByResultId(resultId);
        return Boolean(entry && entry.columns.length > 0);
      },
      isEditInSqlDisabled: (resultId) => {
        if (session.provider?.engineKind !== "native") return false;
        const entry = session.resultStore.getEntryByResultId(resultId);
        return Boolean(entry && entry.columns.length > 0);
      },
      filterResultStoreQuery: async (resultId, filters, sortColumn, sortDir) => {
        const entry = session.resultStore.getEntryByResultId(resultId);
        if (!entry || entry.columns.length === 0) return null;
        if (
          session.provider?.engineKind === "duckdb" &&
          entry.cellImages &&
          entry.cellImages.size > 0
        ) {
          return null;
        }
        entry.filters = filters?.length ? [...filters] : undefined;
        entry.sortColumn = sortColumn;
        entry.sortDir = sortDir;
        return session.resultStore.queryEntry(entry.id, {
          filters,
          sortColumn,
          sortDir,
          maxRows: session.getMaxQueryRows(),
        });
      },
      runResultStoreChartQuery: async (resultId, request, isStale) => {
        if (session.provider?.engineKind !== "native") return null;
        const entry = session.resultStore.getEntryByResultId(resultId);
        if (!entry || entry.columns.length === 0) return null;
        const baseSql = session.resultStore.buildChartBaseSql(entry.id);
        if (!baseSql) return null;
        const mappedFilters = entry.filters?.map((f) => {
          const idx = entry.columns.findIndex((c) => c.name === f.column);
          return idx === -1
            ? f
            : { ...f, column: entry.internalColNames[idx] };
        });
        const uniqueCols = entry.columns.map((c, idx) => ({
          ...c,
          name: entry.internalColNames[idx],
        }));
        const uniqueReq = (() => {
          const mapName = (name?: string) => {
            if (!name) return name;
            const idx = entry.columns.findIndex((c) => c.name === name);
            return idx === -1 ? name : entry.internalColNames[idx];
          };
          return {
            ...request,
            xCol: mapName(request.xCol)!,
            yCol: mapName(request.yCol),
            groupCol: mapName(request.groupCol),
          };
        })();
        return runDuckDbChartQuery({
          runner: (sql, maxRows) => session.resultStore.runQuery(sql, maxRows),
          source: {
            kind: "query",
            baseSql,
            filters: mappedFilters,
          },
          columns: uniqueCols,
          request: uniqueReq,
          isStale,
        });
      },
      get diffCtrl() {
        return session.diffCtrl;
      },
    };
  }

  private getMaxQueryRows(): number {
    const raw = vscode.workspace
      .getConfiguration("dripview")
      .get<number>("maxQueryRows", MAX_QUERY_ROWS);
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return MAX_QUERY_ROWS;
    }
    return Math.max(100, Math.min(1_000_000, Math.floor(raw)));
  }

  private getDefaultPageSize(): number {
    const raw = vscode.workspace
      .getConfiguration("dripview")
      .get<number>("defaultPageSize", PAGE_SIZE);
    return normalizePageSize(raw);
  }

  private getViewerSettings(): ViewerSettings {
    const cfg = vscode.workspace.getConfiguration("dripview");
    return {
      semanticTypeColoring: cfg.get<boolean>("semanticTypeColoring", true),
      columnHoverHighlight: cfg.get<boolean>("columnHoverHighlight", true),
      columnSparklines: cfg.get<boolean>("columnSparklines", true),
      showAskAiButton: cfg.get<boolean>("showAskAiButton", true),
      maxAutoColumnWidth: normalizeMaxAutoColWidth(
        cfg.get<number>("maxAutoColumnWidth")
      ),
    };
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly webview: vscode.Webview,
    private readonly sourceUri: vscode.Uri,
    private readonly onLabelResolved?: (label: string) => void,
    private readonly gitDiffConfig?: GitDiffSessionConfig,
    sessionOpts?: DripViewSessionOptions
  ) {
    this.engineOverride = sessionOpts?.engineOverride;
    this.fileSearchPaths = sessionOpts?.fileSearchPaths;
    this.companionState = sessionOpts?.companion ?? null;
    this.isCustomEditor = Boolean(sessionOpts?.isCustomEditor);
    this.core.currentPageSize = this.getDefaultPageSize();
    const parsedCompanion =
      sourceUri.scheme.toLowerCase() === SQL_COMPANION_URI_SCHEME
        ? parseCompanionUri(sourceUri)
        : null;
    const displayPath = gitDiffConfig
      ? gitDiffConfig.workingFilePath
      : sourceUri.scheme === "file"
        ? sourceUri.fsPath
        : sourceUri.toString();
    const displayLabel = gitDiffConfig
      ? `${path.basename(gitDiffConfig.workingFilePath)} (${gitDiffConfig.baseDisplayRef} ↔ Working Tree)`
      : parsedCompanion
        ? formatCompanionTabLabel(parsedCompanion)
        : sourceUri.scheme.toLowerCase() === SCRATCHPAD_URI_SCHEME
          ? formatScratchpadLabel(sourceUri)
          : sourceUri.scheme !== "file"
            ? formatVirtualDisplayLabel(sourceUri)
            : undefined;
    this.webview.html = getViewerHtml(
      this.webview,
      this.context.extensionUri,
      displayPath,
      displayLabel
    );
    this.webview.onDidReceiveMessage(
      (msg: ExtensionMessage) => this.handleMessage(msg),
      null,
      this.disposables
    );
    const configSub = vscode.workspace.onDidChangeConfiguration?.((e) => {
      if (
        e.affectsConfiguration("dripview") &&
        this.webviewReady &&
        !this.disposed
      ) {
        const msg: SettingsUpdatedMsg = {
          type: "settingsUpdated",
          settings: this.getViewerSettings(),
        };
        void Promise.resolve(this.webview.postMessage(msg)).catch(() => {
          /* ignore if webview closed */
        });
      }
    });
    if (configSub) {
      this.disposables.push(configSub);
    }
  }

  async initialize(initialTarget?: DeepLinkTarget): Promise<void> {
    const run = this.initializeImpl(initialTarget);
    this.initPromise = run.finally(() => {
      if (this.initPromise === run) {
        this.initPromise = null;
      }
    });
    return run;
  }

  private async initializeImpl(initialTarget?: DeepLinkTarget): Promise<void> {
    const initGen = this.core.bumpNavGen();
    this.initState = { kind: "initializing", gen: initGen };
    this.initialStateSent = false;
    this.pendingTarget = initialTarget;
    this.prefetchedInitial = null;
    this.core.resetForNewSource();
    this.attachedSourceAliases.clear();
    this.diffCtrl.clearAll();
    try {
      this.provider?.dispose();
      if (this.gitDiffConfig) {
        const cfg = this.gitDiffConfig;
        const label = `${path.basename(cfg.workingFilePath)} (${cfg.baseDisplayRef} ↔ Working Tree)`;
        const provider = new DuckDBProvider(
          cfg.workingFilePath,
          undefined,
          undefined,
          {
            sourceLabel: label,
            sourceTooltip: `${cfg.workingFilePath} @ ${cfg.baseDisplayRef} ↔ Working Tree`,
            onReconnect: cfg.rematerializeBase,
            onDispose: cfg.cleanupBase,
          }
        );
        this.provider = provider;
        await provider.connect();
        this.onLabelResolved?.(provider.sourceLabel);
        const schema = await this.diffCtrl.initializeGitDiff(
          provider,
          cfg,
          () => this.core.isNavStale(initGen)
        );
        if (this.core.isNavStale(initGen) || !schema) return;
        this.initState = { kind: "ready", gen: initGen, schema };
      } else {
        const providerOpts =
          this.engineOverride || this.fileSearchPaths?.length
            ? {
                ...(this.engineOverride
                  ? { engineOverride: this.engineOverride }
                  : {}),
                ...(this.fileSearchPaths?.length
                  ? { fileSearchPaths: this.fileSearchPaths }
                  : {}),
              }
            : undefined;
        this.provider = await createProviderForUri(
          this.sourceUri,
          providerOpts
        );
        await this.provider.connect();
        this.onLabelResolved?.(this.provider.sourceLabel);
        const schema = await this.provider.getSchema({ lazyCounts: true });
        if (this.core.isNavStale(initGen)) return;
        this.initState = { kind: "ready", gen: initGen, schema };
      }
    } catch (err: unknown) {
      if (this.core.isNavStale(initGen)) return;
      this.initState = {
        kind: "error",
        gen: initGen,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (this.core.isNavStale(initGen)) return;
    if (this.webviewReady) {
      await this.sendInitialState();
      return;
    }

    if (
      this.initState.kind === "ready" &&
      !this.gitDiffConfig &&
      this.provider
    ) {
      const schema = this.initState.schema;
      const targetToPrefetch =
        this.pendingTarget ??
        (schema.tables.length > 0 && !this.isRemoteSession()
          ? { table: schema.tables[0].name }
          : undefined);
      if (targetToPrefetch) {
        const isStale = () => this.core.isNavStale(initGen);
        const entry: PrefetchedInitialState = {
          gen: initGen,
          settled: false,
          outcome: null,
          promise: this.computeTargetResult(targetToPrefetch, isStale).then(
            (computed): PrefetchedTargetOutcome => {
              const out: PrefetchedTargetOutcome = { ok: true, computed };
              entry.settled = true;
              entry.outcome = out;
              return out;
            },
            (error): PrefetchedTargetOutcome => {
              const out: PrefetchedTargetOutcome = { ok: false, error };
              entry.settled = true;
              entry.outcome = out;
              return out;
            }
          ),
        };
        this.prefetchedInitial = entry;
        await entry.promise;
      }
    }
  }

  private isRemoteSession(): boolean {
    if (this.sourceUri.scheme === "dripdb" || Boolean(this.provider?.dialect)) {
      return true;
    }
    const parsed = parseCompanionUri(this.sourceUri);
    return parsed?.kind === "remote";
  }

  private getSparklinesAutoPaused(
    source: ActiveResultSource,
    pageRowCount: number,
    totalRows: number,
    hasMore?: boolean
  ): "remote" | "native" | undefined {
    if (source.kind !== "table") return undefined;
    const allRowsLoaded =
      !hasMore && totalRows >= 0 && totalRows <= pageRowCount;
    if (allRowsLoaded) return undefined;
    if (!this.provider || this.provider.engineKind === "native") {
      return "native";
    }
    const duck = unwrapDuckDbProvider(this.provider);
    const isRemoteDataset =
      isRemoteDatasetUri(this.sourceUri.toString()) ||
      Boolean(duck && isRemoteDatasetUri(duck.filePath));
    if (this.provider.dialect !== undefined || isRemoteDataset) {
      return "remote";
    }
    return undefined;
  }

  private applyLazySchemaUpdateInMemory(
    table: string,
    result: {
      totalRows: number;
      totalRowsEstimated?: boolean;
      columns: { name: string; type: string }[];
    }
  ): boolean {
    if (!this.cachedSchema) return false;
    const entry = this.cachedSchema.tables.find((t) => t.name === table);
    if (!entry) return false;
    const needsCount =
      (entry.rowCount < 0 && result.totalRows >= 0) ||
      (Boolean(entry.rowCountEstimated) &&
        !result.totalRowsEstimated &&
        result.totalRows >= 0);
    const needsCols =
      (entry.columns.length === 0 || Boolean(entry.columnsEstimated)) &&
      result.columns.length > 0;
    if (!needsCount && !needsCols) {
      return false;
    }
    if (result.totalRows >= 0) {
      entry.rowCount = result.totalRows;
      entry.rowCountEstimated = Boolean(result.totalRowsEstimated) || undefined;
    }
    if (needsCols) {
      entry.columns = result.columns.map((c) => ({ name: c.name, type: c.type }));
      entry.columnsEstimated = undefined;
    }
    return true;
  }

  private async postEngineState(): Promise<void> {
    if (this.disposed || !this.provider || !this.webviewReady) return;
    const info = await inspectRemoteEngineSwitch(this.sourceUri, this.provider);
    if (this.disposed) return;
    const msg: EngineStateMsg = {
      type: "engineState",
      ...info,
    };
    await this.webview.postMessage(msg);
  }

  private async postDatasetState(): Promise<void> {
    if (this.disposed || !this.provider || !this.webviewReady) return;
    const ds = this.provider.getDatasetState?.();
    if (!ds) return;
    const msg: DatasetStateMsg = {
      type: "datasetState",
      ...ds,
    };
    await this.webview.postMessage(msg);
  }

  private async showWarningPrompt(
    message: string,
    ...actions: string[]
  ): Promise<string | undefined> {
    if (typeof vscode.window.showWarningMessage === "function") {
      return vscode.window.showWarningMessage(message, ...actions);
    }
    return vscode.window.showInformationMessage(message, ...actions);
  }

  async switchEngine(
    target: "duckdb" | "native",
    opts?: { skipConfirmIfDetaching?: boolean }
  ): Promise<boolean> {
    if (!this.provider || !this.isRemoteSession()) {
      return false;
    }
    if (this.provider.engineKind === target) {
      await this.postEngineState();
      return true;
    }

    const info = await inspectRemoteEngineSwitch(this.sourceUri, this.provider);
    if (target === "duckdb" && !info.canSwitchEngine) {
      const reason =
        info.switchBlockedReason ??
        "DuckDB engine mode is unavailable for this connection.";
      const isTrustIssue = reason.includes("trustedCredentialExtensions");
      const actionLabel = isTrustIssue
        ? "Open Trust Setting"
        : "Manage Connection in DripDB";
      const choice = await this.showWarningPrompt(reason, actionLabel);
      if (choice === "Open Trust Setting") {
        void vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "dripgrepDb.trustedCredentialExtensions"
        );
      } else if (choice === "Manage Connection in DripDB") {
        void vscode.commands.executeCommand("dripgrepDb.manageConnections");
      }
      return false;
    }

    if (
      target === "native" &&
      this.attachedSourceAliases.size > 0 &&
      !opts?.skipConfirmIfDetaching
    ) {
      const choice = await vscode.window.showInformationMessage(
        "Switching to Native mode will detach attached files and databases in this tab. Continue?",
        { modal: true },
        "Switch to Native"
      );
      if (choice !== "Switch to Native") {
        return false;
      }
    }

    const prevSource = this.core.activeResult?.source
      ? { ...this.core.activeResult.source }
      : null;
    const prevPage = this.core.activeResult?.page ?? 0;

    const opGen = this.core.bumpNavGen();
    const isStale = () => this.core.isNavStale(opGen);

    const nextProvider = await createProviderForUri(this.sourceUri, {
      engineOverride: target,
    });
    try {
      await nextProvider.connect();
      const nextSchema = await nextProvider.getSchema({ lazyCounts: true });
      if (isStale()) {
        nextProvider.dispose();
        return false;
      }

      this.provider.dispose();
      this.provider = nextProvider;
      this.engineOverride = target;
      this.cachedSchema = nextSchema;
      this.attachedSourceAliases.clear();
      this.core.resetForNewSource();
      this.diffCtrl.clearForSwitchOrRefresh();
      this.onLabelResolved?.(nextProvider.sourceLabel);

      await this.postEngineState();
      await this.webview.postMessage({
        type: "schemaLoaded",
        schema: nextSchema,
      });

      if (
        prevSource?.kind === "table" &&
        nextSchema.tables.some((t) => t.name === prevSource.table)
      ) {
        const prevFilters = prevSource.filters?.length
          ? prevSource.filters
          : undefined;
        const result = await nextProvider.getTableData(
          prevSource.table,
          prevPage,
          prevSource.sortColumn,
          prevSource.sortDir,
          undefined,
          this.core.currentPageSize,
          isStale,
          prevFilters
        );
        if (!isStale()) {
          await this.core.postQueryResult(result, {
            source: prevSource,
            page: prevPage,
            navGen: opGen,
            preserveView: true,
          });
        }
      }

      const dialectLabel =
        nextProvider.dialect === "postgres" ? "PostgreSQL" : "MySQL";
      await this.webview.postMessage({
        type: "copied",
        message:
          target === "duckdb"
            ? "Switched to DuckDB engine mode"
            : `Switched to Native ${dialectLabel} mode`,
      });
      return true;
    } catch (err: unknown) {
      nextProvider.dispose();
      throw err;
    }
  }

  private async ensureDuckDbEngineForAction(
    actionLabel: string
  ): Promise<boolean> {
    if (!this.provider) return false;
    if (this.provider.engineKind === "duckdb") return true;

    const info = await inspectRemoteEngineSwitch(this.sourceUri, this.provider);
    const dialectLabel =
      info.remoteDialect === "postgres" ? "PostgreSQL" : "MySQL";

    if (!info.canSwitchEngine) {
      const reason =
        info.switchBlockedReason ??
        "DuckDB engine mode is unavailable for this connection.";
      const isTrustIssue = reason.includes("trustedCredentialExtensions");
      const actionBtn = isTrustIssue
        ? "Open Trust Setting"
        : "Manage Connection in DripDB";
      const choice = await this.showWarningPrompt(
        `${actionLabel} requires DuckDB engine mode, which is unavailable for this connection: ${reason}`,
        actionBtn
      );
      if (choice === "Open Trust Setting") {
        void vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "dripgrepDb.trustedCredentialExtensions"
        );
      } else if (choice === "Manage Connection in DripDB") {
        void vscode.commands.executeCommand("dripgrepDb.manageConnections");
      }
      return false;
    }

    const choice = await vscode.window.showInformationMessage(
      `${actionLabel} requires DuckDB engine mode. Switch this tab from Native ${dialectLabel} to DuckDB?`,
      "Switch to DuckDB"
    );
    if (choice !== "Switch to DuckDB") {
      return false;
    }
    return this.switchEngine("duckdb");
  }

  private async sendInitialState(): Promise<void> {
    if (this.initialStateSent || this.disposed) return;
    if (
      this.initState.kind === "idle" ||
      this.initState.kind === "initializing"
    ) {
      return;
    }
    if (this.initState.kind === "error") {
      this.initialStateSent = true;
      await this.webview.postMessage({
        type: "error",
        message: this.initState.message,
      });
      return;
    }
    const schema = this.initState.schema;

    this.initialStateSent = true;
    await this.postCompanionState();
    await this.postEngineState();
    await this.postDatasetState();
    if (this.provider?.gitContext) {
      const gitMsg: GitContextMsg = {
        type: "gitContext",
        ref: this.provider.gitContext.ref,
        displayRef: this.provider.gitContext.displayRef,
        workingFilePath: this.provider.gitContext.workingFilePath,
      };
      await this.webview.postMessage(gitMsg);
    }
    if (this.gitDiffConfig) {
      await this.webview.postMessage({
        type: "schemaLoaded",
        schema,
      });
      if (this.diffCtrl.hasActiveDiff) {
        this.hasSentInitialTable = true;
        await this.diffCtrl.postDiffPage(0);
      }
      return;
    }
    const prefetched = this.prefetchedInitial;
    const canUsePrefetch =
      prefetched !== null && prefetched.gen === this.core.getNavGen();
    this.prefetchedInitial = null;

    if (canUsePrefetch && prefetched.settled && prefetched.outcome) {
      this.pendingTarget = undefined;
      this.hasSentInitialTable = true;
      if (prefetched.outcome.ok) {
        const computed = prefetched.outcome.computed;
        if (computed?.lazySchemaTable) {
          this.applyLazySchemaUpdateInMemory(
            computed.lazySchemaTable,
            computed.result
          );
        }
        await this.webview.postMessage({
          type: "schemaLoaded",
          schema: this.cachedSchema,
        });
        if (computed && !this.core.isNavStale(prefetched.gen)) {
          await this.core.postQueryResult(computed.result, {
            source: computed.source,
            page: computed.page,
            highlightRow: computed.highlightRow,
            highlightColumn: computed.highlightColumn,
            highlightFieldPath: computed.highlightFieldPath,
            highlightSearch: computed.highlightSearch,
            executedSql: computed.executedSql,
            navGen: prefetched.gen,
          });
        }
      } else {
        await this.webview.postMessage({
          type: "schemaLoaded",
          schema: this.cachedSchema,
        });
        await this.core.postError(prefetched.outcome.error);
      }
      return;
    }

    await this.webview.postMessage({
      type: "schemaLoaded",
      schema: this.cachedSchema,
    });
    if (canUsePrefetch) {
      this.pendingTarget = undefined;
      this.hasSentInitialTable = true;
      const outcome = await prefetched.promise;
      if (this.core.isNavStale(prefetched.gen)) return;
      if (!outcome.ok) {
        await this.core.postError(outcome.error);
        return;
      }
      const computed = outcome.computed;
      if (computed) {
        await this.core.postQueryResult(computed.result, {
          source: computed.source,
          page: computed.page,
          highlightRow: computed.highlightRow,
          highlightColumn: computed.highlightColumn,
          highlightFieldPath: computed.highlightFieldPath,
          highlightSearch: computed.highlightSearch,
          executedSql: computed.executedSql,
          navGen: prefetched.gen,
        });
        if (this.core.isNavStale(prefetched.gen)) return;
        if (computed.lazySchemaTable) {
          await this.maybeUpdateLazySchema(
            computed.lazySchemaTable,
            computed.result
          );
        }
      }
      return;
    }

    if (this.pendingTarget) {
      const target = this.pendingTarget;
      this.pendingTarget = undefined;
      this.hasSentInitialTable = true;
      await this.applyTarget(target);
    } else if (
      !this.hasSentInitialTable &&
      schema.tables.length > 0 &&
      !this.isRemoteSession()
    ) {
      this.hasSentInitialTable = true;
      await this.applyTarget({ table: schema.tables[0].name });
    }
  }

  private async maybeUpdateLazySchema(
    table: string,
    result: {
      totalRows: number;
      totalRowsEstimated?: boolean;
      columns: { name: string; type: string }[];
    }
  ): Promise<void> {
    if (!this.applyLazySchemaUpdateInMemory(table, result) || !this.cachedSchema) {
      return;
    }
    await this.webview.postMessage({
      type: "schemaLoaded",
      schema: this.cachedSchema,
    });
  }

  private resolveTargetTable(requested?: string): string | undefined {
    const tables = this.cachedSchema?.tables;
    if (!requested) {
      return tables?.[0]?.name;
    }
    if (!tables || tables.some((t) => t.name === requested)) {
      return requested;
    }
    if (requested.startsWith("main.")) {
      const bare = requested.slice(5);
      if (tables.some((t) => t.name === bare)) {
        return bare;
      }
    }
    return requested;
  }

  private getSqlDialect(): SqlDialect {
    if (this.provider?.engineKind === "native") {
      return this.provider.dialect ?? "mysql";
    }
    return "duckdb";
  }

  private async runBackgroundRowCount(
    table: string,
    resultId: number,
    filters: readonly ColumnFilter[] | undefined,
    expectedGen: number
  ): Promise<void> {
    if (
      this.core.isNavStale(expectedGen) ||
      !this.provider ||
      this.core.activeResult?.id !== resultId
    ) {
      return;
    }
    try {
      const hasFilters = Boolean(filters && filters.length > 0);
      let count: number;
      if (hasFilters) {
        const dialect = this.getSqlDialect();
        const quotedTable =
          this.provider.engineKind === "native"
            ? quoteRemoteTable(table, this.provider.dialect ?? "mysql")
            : quoteTableRef(table, this.cachedSchema?.tables);
        const whereSql = buildWhereClauseSql(filters, { dialect });
        const countSql =
          dialect === "duckdb"
            ? `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable} ${whereSql}`
            : `SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereSql}`;
        const res = await this.provider.runQuery(countSql, 1);
        count = Number(res.rows[0]?.[0] ?? 0);
      } else if (this.provider.countTableRows) {
        count = await this.provider.countTableRows(table);
      } else {
        const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
        const res = await this.provider.runQuery(
          `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable}`,
          1
        );
        count = Number(res.rows[0]?.[0] ?? 0);
      }
      if (
        this.core.isNavStale(expectedGen) ||
        this.core.activeResult?.id !== resultId ||
        !Number.isFinite(count) ||
        count < 0
      ) {
        return;
      }
      this.core.activeResult.totalRows = count;
      this.core.activeResult.totalRowsEstimated = false;
      this.core.activeResult.hasMore =
        (this.core.activeResult.page + 1) * this.core.currentPageSize < count;

      if (!hasFilters && this.cachedSchema) {
        const entry = this.cachedSchema.tables.find((t) => t.name === table);
        if (
          entry &&
          (entry.rowCount !== count || Boolean(entry.rowCountEstimated))
        ) {
          entry.rowCount = count;
          entry.rowCountEstimated = false;
          await this.webview.postMessage({
            type: "schemaLoaded",
            schema: this.cachedSchema,
          });
        }
      }
      if (this.core.isNavStale(expectedGen)) return;
      await this.webview.postMessage({
        type: "tableCountUpdated",
        table,
        rowCount: count,
        rowCountEstimated: false,
        resultId,
      });
    } catch {
      /* ignore background count failures */
    }
  }

  private async computeTargetResult(
    target: DeepLinkTarget,
    isStale: () => boolean
  ): Promise<ComputedTargetResult | null> {
    if (!this.provider) return null;
    const isDuckDb = this.provider.engineKind === "duckdb";
    const pageSize = this.core.currentPageSize;
    const maxRows = this.getMaxQueryRows();
    const highlightFieldPath = target.fieldPath || undefined;
    const highlightSearch = extractHighlightSearch(target);

    if (target.filterSql) {
      this.addToHistory(target.filterSql);
      const result = await this.provider.runQuery(target.filterSql, maxRows);
      if (isStale()) return null;
      const tableNames = (this.cachedSchema?.tables ?? []).map((t) => t.name);
      const requestedTable =
        target.table ??
        this.provider.resolveDeepLinkTable?.(target, tableNames);
      const ctxTable = requestedTable
        ? this.resolveTargetTable(requestedTable)
        : undefined;
      return {
        result,
        source: {
          kind: "query",
          baseSql: target.filterSql,
          contextTable: ctxTable,
        },
        executedSql: target.filterSql,
        highlightColumn: target.column,
        highlightFieldPath,
        highlightSearch,
      };
    }

    if (!this.cachedSchema) {
      this.cachedSchema = await this.provider.getSchema();
      if (isStale()) return null;
    }
    const tableNames = this.cachedSchema.tables.map((t) => t.name);
    const requestedTable =
      target.table ?? this.provider.resolveDeepLinkTable?.(target, tableNames);
    const table = this.resolveTargetTable(requestedTable);

    if (this.provider.engineKind === "native" && table && target.where) {
      const result = await this.provider.getTableData(
        table,
        0,
        undefined,
        undefined,
        target.where,
        pageSize,
        isStale
      );
      if (isStale()) return null;
      return {
        result,
        source: { kind: "query", contextTable: table },
        highlightColumn: target.column,
        highlightFieldPath,
        highlightSearch,
      };
    }

    const rowIdx =
      target.row !== undefined && target.row >= 0 ? target.row : undefined;
    if (table && rowIdx !== undefined) {
      const page = Math.floor(rowIdx / pageSize);
      const highlightRow = rowIdx % pageSize;
      const result = await this.provider.getTableData(
        table,
        page,
        undefined,
        undefined,
        undefined,
        pageSize,
        isStale
      );
      if (isStale()) return null;
      const source: ActiveResultSource = { kind: "table", table };
      const derived = deriveActiveResultSql(
        source,
        this.cachedSchema?.tables,
        this.provider.engineKind,
        this.getSqlDialect()
      );
      return {
        result,
        source,
        page,
        highlightRow,
        highlightColumn: target.column,
        highlightFieldPath,
        highlightSearch,
        executedSql: derived.activeSql,
        lazySchemaTable: table,
      };
    }

    if (table && target.kind === "schema") {
      const tableCols = this.cachedSchema?.tables.find(
        (t) => t.name === table
      )?.columns;
      const schemaMode = resolveSchemaTargetMode(target, tableCols);
      if (schemaMode.native) {
        const result = await this.provider.getTableData(
          table,
          0,
          undefined,
          undefined,
          undefined,
          pageSize,
          isStale
        );
        if (isStale()) return null;
        const source: ActiveResultSource = { kind: "table", table };
        const derived = deriveActiveResultSql(
          source,
          this.cachedSchema?.tables,
          this.provider.engineKind,
          this.getSqlDialect()
        );
        return {
          result,
          source,
          page: 0,
          highlightColumn: schemaMode.highlightColumn,
          highlightFieldPath: schemaMode.highlightColumn
            ? highlightFieldPath
            : undefined,
          highlightSearch: schemaMode.highlightColumn
            ? highlightSearch
            : undefined,
          executedSql: derived.activeSql,
          lazySchemaTable: table,
        };
      }
    }

    if (target.sql) {
      const isDuckDbOnlySql =
        target.sql.includes("EXCLUDE (") || target.sql.includes("QUALIFY ");
      if (isDuckDb || !isDuckDbOnlySql) {
        this.addToHistory(target.sql);
        const result = await this.provider.runQuery(target.sql, maxRows);
        if (isStale()) return null;
        return {
          result,
          source: {
            kind: "query",
            baseSql: target.sql,
            contextTable: table,
          },
          executedSql: target.sql,
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
        };
      }
    }

    if (table && target.rows && target.rows.length > 0) {
      const rowList = target.rows
        .filter((r) => Number.isInteger(r) && r >= 0)
        .join(", ");
      if (rowList) {
        const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
        const rowsSql = `SELECT row_number() OVER () - 1 AS _row, * FROM ${quotedTable} QUALIFY _row IN (${rowList})`;
        this.addToHistory(rowsSql);
        const result = await this.provider.runQuery(rowsSql, maxRows);
        if (isStale()) return null;
        return {
          result,
          source: {
            kind: "query",
            baseSql: rowsSql,
            contextTable: table,
          },
          executedSql: rowsSql,
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
        };
      }
    }

    if (!table) return null;

    const result = await this.provider.getTableData(
      table,
      0,
      undefined,
      undefined,
      undefined,
      pageSize,
      isStale
    );
    if (isStale()) return null;
    const source: ActiveResultSource = { kind: "table", table };
    const derived = deriveActiveResultSql(
      source,
      this.cachedSchema?.tables,
      this.provider.engineKind,
      this.getSqlDialect()
    );
    return {
      result,
      source,
      page: 0,
      highlightColumn: target.column,
      highlightFieldPath,
      highlightSearch,
      executedSql: derived.activeSql,
      lazySchemaTable: table,
    };
  }

  async applyTarget(target: DeepLinkTarget): Promise<void> {
    if (!this.webviewReady) {
      this.pendingTarget = target;
      this.prefetchedInitial = null;
      return;
    }
    if (this.initState.kind === "error") {
      await this.initialize(target);
      return;
    }
    if (!this.provider) {
      this.pendingTarget = target;
      this.prefetchedInitial = null;
      return;
    }
    const myGen = this.core.bumpNavGen();
    const isStale = () => this.core.isNavStale(myGen);
    try {
      const computed = await this.computeTargetResult(target, isStale);
      if (!computed || isStale()) return;
      await this.core.postQueryResult(computed.result, {
        source: computed.source,
        page: computed.page,
        highlightRow: computed.highlightRow,
        highlightColumn: computed.highlightColumn,
        highlightFieldPath: computed.highlightFieldPath,
        highlightSearch: computed.highlightSearch,
        executedSql: computed.executedSql,
        navGen: myGen,
      });
      if (isStale()) return;
      if (computed.lazySchemaTable) {
        await this.maybeUpdateLazySchema(
          computed.lazySchemaTable,
          computed.result
        );
      }
    } catch (err: unknown) {
      if (isStale()) return;
      await this.core.postError(err);
    }
  }

  private async handleMessage(msg: ExtensionMessage): Promise<void> {
    if (msg.type === "cancelQuery" && this.activeUserSqlCancel) {
      this.core.bumpNavGen();
      this.activeUserSqlCancel.cancel();
      this.provider?.interrupt?.();
      await this.webview.postMessage({ type: "queryCancelled" });
      return;
    }
    if (await this.core.handleMessage(msg)) {
      return;
    }
    let opGen: number | undefined;
    try {
      switch (msg.type) {
        case "ready": {
          this.webviewReady = true;
          const hasAiChat = await detectHasAiChat();
          await this.webview.postMessage({
            type: "capabilities",
            hasDripGrep: Boolean(
              vscode.extensions.getExtension("dripgrep.dripgrep")
            ),
            hasAiChat,
          });
          const settingsMsg: SettingsUpdatedMsg = {
            type: "settingsUpdated",
            settings: this.getViewerSettings(),
          };
          await this.webview.postMessage(settingsMsg);
          await this.sendInitialState();
          break;
        }
        case "getSchema":
        case "refresh": {
          if (!this.provider) break;
          const isRefresh = msg.type === "refresh";
          if (isRefresh) {
            opGen = this.core.bumpNavGen();
          }
          const isStale = () =>
            this.disposed || (isRefresh && this.core.isNavStale(opGen!));
          const prev =
            isRefresh && this.core.activeResult
              ? {
                  source: { ...this.core.activeResult.source },
                  page: this.core.activeResult.page,
                }
              : null;
          const prevGitDiff =
            isRefresh && this.gitDiffConfig
              ? this.diffCtrl.captureGitRefreshState()
              : null;
          if (isRefresh) {
            this.core.resetForNewSource();
            this.diffCtrl.clearForSwitchOrRefresh();
            if (!unwrapDuckDbProvider(this.provider)) {
              this.attachedSourceAliases.clear();
            }
            await this.provider.reconnect();
            if (isStale()) break;
            const duckAfterReconnect = unwrapDuckDbProvider(this.provider);
            if (
              this.gitDiffConfig &&
              duckAfterReconnect &&
              !(
                this.diffCtrl.baseAlias &&
                duckAfterReconnect.hasAttachedAlias(this.diffCtrl.baseAlias)
              )
            ) {
              await this.diffCtrl.attachGitBase(
                duckAfterReconnect,
                this.gitDiffConfig
              );
              if (isStale()) break;
            }
          }
          const schema = await this.provider.getSchema({ lazyCounts: true });
          if (isStale()) break;
          this.cachedSchema = schema;
          await this.postEngineState();
          await this.postDatasetState();
          await this.webview.postMessage({
            type: "schemaLoaded",
            schema,
          });
          const duckForDiff = unwrapDuckDbProvider(this.provider);
          if (
            isRefresh &&
            this.gitDiffConfig &&
            duckForDiff &&
            this.diffCtrl.baseAlias
          ) {
            await this.diffCtrl.refreshGitDiff(
              duckForDiff,
              this.gitDiffConfig,
              schema,
              prevGitDiff,
              isStale
            );
            break;
          }
          if (isRefresh) {
            if (isStale()) break;
            const prevSource = prev?.source;
            if (
              prevSource?.kind === "table" &&
              schema.tables.some((t) => t.name === prevSource.table)
            ) {
              const prevFilters = prevSource.filters?.length
                ? prevSource.filters
                : undefined;
              let page = prev!.page;
              let result = await this.provider.getTableData(
                prevSource.table,
                page,
                prevSource.sortColumn,
                prevSource.sortDir,
                undefined,
                this.core.currentPageSize,
                isStale,
                prevFilters
              );
              if (isStale()) break;
              if (
                page > 0 &&
                result.rows.length === 0 &&
                result.totalRows > 0
              ) {
                page = Math.max(
                  0,
                  Math.ceil(result.totalRows / this.core.currentPageSize) - 1
                );
                result = await this.provider.getTableData(
                  prevSource.table,
                  page,
                  prevSource.sortColumn,
                  prevSource.sortDir,
                  undefined,
                  this.core.currentPageSize,
                  isStale,
                  prevFilters
                );
                if (isStale()) break;
              }
              await this.core.postQueryResult(result, {
                source: prevSource,
                page,
                navGen: opGen,
                preserveView: true,
              });
              if (isStale()) break;
              if (!prevFilters?.length) {
                await this.maybeUpdateLazySchema(prevSource.table, result);
              }
            } else if (prevSource?.kind === "query" && prevSource.baseSql) {
              const baseSql = prevSource.baseSql;
              const prevFilters = prevSource.filters?.length
                ? prevSource.filters
                : undefined;
              const wrappableWithFilters =
                Boolean(prevFilters) && isWrappableSelectSql(baseSql);
              const execSql = wrappableWithFilters
                ? buildWrappedQuerySql(baseSql, {
                    filters: prevFilters,
                    dialect: this.getSqlDialect(),
                  })!
                : baseSql;
              const result = await this.provider.runQuery(
                execSql,
                this.getMaxQueryRows()
              );
              if (isStale()) break;
              const ctxTable =
                prevSource.contextTable &&
                schema.tables.some((t) => t.name === prevSource.contextTable)
                  ? prevSource.contextTable
                  : undefined;
              const initialFilters =
                prevFilters && !wrappableWithFilters ? prevFilters : undefined;

              if (prevSource.sortColumn && !prevSource.sqlAlreadySorted) {
                const colIdx = result.columns.findIndex(
                  (c) => c.name === prevSource.sortColumn
                );
                if (colIdx !== -1) {
                  const dir: SortDir = prevSource.sortDir ?? "ASC";
                  await this.core.postQueryResult(result, {
                    source: {
                      kind: "query",
                      baseSql,
                      contextTable: ctxTable,
                      sortColumn: prevSource.sortColumn,
                      sortDir: dir,
                      sqlAlreadySorted: false,
                      filters: prevFilters,
                    },
                    initialFilters,
                    initialSort: { colIdx, dir },
                    navGen: opGen,
                    preserveView: true,
                  });
                } else {
                  await this.core.postQueryResult(result, {
                    source: {
                      kind: "query",
                      baseSql,
                      contextTable: ctxTable,
                      filters: prevFilters,
                    },
                    initialFilters,
                    navGen: opGen,
                    preserveView: true,
                  });
                }
              } else if (prevSource.sortColumn && prevSource.sqlAlreadySorted) {
                await this.core.postQueryResult(result, {
                  source: {
                    kind: "query",
                    baseSql,
                    contextTable: ctxTable,
                    sortColumn: prevSource.sortColumn,
                    sortDir: prevSource.sortDir,
                    sqlAlreadySorted: true,
                    filters: prevFilters,
                  },
                  initialFilters,
                  navGen: opGen,
                  preserveView: true,
                });
              } else {
                await this.core.postQueryResult(result, {
                  source: {
                    kind: "query",
                    baseSql,
                    contextTable: ctxTable,
                    filters: prevFilters,
                  },
                  initialFilters,
                  navGen: opGen,
                  preserveView: true,
                });
              }
            } else if (schema.tables.length > 0) {
              await this.applyTarget({ table: schema.tables[0].name });
            }
          }
          break;
        }
        case "openUnifiedGitDiff": {
          const gitCtx = this.provider?.gitContext;
          if (!gitCtx) break;
          await vscode.commands.executeCommand(
            "dripview.diffWithGitHead",
            vscode.Uri.file(gitCtx.workingFilePath),
            gitCtx.ref
          );
          break;
        }
        case "switchEngine": {
          await this.switchEngine(msg.target);
          break;
        }
        case "selectDatasetSnapshot": {
          if (!this.provider?.selectDatasetSnapshot) break;
          opGen = this.core.bumpNavGen();
          const isStale = () => this.core.isNavStale(opGen!);
          await this.provider.selectDatasetSnapshot(msg.snapshotId ?? null);
          if (isStale()) break;
          const schema = await this.provider.getSchema({ lazyCounts: true });
          if (isStale()) break;
          this.cachedSchema = schema;
          await this.postDatasetState();
          await this.webview.postMessage({
            type: "schemaLoaded",
            schema,
          });
          const targetTable =
            schema.tables.find((t) => t.name === "data")?.name ??
            schema.tables[0]?.name;
          if (targetTable) {
            const result = await this.provider.getTableData(
              targetTable,
              0,
              undefined,
              undefined,
              undefined,
              this.core.currentPageSize,
              isStale
            );
            if (isStale()) break;
            await this.core.postQueryResult(result, {
              source: { kind: "table", table: targetTable },
              page: 0,
              navGen: opGen,
            });
            if (!isStale()) {
              await this.maybeUpdateLazySchema(targetTable, result);
            }
          }
          break;
        }
        case "exportToFile": {
          if (!this.provider) break;
          if (
            msg.resultId !== undefined &&
            (!this.core.activeResult ||
              this.core.activeResult.id !== msg.resultId)
          ) {
            break;
          }
          const activeStoreEntry = this.core.activeResult
            ? this.resultStore.getEntryByResultId(this.core.activeResult.id)
            : undefined;
          if (
            this.provider.engineKind === "native" &&
            activeStoreEntry &&
            activeStoreEntry.columns.length > 0
          ) {
            const filterMap: Record<
              "csv" | "parquet" | "json",
              Record<string, string[]>
            > = {
              csv: { "CSV Files": ["csv"] },
              parquet: { "Parquet Files": ["parquet"] },
              json: { "JSON Files": ["json"] },
            };
            const baseLabel =
              this.sourceUri.scheme === "file"
                ? this.sourceUri.fsPath.replace(/\.[^/.]+$/, "")
                : this.provider.sourceLabel.replace(/\.[^/.]+$/, "");
            const saveUri = await vscode.window.showSaveDialog({
              filters: filterMap[msg.format],
              defaultUri: vscode.Uri.file(`${baseLabel}_export.${msg.format}`),
            });
            if (!saveUri) {
              await this.webview.postMessage({ type: "exportCancelled" });
              break;
            }
            await this.resultStore.exportEntry(activeStoreEntry.id, {
              format: msg.format,
              destPath: saveUri.fsPath,
              filters: activeStoreEntry.filters,
              sortColumn: activeStoreEntry.sortColumn,
              sortDir: activeStoreEntry.sortDir,
            });
            await this.webview.postMessage({
              type: "exportComplete",
              path: saveUri.fsPath,
            });
            break;
          }
          if (this.provider.engineKind === "native") {
            const switched = await this.ensureDuckDbEngineForAction(
              "Exporting query results"
            );
            if (!switched) {
              await this.webview.postMessage({ type: "exportCancelled" });
              break;
            }
          }
          const derived = this.core.deriveActiveSql();
          const rawSql = derived ? (derived.exportSql ?? "") : (msg.sql ?? "");
          const outcome = await exportSqlToFile({
            provider: this.provider,
            sourceUri: this.sourceUri,
            rawSql,
            format: msg.format,
          });
          if (outcome.cancelled) {
            await this.webview.postMessage({ type: "exportCancelled" });
          } else {
            await this.webview.postMessage({
              type: "exportComplete",
              path: outcome.path,
            });
          }
          break;
        }
        case "saveImage": {
          const decoded = decodeImageDataUrl(msg.dataUrl);
          if (!decoded) {
            await this.webview.postMessage({
              type: "error",
              message: "Could not decode image data for saving.",
            });
            break;
          }
          const ext = imageMimeToExt(decoded.mime);
          const rawBase = path.basename(
            (msg.fileName || `image.${ext}`).replace(/\\/g, "/")
          );
          const safeName =
            rawBase.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() ||
            `image.${ext}`;
          const defaultDir =
            this.sourceUri.scheme === "file"
              ? path.dirname(this.sourceUri.fsPath)
              : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const defaultUri = defaultDir
            ? vscode.Uri.file(path.join(defaultDir, safeName))
            : undefined;
          const saveUri = await vscode.window.showSaveDialog({
            defaultUri,
            filters: { [`${imageMimeLabel(decoded.mime)} Image`]: [ext] },
          });
          if (!saveUri) break;
          await vscode.workspace.fs.writeFile(saveUri, decoded.bytes);
          await this.webview.postMessage({
            type: "copied",
            message: `Saved ${path.basename(saveUri.fsPath)}`,
          });
          break;
        }
        case "requestAttachFile": {
          if (this.provider?.engineKind === "native") {
            const switched = await this.ensureDuckDbEngineForAction(
              "Attaching files or databases"
            );
            if (!switched) break;
          }
          await this.promptAttachSource();
          break;
        }
        case "openAiChat": {
          sessionRegistry.markFocusedBySession(this);
          if (!(await ensureAiNoticeAcknowledged(this.context))) {
            break;
          }
          await vscode.commands.executeCommand("workbench.action.chat.open", {
            query: "/dripview ",
            isPartialQuery: true,
          });
          break;
        }
        case "hideAskAiButton": {
          await vscode.workspace
            .getConfiguration("dripview")
            .update("showAskAiButton", false, vscode.ConfigurationTarget.Global);
          void vscode.window
            .showInformationMessage(
              'Ask AI button hidden. Re-enable "dripview.showAskAiButton" in Settings anytime.',
              "Open Settings"
            )
            .then((choice) => {
              if (choice === "Open Settings") {
                void vscode.commands.executeCommand(
                  "workbench.action.openSettings",
                  "dripview.showAskAiButton"
                );
              }
            });
          break;
        }
        case "detachCompanion": {
          await this.setCompanionState(null);
          break;
        }
        case "companionAction": {
          if (this.companionState) {
            await vscode.commands.executeCommand("dripview.sql.companionAction", {
              sourceFileUri: this.companionState.sourceFileUri,
              sourceFilePath: this.companionState.sourceFilePath,
              action: msg.action,
            });
          }
          break;
        }
        case "selectResultTab": {
          const entry = this.resultStore.getEntry(msg.tabId);
          if (!entry) break;
          this.activeResultEntryId = entry.id;
          if (entry.kind === "status" && entry.statusSummary) {
            await this.postResultTabsState();
            const statusMsg: StatusResultMsg = {
              type: "statusResult",
              tabId: entry.id,
              label: entry.label,
              status: entry.statusSummary,
              sql: entry.sql,
            };
            await this.webview.postMessage(statusMsg);
            break;
          }
          const displayRes =
            entry.filters?.length || entry.sortColumn
              ? await this.resultStore.queryEntry(entry.id, {
                  filters: entry.filters,
                  sortColumn: entry.sortColumn,
                  sortDir: entry.sortDir,
                  maxRows: this.getMaxQueryRows(),
                })
              : {
                  columns: entry.columns,
                  rows: entry.rows,
                  totalRows: entry.totalRows,
                  truncated: entry.truncated || undefined,
                  timeMs: entry.timeMs,
                  cellImages: entry.cellImages,
                };
          await this.core.postQueryResult(displayRes, {
            source: {
              kind: "query",
              baseSql: entry.sql,
              filters: entry.filters,
              sortColumn: entry.sortColumn,
              sortDir: entry.sortDir,
            },
            executedSql: entry.sql,
            preserveTabId: entry.id,
          });
          break;
        }
        case "pinResultTab": {
          const targetId = msg.tabId ?? this.activeResultEntryId;
          if (targetId === null) break;
          const entry = this.resultStore.getEntry(targetId);
          if (!entry) break;
          const nextPinned =
            typeof msg.pinned === "boolean" ? msg.pinned : !entry.pinned;
          this.resultStore.setPinned(entry.id, nextPinned);
          await this.postResultTabsState();
          break;
        }
        case "closeResultTab": {
          const wasActive = this.activeResultEntryId === msg.tabId;
          const { closed, nextEntry } = await this.resultStore.closeEntry(
            msg.tabId
          );
          if (!closed) break;
          if (wasActive) {
            if (nextEntry) {
              this.activeResultEntryId = nextEntry.id;
              if (nextEntry.kind === "status" && nextEntry.statusSummary) {
                await this.postResultTabsState();
                const statusMsg: StatusResultMsg = {
                  type: "statusResult",
                  tabId: nextEntry.id,
                  label: nextEntry.label,
                  status: nextEntry.statusSummary,
                  sql: nextEntry.sql,
                };
                await this.webview.postMessage(statusMsg);
              } else {
                await this.core.postQueryResult(
                  {
                    columns: nextEntry.columns,
                    rows: nextEntry.rows,
                    totalRows: nextEntry.totalRows,
                    truncated: nextEntry.truncated || undefined,
                    timeMs: nextEntry.timeMs,
                    cellImages: nextEntry.cellImages,
                  },
                  {
                    source: {
                      kind: "query",
                      baseSql: nextEntry.sql,
                      filters: nextEntry.filters,
                      sortColumn: nextEntry.sortColumn,
                      sortDir: nextEntry.sortDir,
                    },
                    executedSql: nextEntry.sql,
                    preserveTabId: nextEntry.id,
                  }
                );
              }
            } else {
              this.activeResultEntryId = null;
              await this.postResultTabsState();
            }
          } else {
            await this.postResultTabsState();
          }
          break;
        }
        case "compareResultTabs": {
          await this.diffCtrl.handleCompareResultTabs(
            msg.leftTabId,
            msg.rightTabId
          );
          break;
        }
        case "searchInDripGrep": {
          const column = msg.column?.trim();
          if (!column) break;
          try {
            await vscode.commands.executeCommand("dripgrep.searchWhere", {
              column,
              value: msg.value ?? "",
            });
          } catch {
            void vscode.window.showInformationMessage(
              "Install DripGrep (dripgrep.dripgrep) to search column:value across your workspace datasets."
            );
          }
          break;
        }
        case "searchColumnInDripGrep": {
          const column = msg.column?.trim();
          if (!column) break;
          try {
            await vscode.commands.executeCommand("dripgrep.searchSchema", {
              column,
            });
          } catch {
            void vscode.window.showInformationMessage(
              "Install or update DripGrep (dripgrep.dripgrep) to search column schemas across your workspace datasets."
            );
          }
          break;
        }
      }
    } catch (err: unknown) {
      if (
        this.disposed ||
        (opGen !== undefined && this.core.isNavStale(opGen))
      ) {
        return;
      }
      await this.core.postError(err);
    }
  }

  private getAttachHost(): SessionAttachHost {
    return {
      provider: this.provider,
      sourceUri: this.sourceUri,
      attachedSourceAliases: this.attachedSourceAliases,
      ensureCachedSchema: async () => {
        if (!this.provider) {
          throw new Error("DripView session is not initialized yet.");
        }
        if (!this.cachedSchema) {
          this.cachedSchema = await this.provider.getSchema();
        }
        return this.cachedSchema;
      },
      refreshAttachedSchema: async () => {
        if (!this.provider) {
          throw new Error("DripView session is not initialized yet.");
        }
        const hadNoTables = (this.cachedSchema?.tables.length ?? 0) === 0;
        const updatedSchema = await this.provider.getSchema({
          lazyCounts: true,
        });
        this.cachedSchema = updatedSchema;
        await this.webview.postMessage({
          type: "schemaLoaded",
          schema: updatedSchema,
        });
        if (
          hadNoTables &&
          !this.core.activeResult &&
          updatedSchema.tables.length > 0
        ) {
          await this.applyTarget({ table: updatedSchema.tables[0].name });
        }
        return updatedSchema;
      },
      postError: async (message: string) => {
        await this.webview.postMessage({ type: "error", message });
      },
    };
  }

  async promptAttachDatabase(): Promise<void> {
    await showAttachPicker(this.getAttachHost(), { includeDataFiles: false });
  }

  private async postResultTabsState(): Promise<void> {
    if (this.disposed || !this.webviewReady) return;
    const tabs = this.resultStore.listTabInfos(this.activeResultEntryId);
    const activeEntry =
      this.activeResultEntryId !== null
        ? this.resultStore.getEntry(this.activeResultEntryId)
        : undefined;
    const showBar =
      !this.isCustomEditor &&
      (tabs.length >= 2 || tabs.some((t) => t.pinned));
    const canPinActive =
      !this.isCustomEditor &&
      activeEntry !== undefined &&
      activeEntry.columns.length > 0 &&
      this.core.activeResult?.source.kind === "query";
    const msg: ResultTabsMsg = {
      type: "resultTabs",
      tabs,
      showBar,
      canPinActive,
      activePinned: Boolean(activeEntry?.pinned),
      activeTabId: this.activeResultEntryId,
    };
    const sig = JSON.stringify(msg);
    if (sig === this.lastResultTabsSig) {
      return;
    }
    this.lastResultTabsSig = sig;
    await this.webview.postMessage(msg);
  }

  private async postCompanionState(): Promise<void> {
    if (this.disposed || !this.webviewReady) return;
    const msg: CompanionModeMsg = this.companionState
      ? {
          type: "companionMode",
          active: true,
          sourceFileName: this.companionState.sourceFileName,
          sourceFilePath: this.companionState.sourceFilePath,
          targetLabel: this.companionState.targetLabel,
          readOnly: this.companionState.readOnly,
          multiStatement: Boolean(this.companionState.multiStatement),
          ...(this.companionState.canToggleWrite !== undefined
            ? { canToggleWrite: this.companionState.canToggleWrite }
            : {}),
        }
      : { type: "companionMode", active: false };
    await this.webview.postMessage(msg);
  }

  async setCompanionState(state: CompanionModeState | null): Promise<void> {
    this.companionState = state;
    await this.postCompanionState();
  }

  getSourceUri(): SessionUriLike {
    return this.sourceUri;
  }

  getSourceLabel(): string {
    return (
      this.provider?.sourceLabel ??
      (this.sourceUri.scheme === "file"
        ? path.basename(this.sourceUri.fsPath)
        : this.sourceUri.toString())
    );
  }

  getEngineKind(): "duckdb" | "native" | undefined {
    return this.provider?.engineKind;
  }

  getAttachedCount(): number {
    return this.attachedSourceAliases.size;
  }

  getProvider(): IDataProvider | null {
    return this.provider;
  }

  getCachedSchema(): SchemaInfo | null {
    return this.cachedSchema;
  }

  async runExternalSql(
    sql: string,
    opts?: {
      engineOverride?: "duckdb" | "native";
      companion?: CompanionModeState;
      fileSearchPaths?: readonly string[];
      readOnly?: boolean;
      multiStatement?: boolean;
    }
  ): Promise<void> {
    if (this.disposed) return;
    if (opts?.engineOverride) {
      this.engineOverride = opts.engineOverride;
    }
    if (opts?.fileSearchPaths) {
      this.fileSearchPaths = opts.fileSearchPaths;
    }
    if (opts?.companion !== undefined) {
      this.companionState = opts.companion;
    }

    const readOnly = opts?.readOnly !== false;
    const multiStatement = Boolean(opts?.multiStatement);

    if (this.initState.kind === "initializing" && this.initPromise) {
      await this.initPromise;
    }
    if (this.initState.kind === "idle" || this.initState.kind === "error") {
      if (!multiStatement && readOnly) {
        await this.initialize({ sql });
        return;
      }
      await this.initialize();
    }

    if (opts?.fileSearchPaths) {
      const duck = unwrapDuckDbProvider(this.provider);
      if (duck) {
        await duck.setFileSearchPaths(opts.fileSearchPaths);
      }
    }

    if (
      opts?.engineOverride &&
      this.isRemoteSession() &&
      this.provider?.engineKind !== opts.engineOverride
    ) {
      await this.switchEngine(opts.engineOverride, {
        skipConfirmIfDetaching: false,
      });
    }

    if (opts?.companion !== undefined) {
      await this.postCompanionState();
    }

    if (!this.provider) {
      return;
    }

    // Use the dedicated executeUserSql endpoint for multi-statement, Read/Write, or
    // whenever the provider implements it explicitly.
    const useDedicatedEndpoint =
      typeof this.provider.executeUserSql === "function" &&
      (multiStatement || !readOnly || this.provider.engineKind === "native");

    if (!useDedicatedEndpoint) {
      await this.applyTarget({ sql });
      return;
    }

    this.activeUserSqlCancel?.cancel();
    this.activeUserSqlCancel?.dispose();
    const cancelSource =
      typeof vscode.CancellationTokenSource === "function"
        ? new vscode.CancellationTokenSource()
        : null;
    this.activeUserSqlCancel = cancelSource;

    const myGen = this.core.bumpNavGen();
    const isStale = () => this.disposed || this.core.isNavStale(myGen);
    try {
      if (this.webviewReady && !this.disposed) {
        await this.webview.postMessage({ type: "queryStarted" });
      }
      const batch = await this.provider.executeUserSql!(
        sql,
        {
          readOnly,
          multiStatement,
          maxRows: this.getMaxQueryRows(),
        },
        cancelSource?.token
      );
      if (isStale()) return;

      await this.resultStore.clearUnpinned();
      const created: Array<{
        id: number;
        kind: "rows" | "status";
        label: string;
        sql?: string;
        rows?: unknown[][];
        columns?: { name: string; type: string }[];
        totalRows: number;
        truncated?: boolean;
        timeMs: number;
        statusSummary?: StatusResultMsg["status"];
      }> = [];

      let sawDdl = !readOnly && isSchemaMutatingSql(sql);
      for (const entry of batch.entries) {
        if (entry.kind === "rows") {
          const stored = await this.resultStore.materializeResult({
            resultId: this.nextPendingResultId--,
            result: {
              columns: entry.columns,
              rows: entry.rows,
              totalRows: entry.totalRows,
              truncated: entry.truncated,
              timeMs: entry.timeMs,
            },
            sql,
            replaceUnpinned: false,
            activeEntryId: this.activeResultEntryId,
          });
          created.push({
            id: stored.id,
            kind: "rows",
            label: stored.label,
            sql,
            rows: stored.rows,
            columns: stored.columns,
            totalRows: stored.totalRows,
            truncated: stored.truncated,
            timeMs: stored.timeMs,
          });
        } else {
          if (
            !readOnly &&
            /^(?:CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(entry.command)
          ) {
            sawDdl = true;
          }
          const stored = await this.resultStore.materializeStatusEntry({
            resultId: this.nextPendingResultId--,
            status: {
              command: entry.command,
              affectedRows: entry.affectedRows,
              ...(entry.insertId !== undefined
                ? { insertId: entry.insertId }
                : {}),
              ...(entry.changedRows !== undefined
                ? { changedRows: entry.changedRows }
                : {}),
              ...(entry.info !== undefined ? { info: entry.info } : {}),
              ...(entry.warningCount !== undefined
                ? { warningCount: entry.warningCount }
                : {}),
              timeMs: entry.timeMs,
            },
            sql,
            replaceUnpinned: false,
            activeEntryId: this.activeResultEntryId,
          });
          created.push({
            id: stored.id,
            kind: "status",
            label: stored.label,
            sql,
            totalRows: entry.affectedRows,
            timeMs: entry.timeMs,
            statusSummary: stored.statusSummary,
          });
        }
      }

      if (sawDdl && !isStale()) {
        try {
          const schema = await this.provider.getSchema({ lazyCounts: true });
          if (!isStale()) {
            this.cachedSchema = schema;
            await this.webview.postMessage({ type: "schemaLoaded", schema });
          }
        } catch {
          /* ignore background schema refresh errors */
        }
      }

      if (isStale() || created.length === 0) {
        await this.postResultTabsState();
        return;
      }

      const lastRows = [...created].reverse().find((c) => c.kind === "rows");
      const toActivate = lastRows ?? created[created.length - 1];
      this.activeResultEntryId = toActivate.id;

      if (toActivate.kind === "rows" && toActivate.columns && toActivate.rows) {
        await this.core.postQueryResult(
          {
            columns: toActivate.columns,
            rows: toActivate.rows,
            totalRows: toActivate.totalRows,
            truncated: toActivate.truncated || undefined,
            timeMs: toActivate.timeMs,
          },
          {
            source: { kind: "query", baseSql: sql },
            executedSql: sql,
            navGen: myGen,
            preserveTabId: toActivate.id,
          }
        );
      } else if (toActivate.statusSummary) {
        await this.postResultTabsState();
        const statusMsg: StatusResultMsg = {
          type: "statusResult",
          tabId: toActivate.id,
          label: toActivate.label,
          status: toActivate.statusSummary,
          sql,
        };
        await this.webview.postMessage(statusMsg);
      }
    } catch (err: unknown) {
      if (isStale() || cancelSource?.token.isCancellationRequested) return;
      await this.core.postError(err);
    } finally {
      if (this.activeUserSqlCancel === cancelSource) {
        this.activeUserSqlCancel = null;
      }
      cancelSource?.dispose();
    }
  }

  getSourceFilePath(): string | undefined {
    return (
      this.gitDiffConfig?.workingFilePath ??
      this.provider?.gitContext?.workingFilePath ??
      (this.sourceUri.scheme === "file" ? this.sourceUri.fsPath : undefined)
    );
  }

  async promptAttachSource(): Promise<void> {
    await showAttachPicker(this.getAttachHost(), { includeDataFiles: true });
  }

  async getAiContext(opts?: {
    includeSampleRows?: boolean;
    maxSampleRows?: number;
  }): Promise<AiSessionContext> {
    if (!this.provider) {
      throw new Error("DripView session is not initialized yet.");
    }
    if (!this.cachedSchema) {
      this.cachedSchema = await this.provider.getSchema();
    }
    const tables = buildAiTables(this.cachedSchema, this.getSqlDialect());
    const includeSampleRows = opts?.includeSampleRows !== false;
    const maxSampleRows = Math.max(
      0,
      Math.min(Math.floor(opts?.maxSampleRows ?? 5), 20)
    );

    const activeResultPreview =
      includeSampleRows && this.core.activeResult && maxSampleRows > 0
        ? {
            columns: this.core.activeResult.columns,
            totalRows: this.core.activeResult.totalRows,
            truncated: this.core.activeResult.truncated || undefined,
            sampleRows: truncateAiPreviewRows(
              this.core.activeResult.rows.slice(0, maxSampleRows)
            ),
          }
        : undefined;

    const derived = this.core.deriveActiveSql();
    return {
      sourceLabel: this.provider.sourceLabel,
      sourceUri: this.sourceUri.toString(),
      sourcePath:
        this.sourceUri.scheme === "file" ? this.sourceUri.fsPath : undefined,
      engineKind: this.provider.engineKind,
      dialect: this.provider.dialect,
      canAttach: this.provider.engineKind === "duckdb",
      tables,
      lastExecutedSql: derived
        ? (derived.exportSql ?? derived.activeSql)
        : undefined,
      activeResultPreview,
    };
  }

  async aiAttachSource(
    input: AiAttachSourceInput
  ): Promise<AiAttachSourceResult> {
    return performAiAttachSource(this.getAttachHost(), input);
  }

  async aiRunQuery(
    sql: string,
    opts?: { previewRows?: number }
  ): Promise<AiRunQueryResult> {
    const check = validateReadOnlySql(sql);
    if (!check.ok) {
      return { ok: false, error: check.reason };
    }
    if (!this.provider) {
      return { ok: false, error: "DripView session is not initialized yet." };
    }
    try {
      this.addToHistory(check.normalizedSql);
      const result = await this.provider.runQuery(
        check.normalizedSql,
        this.getMaxQueryRows(),
        this.provider.engineKind === "duckdb"
          ? { singleStatement: true }
          : undefined
      );
      await this.core.postQueryResult(result, {
        source: { kind: "query", baseSql: check.normalizedSql },
        executedSql: check.normalizedSql,
      });
      const limit = Math.max(
        0,
        Math.min(Math.floor(opts?.previewRows ?? 15), 50)
      );
      return {
        ok: true,
        sql: check.normalizedSql,
        columns: result.columns,
        totalRows: result.totalRows,
        truncated: Boolean(result.truncated),
        timeMs: result.timeMs,
        previewRows: truncateAiPreviewRows(result.rows.slice(0, limit)),
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message };
    }
  }

  private addToHistory(sql: string): void {
    const history = this.context.globalState.get<string[]>(HISTORY_KEY, []);
    const filtered = history.filter((q) => q !== sql);
    filtered.unshift(sql);
    if (filtered.length > MAX_HISTORY) filtered.length = MAX_HISTORY;
    this.context.globalState.update(HISTORY_KEY, filtered);
  }

  dispose(): void {
    this.disposed = true;
    this.core.invalidateAsyncGens();
    this.prefetchedInitial = null;
    this.core.resetForNewSource();
    this.diffCtrl.clearAll();
    this.activeUserSqlCancel?.cancel();
    this.activeUserSqlCancel?.dispose();
    this.activeUserSqlCancel = null;
    this.activeResultEntryId = null;
    this.lastResultTabsSig = null;
    this.resultStore.dispose();
    this.attachedSourceAliases.clear();
    if (this.provider) {
      this.provider.dispose();
    } else if (this.gitDiffConfig) {
      try {
        this.gitDiffConfig.cleanupBase();
      } catch {
        /* ignore cleanup errors */
      }
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
