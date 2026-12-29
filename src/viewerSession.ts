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
import { isRemoteDatasetUri } from "./remoteDatasetUri";
import {
  resolveCellImageForValue,
  resolveColumnSparklines,
} from "./sessionHelpers";
import {
  createProviderForUri,
  inspectRemoteEngineSwitch,
  unwrapDuckDbProvider,
} from "./connectionResolver";
import { sessionRegistry } from "./sessionRegistry";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormats";
import { DuckDBProvider } from "./duckdbProvider";
import { formatVirtualDisplayLabel } from "./gitSupport";
import { quoteRemoteTable } from "./remoteDbProvider";
import {
  SCRATCHPAD_URI_SCHEME,
  formatScratchpadLabel,
  isSchemaMutatingSql,
} from "./scratchpadUri";
import {
  buildWrappedQuerySql,
  buildWrappedSortedSql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
  type DerivedResultSql,
} from "./resultState";
import {
  buildAiTables,
  performAiAttachSource,
  showAttachPicker,
  type SessionAttachHost,
} from "./sessionAttach";
import {
  SessionDiffController,
  type GitDiffSessionConfig,
  type SessionDiffHost,
} from "./sessionDiff";
import {
  clampCopyRange,
  exportSqlToFile,
  formatColumnLines,
  formatPageAsCsv,
  formatPageAsJson,
  formatRangeAsCsv,
  formatRangeAsJson,
  truncateAiPreviewRows,
} from "./sessionExport";
import { getViewerHtml } from "./viewerHtml";
import {
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildCellImageRowMap,
  buildWhereClauseSql,
  collectPageImageBadges,
  computeColumnSummaryInMemory,
  decodeImageDataUrl,
  extractHighlightSearch,
  filterRowsByColumnFilters,
  formatRangeAsTsv,
  imageMimeLabel,
  imageMimeToExt,
  normalizeMaxAutoColWidth,
  normalizePageSize,
  resolveSchemaTargetMode,
  runDuckDbChartQuery,
  sortRowsByColumn,
  truncatePageRows,
  type ChartResultMsg,
  type ColumnFilter,
  type ColumnInfo,
  type CopyRangeFormat,
  type DatasetStateMsg,
  type DeepLinkTarget,
  type EngineStateMsg,
  type ExtensionMessage,
  type GitContextMsg,
  type HighlightSearch,
  type QueryResultMsg,
  type SchemaInfo,
  type SettingsUpdatedMsg,
  type SortDir,
  type SqlDialect,
  type StoredCellImage,
  type ViewerSettings,
} from "./shared/types";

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
  private navGen = 0;
  private summaryGen = 0;
  private sparklineGen = 0;
  private lastSparklineSig: string | null = null;
  private chartGen = 0;
  private engineOverride?: "duckdb" | "native";
  private readonly attachedSourceAliases = new Map<string, string>();
  private activeResult: {
    id: number;
    source: ActiveResultSource;
    columns: ColumnInfo[];
    rows: unknown[][];
    originalRows: unknown[][];
    cellImageByRow: WeakMap<unknown[], Map<number, StoredCellImage>>;
    totalRows: number;
    totalRowsEstimated?: boolean;
    hasMore?: boolean;
    truncated: boolean;
    timeMs: number;
    page: number;
  } | null = null;
  private nextResultId = 1;
  private currentPageSize = PAGE_SIZE;
  private readonly diffCtrl: SessionDiffController = new SessionDiffController(
    this.getDiffHost()
  );

  private get cachedSchema(): SchemaInfo | null {
    return this.initState.kind === "ready" ? this.initState.schema : null;
  }

  private set cachedSchema(schema: SchemaInfo | null) {
    if (schema) {
      this.initState = {
        kind: "ready",
        gen: this.initState.kind === "ready" ? this.initState.gen : this.navGen,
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
        return session.currentPageSize;
      },
      setPageSize: (pageSize: number) => {
        session.currentPageSize = pageSize;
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
        session.collectActiveDatasetRows(limit),
      getActiveResultId: () => session.activeResult?.id ?? null,
      getMaxQueryRows: () => session.getMaxQueryRows(),
      postMessage: async (msg) => {
        await session.webview.postMessage(msg);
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
    private readonly gitDiffConfig?: GitDiffSessionConfig
  ) {
    this.currentPageSize = this.getDefaultPageSize();
    const displayPath = gitDiffConfig
      ? gitDiffConfig.workingFilePath
      : sourceUri.scheme === "file"
        ? sourceUri.fsPath
        : sourceUri.toString();
    const displayLabel = gitDiffConfig
      ? `${path.basename(gitDiffConfig.workingFilePath)} (${gitDiffConfig.baseDisplayRef} ↔ Working Tree)`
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
    const initGen = ++this.navGen;
    this.initState = { kind: "initializing", gen: initGen };
    this.initialStateSent = false;
    this.pendingTarget = initialTarget;
    this.prefetchedInitial = null;
    this.activeResult = null;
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
          () => this.disposed || this.navGen !== initGen
        );
        if (this.disposed || this.navGen !== initGen || !schema) return;
        this.initState = { kind: "ready", gen: initGen, schema };
      } else {
        this.provider = await createProviderForUri(
          this.sourceUri,
          this.engineOverride ? { engineOverride: this.engineOverride } : undefined
        );
        await this.provider.connect();
        this.onLabelResolved?.(this.provider.sourceLabel);
        const schema = await this.provider.getSchema({ lazyCounts: true });
        if (this.disposed || this.navGen !== initGen) return;
        this.initState = { kind: "ready", gen: initGen, schema };
      }
    } catch (err: unknown) {
      if (this.disposed || this.navGen !== initGen) return;
      this.initState = {
        kind: "error",
        gen: initGen,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (this.disposed || this.navGen !== initGen) return;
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
        const isStale = () => this.disposed || this.navGen !== initGen;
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
    return (
      this.sourceUri.scheme === "dripdb" ||
      Boolean(this.provider?.dialect)
    );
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

  private async switchEngine(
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

    const prevSource = this.activeResult?.source
      ? { ...this.activeResult.source }
      : null;
    const prevPage = this.activeResult?.page ?? 0;

    const opGen = ++this.navGen;
    const isStale = () => this.disposed || this.navGen !== opGen;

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
      this.activeResult = null;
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
          this.currentPageSize,
          isStale,
          prevFilters
        );
        if (!isStale()) {
          await this.postQueryResult(result, {
            source: prevSource,
            page: prevPage,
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
      prefetched !== null && prefetched.gen === this.navGen;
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
        if (computed && !this.disposed && this.navGen === prefetched.gen) {
          await this.postQueryResult(computed.result, {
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
        await this.postTargetError(prefetched.outcome.error);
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
      if (this.disposed || this.navGen !== prefetched.gen) return;
      if (!outcome.ok) {
        await this.postTargetError(outcome.error);
        return;
      }
      const computed = outcome.computed;
      if (computed) {
        await this.postQueryResult(computed.result, {
          source: computed.source,
          page: computed.page,
          highlightRow: computed.highlightRow,
          highlightColumn: computed.highlightColumn,
          highlightFieldPath: computed.highlightFieldPath,
          highlightSearch: computed.highlightSearch,
          executedSql: computed.executedSql,
          navGen: prefetched.gen,
        });
        if (this.disposed || this.navGen !== prefetched.gen) return;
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

  private deriveActiveSql(): DerivedResultSql | null {
    if (!this.activeResult) return null;
    return deriveActiveResultSql(
      this.activeResult.source,
      this.cachedSchema?.tables,
      this.provider?.engineKind,
      this.getSqlDialect()
    );
  }

  private async postQueryResult(
    result: IQueryResult,
    opts: {
      source: ActiveResultSource;
      page?: number;
      highlightRow?: number;
      highlightColumn?: string;
      highlightFieldPath?: string;
      highlightSearch?: HighlightSearch;
      executedSql?: string;
      initialFilters?: ColumnFilter[];
      initialSort?: { colIdx: number; dir: SortDir };
      navGen?: number;
    }
  ): Promise<void> {
    const hostPaginated = opts.source.kind === "query";
    const maxRows = this.getMaxQueryRows();
    const cappedByHost =
      hostPaginated && result.rows.length > maxRows;
    const storedRows = cappedByHost
      ? result.rows.slice(0, maxRows)
      : result.rows;
    const filteredRows = opts.initialFilters?.length
      ? filterRowsByColumnFilters(storedRows, result.columns, opts.initialFilters)
      : storedRows;
    const displayRows = opts.initialSort
      ? sortRowsByColumn(
          filteredRows,
          opts.initialSort.colIdx,
          result.columns[opts.initialSort.colIdx].type,
          opts.initialSort.dir
        )
      : filteredRows;
    const truncated = Boolean(result.truncated || cappedByHost);
    const totalRows = hostPaginated ? displayRows.length : result.totalRows;
    const page = opts.page ?? 0;
    const pageSize = this.currentPageSize;
    const id = this.nextResultId++;
    const derived = deriveActiveResultSql(
      opts.source,
      this.cachedSchema?.tables,
      this.provider?.engineKind,
      this.getSqlDialect()
    );

    this.diffCtrl.clearTransientOnQueryResult();
    this.sparklineGen++;
    this.chartGen++;
    const cellImageByRow = buildCellImageRowMap(result.rows, result.cellImages);
    this.activeResult = {
      id,
      source: opts.source,
      columns: result.columns,
      rows: displayRows,
      originalRows: storedRows,
      cellImageByRow,
      totalRows,
      totalRowsEstimated: result.totalRowsEstimated,
      hasMore: result.hasMore,
      truncated,
      timeMs: result.timeMs,
      page,
    };

    const pageRows = hostPaginated
      ? displayRows.slice(page * pageSize, (page + 1) * pageSize)
      : displayRows;
    const imageCells = collectPageImageBadges(pageRows, cellImageByRow);
    const { rows: wireRows, truncatedCells } = truncatePageRows(pageRows);
    const sparklinesAutoPaused = this.getSparklinesAutoPaused(
      opts.source,
      pageRows.length,
      totalRows,
      result.hasMore
    );

    const msg: QueryResultMsg = {
      type: "queryResult",
      resultId: id,
      columns: result.columns,
      rows: wireRows,
      totalRows,
      totalRowsEstimated: result.totalRowsEstimated,
      hasMore: result.hasMore,
      truncated: truncated || undefined,
      truncatedCells: truncatedCells.length > 0 ? truncatedCells : undefined,
      imageCells: imageCells.length > 0 ? imageCells : undefined,
      ...(sparklinesAutoPaused ? { sparklinesAutoPaused } : {}),
      timeMs: result.timeMs,
      table: opts.source.kind === "table" ? opts.source.table : undefined,
      contextTable:
        opts.source.kind === "query" ? opts.source.contextTable : undefined,
      page,
      pageSize,
      sortColumn: opts.source.sortColumn,
      sortDir: opts.source.sortDir,
      filters: opts.source.filters?.length ? opts.source.filters : undefined,
      highlightRow: opts.highlightRow,
      highlightColumn: opts.highlightColumn,
      highlightFieldPath: opts.highlightFieldPath,
      highlightSearch: opts.highlightSearch,
      executedSql: opts.executedSql,
      activeSql: derived.activeSql,
      exportSql: derived.exportSql,
      canExport: derived.canExport,
    };
    await this.webview.postMessage(msg);

    if (
      opts.source.kind === "table" &&
      result.totalRowsEstimated &&
      result.hasMore &&
      !this.isRemoteSession()
    ) {
      const expectedGen = opts.navGen ?? this.navGen;
      void this.runBackgroundRowCount(
        opts.source.table,
        id,
        opts.source.filters,
        expectedGen
      );
    }
  }

  private async runBackgroundRowCount(
    table: string,
    resultId: number,
    filters: readonly ColumnFilter[] | undefined,
    expectedGen: number
  ): Promise<void> {
    if (
      this.disposed ||
      !this.provider ||
      this.navGen !== expectedGen ||
      this.activeResult?.id !== resultId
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
        this.disposed ||
        this.navGen !== expectedGen ||
        this.activeResult?.id !== resultId ||
        !Number.isFinite(count) ||
        count < 0
      ) {
        return;
      }
      this.activeResult.totalRows = count;
      this.activeResult.totalRowsEstimated = false;
      this.activeResult.hasMore =
        (this.activeResult.page + 1) * this.currentPageSize < count;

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
      if (this.disposed || this.navGen !== expectedGen) return;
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

  private async postHostPaginatedPage(requestedPage: number): Promise<void> {
    if (!this.activeResult || this.activeResult.source.kind !== "query") return;
    const pageSize = this.currentPageSize;
    const totalPages = Math.max(
      1,
      Math.ceil(this.activeResult.totalRows / pageSize)
    );
    const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
    this.activeResult.page = page;
    const start = page * pageSize;
    const pageRows = this.activeResult.rows.slice(start, start + pageSize);
    const imageCells = collectPageImageBadges(
      pageRows,
      this.activeResult.cellImageByRow
    );
    const { rows: wireRows, truncatedCells } = truncatePageRows(pageRows);
    const derived = deriveActiveResultSql(
      this.activeResult.source,
      this.cachedSchema?.tables,
      this.provider?.engineKind,
      this.getSqlDialect()
    );
    await this.webview.postMessage({
      type: "queryResult",
      resultId: this.activeResult.id,
      columns: this.activeResult.columns,
      rows: wireRows,
      totalRows: this.activeResult.totalRows,
      truncated: this.activeResult.truncated || undefined,
      truncatedCells: truncatedCells.length > 0 ? truncatedCells : undefined,
      imageCells: imageCells.length > 0 ? imageCells : undefined,
      timeMs: this.activeResult.timeMs,
      contextTable: this.activeResult.source.contextTable,
      page,
      pageSize,
      sortColumn: this.activeResult.source.sortColumn ?? "",
      sortDir: this.activeResult.source.sortDir,
      filters: this.activeResult.source.filters?.length
        ? this.activeResult.source.filters
        : undefined,
      activeSql: derived.activeSql,
      exportSql: derived.exportSql,
      canExport: derived.canExport,
    });
  }

  private async collectActiveDatasetRows(limit: number): Promise<{
    resultId: number;
    columns: ColumnInfo[];
    rows: unknown[][];
    totalRows: number;
    truncated: boolean;
    label: string;
  } | null> {
    if (!this.activeResult || !this.provider) return null;
    const active = this.activeResult;
    const source = active.source;
    const label =
      source.kind === "table"
        ? source.table
        : source.contextTable
          ? `query (${source.contextTable})`
          : "query result";

    if (source.kind === "query") {
      const rows = active.rows.slice(0, limit);
      const truncated = Boolean(active.truncated || active.rows.length > limit);
      return {
        resultId: active.id,
        columns: active.columns,
        rows,
        totalRows: active.totalRows,
        truncated,
        label,
      };
    }

    if (
      active.page === 0 &&
      (active.hasMore === false ||
        (active.totalRows >= 0 &&
          !active.totalRowsEstimated &&
          active.totalRows <= active.rows.length))
    ) {
      const rows = active.rows.slice(0, limit);
      const truncated = active.rows.length > limit;
      return {
        resultId: active.id,
        columns: active.columns,
        rows,
        totalRows: active.totalRows,
        truncated,
        label,
      };
    }

    if (this.provider.engineKind === "duckdb") {
      const fullTableSql = deriveActiveResultSql(
        source,
        this.cachedSchema?.tables,
        "duckdb"
      ).exportSql!;
      const res = await this.provider.runQuery(fullTableSql, limit);
      const truncated = Boolean(
        res.truncated || active.totalRows > res.rows.length
      );
      return {
        resultId: active.id,
        columns: res.columns.length > 0 ? res.columns : active.columns,
        rows: res.rows,
        totalRows: active.totalRows,
        truncated,
        label,
      };
    }

    const fetchSize = Math.min(limit, 1000);
    const res = await this.provider.getTableData(
      source.table,
      0,
      source.sortColumn,
      source.sortDir,
      undefined,
      fetchSize,
      undefined,
      source.filters
    );
    return {
      resultId: active.id,
      columns: res.columns.length > 0 ? res.columns : active.columns,
      rows: res.rows,
      totalRows: res.totalRows,
      truncated: res.totalRows > res.rows.length,
      label,
    };
  }

  private async postTargetError(err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    if (/interrupt/i.test(message)) {
      await this.webview.postMessage({ type: "queryCancelled" });
    } else {
      await this.webview.postMessage({ type: "error", message });
    }
  }

  private async computeTargetResult(
    target: DeepLinkTarget,
    isStale: () => boolean
  ): Promise<ComputedTargetResult | null> {
    if (!this.provider) return null;
    const isDuckDb = this.provider.engineKind === "duckdb";
    const pageSize = this.currentPageSize;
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
    const myGen = ++this.navGen;
    const isStale = () => this.disposed || this.navGen !== myGen;
    try {
      const computed = await this.computeTargetResult(target, isStale);
      if (!computed || isStale()) return;
      await this.postQueryResult(computed.result, {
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
      await this.postTargetError(err);
    }
  }

  private async handleMessage(msg: ExtensionMessage): Promise<void> {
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
            opGen = ++this.navGen;
          }
          const isStale = () =>
            this.disposed || (isRefresh && this.navGen !== opGen);
          const prev =
            isRefresh && this.activeResult
              ? {
                  source: { ...this.activeResult.source },
                  page: this.activeResult.page,
                }
              : null;
          const prevGitDiff = isRefresh && this.gitDiffConfig
            ? this.diffCtrl.captureGitRefreshState()
            : null;
          if (isRefresh) {
            this.activeResult = null;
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
                this.currentPageSize,
                isStale,
                prevFilters
              );
              if (isStale()) break;
              if (page > 0 && result.rows.length === 0 && result.totalRows > 0) {
                page = Math.max(
                  0,
                  Math.ceil(result.totalRows / this.currentPageSize) - 1
                );
                result = await this.provider.getTableData(
                  prevSource.table,
                  page,
                  prevSource.sortColumn,
                  prevSource.sortDir,
                  undefined,
                  this.currentPageSize,
                  isStale,
                  prevFilters
                );
                if (isStale()) break;
              }
              await this.postQueryResult(result, {
                source: prevSource,
                page,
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
                  await this.postQueryResult(result, {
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
                  });
                } else {
                  await this.postQueryResult(result, {
                    source: {
                      kind: "query",
                      baseSql,
                      contextTable: ctxTable,
                      filters: prevFilters,
                    },
                    initialFilters,
                  });
                }
              } else if (prevSource.sortColumn && prevSource.sqlAlreadySorted) {
                await this.postQueryResult(result, {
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
                });
              } else {
                await this.postQueryResult(result, {
                  source: {
                    kind: "query",
                    baseSql,
                    contextTable: ctxTable,
                    filters: prevFilters,
                  },
                  initialFilters,
                });
              }
            } else if (schema.tables.length > 0) {
              await this.applyTarget({ table: schema.tables[0].name });
            }
          }
          break;
        }
        case "selectTable": {
          if (!this.provider) break;
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          const sortColumn = msg.sortColumn || undefined;
          const sortDir = msg.sortDir;
          const filters =
            Array.isArray(msg.filters) && msg.filters.length > 0
              ? msg.filters
              : undefined;
          const result = await this.provider.getTableData(
            msg.table,
            msg.page ?? 0,
            sortColumn,
            sortDir,
            undefined,
            this.currentPageSize,
            isStale,
            filters
          );
          if (isStale()) break;
          await this.postQueryResult(result, {
            source: {
              kind: "table",
              table: msg.table,
              sortColumn,
              sortDir,
              filters,
            },
            page: msg.page ?? 0,
          });
          if (isStale()) break;
          if (msg.table && !filters?.length) {
            await this.maybeUpdateLazySchema(msg.table, result);
          }
          break;
        }
        case "runQuery": {
          if (!this.provider) break;
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
          if (!msg.skipHistory) {
            this.addToHistory(msg.sql);
          }
          const filters =
            Array.isArray(msg.filters) && msg.filters.length > 0
              ? msg.filters
              : undefined;
          const wrappable = isWrappableSelectSql(msg.sql);
          const execSql =
            filters && wrappable
              ? buildWrappedQuerySql(msg.sql, {
                  filters,
                  dialect: this.getSqlDialect(),
                })!
              : msg.sql;
          const result = await this.provider.runQuery(
            execSql,
            this.getMaxQueryRows()
          );
          if (isStale()) break;
          const reqSortCol = msg.sortColumn || undefined;
          const sortColIdx = reqSortCol
            ? result.columns.findIndex((c) => c.name === reqSortCol)
            : -1;
          const sortDir: SortDir | undefined =
            sortColIdx !== -1
              ? msg.sortDir === "DESC"
                ? "DESC"
                : "ASC"
              : undefined;
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: msg.sql,
              contextTable: msg.contextTable,
              sortColumn: sortColIdx !== -1 ? reqSortCol : undefined,
              sortDir,
              sqlAlreadySorted: false,
              filters,
            },
            initialFilters: filters && !wrappable ? filters : undefined,
            initialSort:
              sortColIdx !== -1 && sortDir
                ? { colIdx: sortColIdx, dir: sortDir }
                : undefined,
          });
          if (
            isSchemaMutatingSql(msg.sql) &&
            this.provider.engineKind === "duckdb" &&
            !isStale()
          ) {
            const refreshedSchema = await this.provider.getSchema({
              lazyCounts: true,
            });
            if (!isStale()) {
              this.cachedSchema = refreshedSchema;
              await this.webview.postMessage({
                type: "schemaLoaded",
                schema: refreshedSchema,
              });
            }
          }
          break;
        }
        case "cancelQuery": {
          this.provider?.interrupt?.();
          break;
        }
        case "getQueryPage": {
          if (
            !this.activeResult ||
            this.activeResult.source.kind !== "query" ||
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          const requested =
            typeof msg.page === "number" ? Math.floor(msg.page) : 0;
          await this.postHostPaginatedPage(requested);
          break;
        }
        case "filterQueryResult": {
          if (
            !this.activeResult ||
            this.activeResult.source.kind !== "query" ||
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
          const filters = Array.isArray(msg.filters) ? msg.filters : [];
          const nextFilters = filters.length > 0 ? filters : undefined;
          const querySource = this.activeResult.source;
          const dialect = this.getSqlDialect();

          if (msg.applyToSql) {
            if (
              !this.provider ||
              !querySource.baseSql ||
              !isWrappableSelectSql(querySource.baseSql)
            ) {
              break;
            }
            const needsSort = Boolean(
              querySource.sortColumn && !querySource.sqlAlreadySorted
            );
            const bakedSql = buildWrappedQuerySql(querySource.baseSql, {
              filters: nextFilters,
              sortColumn: needsSort ? querySource.sortColumn : undefined,
              sortDir: querySource.sortDir,
              dialect,
            });
            if (!bakedSql) break;
            this.addToHistory(bakedSql);
            const result = await this.provider.runQuery(
              bakedSql,
              this.getMaxQueryRows()
            );
            if (isStale()) break;
            await this.postQueryResult(result, {
              source: {
                kind: "query",
                baseSql: bakedSql,
                contextTable: querySource.contextTable,
                sortColumn: querySource.sortColumn,
                sortDir: querySource.sortDir,
                sqlAlreadySorted: Boolean(querySource.sortColumn),
              },
              executedSql: bakedSql,
            });
            break;
          }

          if (
            this.provider &&
            querySource.baseSql &&
            isWrappableSelectSql(querySource.baseSql)
          ) {
            const execSql = nextFilters
              ? buildWrappedQuerySql(querySource.baseSql, {
                  filters: nextFilters,
                  dialect,
                })!
              : querySource.baseSql;
            const result = await this.provider.runQuery(
              execSql,
              this.getMaxQueryRows()
            );
            if (isStale()) break;
            const sortCol = querySource.sortColumn;
            const sortColIdx =
              sortCol && !querySource.sqlAlreadySorted
                ? result.columns.findIndex((c) => c.name === sortCol)
                : -1;
            const sortDir: SortDir | undefined =
              sortColIdx !== -1
                ? querySource.sortDir === "DESC"
                  ? "DESC"
                  : "ASC"
                : querySource.sqlAlreadySorted
                  ? querySource.sortDir
                  : undefined;
            await this.postQueryResult(result, {
              source: {
                kind: "query",
                baseSql: querySource.baseSql,
                contextTable: querySource.contextTable,
                sortColumn:
                  sortColIdx !== -1 || querySource.sqlAlreadySorted
                    ? sortCol
                    : undefined,
                sortDir,
                sqlAlreadySorted: querySource.sqlAlreadySorted,
                filters: nextFilters,
              },
              initialSort:
                sortColIdx !== -1 && sortDir
                  ? { colIdx: sortColIdx, dir: sortDir }
                  : undefined,
            });
            break;
          }

          const filtered = filterRowsByColumnFilters(
            this.activeResult.originalRows,
            this.activeResult.columns,
            nextFilters
          );
          if (querySource.sortColumn) {
            const colIdx = this.activeResult.columns.findIndex(
              (c) => c.name === querySource.sortColumn
            );
            if (colIdx !== -1) {
              const dir: SortDir = querySource.sortDir === "DESC" ? "DESC" : "ASC";
              this.activeResult.rows = sortRowsByColumn(
                filtered,
                colIdx,
                this.activeResult.columns[colIdx].type,
                dir
              );
            } else {
              this.activeResult.rows = filtered;
            }
          } else {
            this.activeResult.rows = filtered;
          }
          this.activeResult.totalRows = this.activeResult.rows.length;
          querySource.filters = nextFilters;
          await this.postHostPaginatedPage(0);
          break;
        }
        case "sortQueryResult": {
          if (
            !this.activeResult ||
            this.activeResult.source.kind !== "query" ||
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const querySource = this.activeResult.source;
          if (msg.wrapInSql && msg.sortColumn) {
            if (!this.provider || this.provider.engineKind !== "duckdb") {
              break;
            }
            const derived = deriveActiveResultSql(
              querySource,
              this.cachedSchema?.tables,
              "duckdb"
            );
            if (!derived.canWrapSortInSql || !querySource.baseSql) {
              break;
            }
            const dir: SortDir = msg.sortDir === "DESC" ? "DESC" : "ASC";
            const wrappedSql = buildWrappedQuerySql(querySource.baseSql, {
              filters: querySource.filters,
              sortColumn: msg.sortColumn,
              sortDir: dir,
              dialect: "duckdb",
            });
            if (!wrappedSql) break;
            this.addToHistory(wrappedSql);
            const result = await this.provider.runQuery(
              wrappedSql,
              this.getMaxQueryRows()
            );
            await this.postQueryResult(result, {
              source: {
                kind: "query",
                baseSql: wrappedSql,
                contextTable: querySource.contextTable,
                sortColumn: msg.sortColumn,
                sortDir: dir,
                sqlAlreadySorted: true,
              },
              executedSql: wrappedSql,
            });
            break;
          }

          const baseRows =
            querySource.filters?.length &&
            (!querySource.baseSql || !isWrappableSelectSql(querySource.baseSql))
              ? filterRowsByColumnFilters(
                  this.activeResult.originalRows,
                  this.activeResult.columns,
                  querySource.filters
                )
              : this.activeResult.originalRows;

          if (!msg.sortColumn) {
            this.activeResult.rows = baseRows;
            this.activeResult.totalRows = baseRows.length;
            querySource.sortColumn = undefined;
            querySource.sortDir = undefined;
            querySource.sqlAlreadySorted = false;
          } else {
            const colIdx = this.activeResult.columns.findIndex(
              (c) => c.name === msg.sortColumn
            );
            if (colIdx === -1) break;
            const dir: SortDir = msg.sortDir === "DESC" ? "DESC" : "ASC";
            this.activeResult.rows = sortRowsByColumn(
              baseRows,
              colIdx,
              this.activeResult.columns[colIdx].type,
              dir
            );
            this.activeResult.totalRows = this.activeResult.rows.length;
            querySource.sortColumn = msg.sortColumn;
            querySource.sortDir = dir;
            querySource.sqlAlreadySorted = false;
          }
          await this.postHostPaginatedPage(0);
          break;
        }
        case "copyColumn": {
          if (!this.activeResult || typeof msg.col !== "number") break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          if (
            msg.col < 0 ||
            msg.col >= this.activeResult.columns.length
          ) {
            break;
          }
          const pageRows = this.getActivePageRows();
          const lines = formatColumnLines(
            pageRows,
            msg.col,
            Boolean(msg.unique)
          );
          await vscode.env.clipboard.writeText(lines.join("\n"));
          await this.webview.postMessage({
            type: "copied",
            message: msg.unique
              ? `Copied ${lines.length.toLocaleString()} unique value${lines.length !== 1 ? "s" : ""} (current page)`
              : `Copied ${lines.length.toLocaleString()} value${lines.length !== 1 ? "s" : ""} (current page)`,
          });
          break;
        }
        case "getCellValue": {
          if (
            !this.activeResult ||
            this.activeResult.id !== msg.resultId ||
            typeof msg.row !== "number" ||
            typeof msg.col !== "number"
          ) {
            break;
          }
          const fullRowIdx =
            this.activeResult.source.kind === "query"
              ? this.activeResult.page * this.currentPageSize + msg.row
              : msg.row;
          const rowArr = this.activeResult.rows[fullRowIdx];
          const val = rowArr?.[msg.col];
          const storedImg = rowArr
            ? this.activeResult.cellImageByRow.get(rowArr)?.get(msg.col)
            : undefined;
          const { image, imageOmittedReason } = await resolveCellImageForValue({
            storedImg,
            rawValue: val,
            provider: this.provider,
            tableSource:
              this.activeResult.source.kind === "table"
                ? {
                    table: this.activeResult.source.table,
                    filters: this.activeResult.source.filters,
                    sortColumn: this.activeResult.source.sortColumn,
                    sortDir: this.activeResult.source.sortDir,
                    offset:
                      this.activeResult.page * this.currentPageSize + msg.row,
                  }
                : undefined,
            columnName: this.activeResult.columns[msg.col]?.name,
            schemaTables: this.cachedSchema?.tables,
          });

          await this.webview.postMessage({
            type: "cellValue",
            resultId: this.activeResult.id,
            row: msg.row,
            col: msg.col,
            value: val === null || val === undefined ? null : String(val),
            ...(image ? { image } : {}),
            ...(imageOmittedReason ? { imageOmittedReason } : {}),
          });
          break;
        }
        case "copyPage": {
          if (!this.activeResult) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const format = msg.format === "json" ? "json" : "csv";
          const pageRows = this.getActivePageRows();
          const text =
            format === "json"
              ? formatPageAsJson(this.activeResult.columns, pageRows)
              : formatPageAsCsv(this.activeResult.columns, pageRows);
          await vscode.env.clipboard.writeText(text);
          await this.webview.postMessage({
            type: "copied",
            message: `Copied ${pageRows.length.toLocaleString()} row${pageRows.length !== 1 ? "s" : ""} (current page) as ${format.toUpperCase()}`,
          });
          break;
        }
        case "copyRange": {
          if (!this.activeResult || !msg.range) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const pageRows = this.getActivePageRows();
          const colCountTotal = this.activeResult.columns.length;
          if (pageRows.length === 0 || colCountTotal === 0) break;

          const clamped = clampCopyRange(
            msg.range,
            pageRows.length,
            colCountTotal
          );
          const format: CopyRangeFormat =
            msg.format === "csv" || msg.format === "json" ? msg.format : "tsv";
          const includeHeaders =
            format === "csv"
              ? msg.includeHeaders !== false
              : Boolean(msg.includeHeaders);
          const text =
            format === "json"
              ? formatRangeAsJson(pageRows, this.activeResult.columns, clamped)
              : format === "csv"
                ? formatRangeAsCsv(
                    pageRows,
                    this.activeResult.columns,
                    clamped,
                    { includeHeaders }
                  )
                : formatRangeAsTsv(
                    pageRows,
                    this.activeResult.columns,
                    clamped,
                    { includeHeaders }
                  );
          await vscode.env.clipboard.writeText(text);
          const rowCount = clamped.maxRow - clamped.minRow + 1;
          const colCount = clamped.maxCol - clamped.minCol + 1;
          const isFullRows = colCount === colCountTotal;
          const jsonLabel = isFullRows
            ? rowCount === 1
              ? "row"
              : `${rowCount} rows`
            : `${rowCount}×${colCount} cells`;
          const message =
            format === "json"
              ? `Copied ${jsonLabel} as JSON`
              : format === "csv"
                ? includeHeaders
                  ? `Copied ${rowCount}×${colCount} cells + headers as CSV`
                  : `Copied ${rowCount}×${colCount} cells as CSV`
                : rowCount === 1 && colCount === 1 && !includeHeaders
                  ? "Copied cell"
                  : includeHeaders
                    ? `Copied ${rowCount}×${colCount} cells + headers as TSV`
                    : `Copied ${rowCount}×${colCount} cells as TSV`;
          await this.webview.postMessage({ type: "copied", message });
          break;
        }
        case "countTableRows": {
          if (!this.provider || !msg.table) break;
          const table = msg.table;
          const activeTableSource =
            this.activeResult?.source.kind === "table" &&
            this.activeResult.source.table === table
              ? this.activeResult.source
              : null;
          const activeFilters = activeTableSource?.filters?.length
            ? activeTableSource.filters
            : undefined;
          if (activeFilters) {
            const dialect = this.getSqlDialect();
            const quotedTable =
              this.provider.engineKind === "native"
                ? quoteRemoteTable(table, this.provider.dialect ?? "mysql")
                : quoteTableRef(table, this.cachedSchema?.tables);
            const whereSql = buildWhereClauseSql(activeFilters, { dialect });
            const countSql =
              dialect === "duckdb"
                ? `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable} ${whereSql}`
                : `SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereSql}`;
            const res = await this.provider.runQuery(countSql, 1);
            const count = Number(res.rows[0]?.[0] ?? 0);
            if (this.activeResult && activeTableSource) {
              this.activeResult.totalRows = count;
              this.activeResult.totalRowsEstimated = false;
              this.activeResult.hasMore =
                (this.activeResult.page + 1) * this.currentPageSize < count;
            }
            await this.webview.postMessage({
              type: "tableCountUpdated",
              table,
              rowCount: count,
              rowCountEstimated: false,
              resultId: msg.resultId ?? this.activeResult?.id,
            });
            break;
          }

          let count: number;
          if (this.provider.countTableRows) {
            count = await this.provider.countTableRows(table);
          } else {
            const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
            const res = await this.provider.runQuery(
              `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable}`,
              1
            );
            count = Number(res.rows[0]?.[0] ?? 0);
          }
          if (this.cachedSchema) {
            const entry = this.cachedSchema.tables.find((t) => t.name === table);
            if (entry) {
              entry.rowCount = count;
              entry.rowCountEstimated = false;
              await this.webview.postMessage({
                type: "schemaLoaded",
                schema: this.cachedSchema,
              });
            }
          }
          if (
            this.activeResult &&
            this.activeResult.source.kind === "table" &&
            this.activeResult.source.table === table
          ) {
            this.activeResult.totalRows = count;
            this.activeResult.totalRowsEstimated = false;
            this.activeResult.hasMore =
              (this.activeResult.page + 1) * this.currentPageSize < count;
          }
          await this.webview.postMessage({
            type: "tableCountUpdated",
            table,
            rowCount: count,
            rowCountEstimated: false,
            resultId: msg.resultId ?? this.activeResult?.id,
          });
          break;
        }
        case "getChartQuery": {
          if (!this.activeResult || !this.provider) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          if (this.provider.engineKind === "native") {
            const chartErrMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              error: "Charts require the DuckDB engine.",
            };
            await this.webview.postMessage(chartErrMsg);
            break;
          }
          const myChartGen = ++this.chartGen;
          const isStale = () =>
            this.disposed ||
            this.chartGen !== myChartGen ||
            this.activeResult?.id !== resultId;
          try {
            const result = await runDuckDbChartQuery({
              runner: (sql, maxRows) => this.provider!.runQuery(sql, maxRows),
              source: this.activeResult.source,
              columns: this.activeResult.columns,
              schemaTables: this.cachedSchema?.tables,
              request: msg.request,
              isStale,
            });
            if (isStale()) break;
            const chartMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              result,
            };
            await this.webview.postMessage(chartMsg);
          } catch (chartErr: unknown) {
            if (isStale()) break;
            const chartErrMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              error:
                chartErr instanceof Error ? chartErr.message : String(chartErr),
            };
            await this.webview.postMessage(chartErrMsg);
          }
          break;
        }
        case "takeSnapshot": {
          await this.diffCtrl.handleTakeSnapshot(msg);
          break;
        }
        case "compareSnapshot": {
          await this.diffCtrl.handleCompareSnapshot(msg);
          break;
        }
        case "getDiffPage": {
          await this.diffCtrl.handleGetDiffPage(msg);
          break;
        }
        case "updateDiffOptions": {
          await this.diffCtrl.handleUpdateDiffOptions(msg);
          break;
        }
        case "compareTables": {
          await this.diffCtrl.handleCompareTables(msg.leftTable, msg.rightTable);
          break;
        }
        case "promptCompareTable": {
          await this.diffCtrl.handlePromptCompareTable(msg.table);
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
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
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
              this.currentPageSize,
              isStale
            );
            if (isStale()) break;
            await this.postQueryResult(result, {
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
        case "summarize": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            const switched = await this.ensureDuckDbEngineForAction(
              "Profiling a table (SUMMARIZE)"
            );
            if (!switched) {
              await this.webview.postMessage({ type: "queryCancelled" });
              break;
            }
          }
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
          const sql = `SUMMARIZE ${quoteTableRef(msg.table, this.cachedSchema?.tables)}`;
          const result = await this.provider.runQuery(sql, this.getMaxQueryRows());
          if (isStale()) break;
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: sql,
              contextTable: msg.table,
            },
          });
          break;
        }
        case "describeTable": {
          if (!this.provider) break;
          opGen = ++this.navGen;
          const isStale = () => this.disposed || this.navGen !== opGen;
          const isNative =
            this.provider.engineKind === "native" && this.provider.describeTable;
          const sql = isNative
            ? undefined
            : `DESCRIBE ${quoteTableRef(msg.table, this.cachedSchema?.tables)}`;
          const result = isNative
            ? await this.provider.describeTable!(msg.table)
            : await this.provider.runQuery(sql!, this.getMaxQueryRows());
          if (isStale()) break;
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: sql,
              contextTable: msg.table,
            },
          });
          break;
        }
        case "exportToFile": {
          if (!this.provider) break;
          if (
            msg.resultId !== undefined &&
            (!this.activeResult || this.activeResult.id !== msg.resultId)
          ) {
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
          const derived = this.deriveActiveSql();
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
        case "getHistory": {
          const history = this.context.globalState.get<string[]>(
            HISTORY_KEY,
            []
          );
          await this.webview.postMessage({
            type: "historyLoaded",
            history,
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
        case "getColumnSummary": {
          if (!this.activeResult) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          const col = this.activeResult.columns.find(
            (c) => c.name === msg.column
          );
          if (!col) {
            await this.webview.postMessage({
              type: "columnSummary",
              resultId,
              column: msg.column,
              error: `Column "${msg.column}" is not in the active result.`,
            });
            break;
          }
          const mySummaryGen = ++this.summaryGen;
          const isStale = () =>
            this.disposed ||
            this.summaryGen !== mySummaryGen ||
            this.activeResult?.id !== resultId;

          if (this.activeResult.source.kind === "query") {
            const summary = computeColumnSummaryInMemory(
              this.activeResult.rows,
              this.activeResult.columns,
              col.name,
              {
                scope: "query",
                truncated: this.activeResult.truncated,
              }
            );
            if (!isStale() && summary) {
              await this.webview.postMessage({
                type: "columnSummary",
                resultId,
                column: col.name,
                summary,
              });
            }
            break;
          }

          if (!this.provider) break;
          try {
            const summary = await computeTableColumnSummary({
              provider: this.provider,
              table: this.activeResult.source.table,
              column: col.name,
              columnType: col.type,
              schemaTables: this.cachedSchema?.tables,
              filters: this.activeResult.source.filters,
              isStale,
            });
            if (isStale()) break;
            await this.webview.postMessage({
              type: "columnSummary",
              resultId,
              column: col.name,
              summary,
            });
          } catch (sumErr: unknown) {
            if (isStale()) break;
            await this.webview.postMessage({
              type: "columnSummary",
              resultId,
              column: col.name,
              error:
                sumErr instanceof Error ? sumErr.message : String(sumErr),
            });
          }
          break;
        }
        case "getColumnSparklines": {
          if (!this.activeResult) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          const reqMode = msg.mode ?? "auto";
          const reqAllowRemote = Boolean(msg.allowRemoteScan);
          const sparklineSig = `${resultId}|${reqMode}|${reqAllowRemote ? 1 : 0}`;
          const mySparklineGen =
            this.lastSparklineSig === sparklineSig
              ? this.sparklineGen
              : ++this.sparklineGen;
          this.lastSparklineSig = sparklineSig;
          const isStale = () =>
            this.disposed ||
            this.sparklineGen !== mySparklineGen ||
            this.activeResult?.id !== resultId;

          const duckSpark = unwrapDuckDbProvider(this.provider);
          const isRemoteDataset =
            isRemoteDatasetUri(this.sourceUri.toString()) ||
            Boolean(duckSpark && isRemoteDatasetUri(duckSpark.filePath));
          const isRemote =
            !this.provider ||
            this.provider.dialect !== undefined ||
            isRemoteDataset;

          await resolveColumnSparklines({
            sourceKind: this.activeResult.source.kind,
            table:
              this.activeResult.source.kind === "table"
                ? this.activeResult.source.table
                : undefined,
            filters: this.activeResult.source.filters,
            columns: this.activeResult.columns,
            rows: this.activeResult.rows,
            totalRows: this.activeResult.totalRows,
            totalRowsEstimated: this.activeResult.totalRowsEstimated,
            hasMore: this.activeResult.hasMore,
            requestedColumns: Array.isArray(msg.columns)
              ? msg.columns
              : undefined,
            allowRemoteScan: reqAllowRemote,
            mode: reqMode,
            isRemote,
            provider: this.provider,
            schemaTables: this.cachedSchema?.tables,
            isStale,
            postBatch: async (sparklines) => {
              await this.webview.postMessage({
                type: "columnSparklines",
                resultId,
                sparklines,
                ...(msg.requestGen !== undefined
                  ? { requestGen: msg.requestGen }
                  : {}),
              });
            },
          });
          break;
        }
      }
    } catch (err: unknown) {
      if (this.disposed || (opGen !== undefined && this.navGen !== opGen)) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/interrupt/i.test(message)) {
        await this.webview.postMessage({ type: "queryCancelled" });
      } else {
        await this.webview.postMessage({ type: "error", message });
      }
    }
  }

  private getActivePageRows(): unknown[][] {
    if (!this.activeResult) return [];
    if (this.activeResult.source.kind !== "query") {
      return this.activeResult.rows;
    }
    const pageSize = this.currentPageSize;
    return this.activeResult.rows.slice(
      this.activeResult.page * pageSize,
      (this.activeResult.page + 1) * pageSize
    );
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
          !this.activeResult &&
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
      includeSampleRows && this.activeResult && maxSampleRows > 0
        ? {
            columns: this.activeResult.columns,
            totalRows: this.activeResult.totalRows,
            truncated: this.activeResult.truncated || undefined,
            sampleRows: truncateAiPreviewRows(
              this.activeResult.rows.slice(0, maxSampleRows)
            ),
          }
        : undefined;

    const derived = this.deriveActiveSql();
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
        this.getMaxQueryRows()
      );
      await this.postQueryResult(result, {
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
    this.navGen++;
    this.sparklineGen++;
    this.chartGen++;
    this.prefetchedInitial = null;
    this.activeResult = null;
    this.diffCtrl.clearAll();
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
