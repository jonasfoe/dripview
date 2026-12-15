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
import { computeTableColumnSummary } from "./columnSummary";
import {
  createProviderForUri,
  inspectRemoteEngineSwitch,
} from "./connectionResolver";
import { sessionRegistry } from "./sessionRegistry";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import {
  buildDuckDbDiffPlan,
  computeSingleSideDuckDbDiffSummary,
  decodeDuckDbDiffPageRows,
  describeDuckDbRelation,
  detectDuckDbAutoKey,
  fetchSingleSideDuckDbDiffPage,
  pairGitDiffTables,
  type DuckDbDiffPlan,
  type PairedDiffTable,
} from "./duckdbDiff";
import { isSqliteFile, quoteIdent, quoteTableRef } from "./duckdbFormats";
import { DuckDBProvider } from "./duckdbProvider";
import { formatVirtualDisplayLabel } from "./gitSupport";
import { quoteRemoteTable } from "./remoteDbProvider";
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
  clampCopyRange,
  exportSqlToFile,
  formatColumnLines,
  formatPageAsCsv,
  formatPageAsJson,
  truncateAiPreviewRows,
} from "./sessionExport";
import { getViewerHtml } from "./viewerHtml";
import {
  CHART_MAX_ROWS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  buildWhereClauseSql,
  computeColumnSummaryInMemory,
  computeTableDiff,
  detectInMemoryAutoKey,
  extractHighlightSearch,
  filterRowsByColumnFilters,
  formatRangeAsTsv,
  normalizeMaxAutoColWidth,
  normalizePageSize,
  resolveSchemaTargetMode,
  sortRowsByColumn,
  truncateDiffCell,
  truncatePageRows,
  type ChartDataMsg,
  type ColumnFilter,
  type ColumnInfo,
  type DatasetStateMsg,
  type DeepLinkTarget,
  type DiffColumnInfo,
  type DiffResultMsg,
  type DiffRow,
  type DiffSchemaChanges,
  type DiffSummary,
  type EngineStateMsg,
  type ExtensionMessage,
  type GitContextMsg,
  type HighlightSearch,
  type QueryResultMsg,
  type SchemaInfo,
  type SettingsUpdatedMsg,
  type SnapshotSavedMsg,
  type SortDir,
  type SqlDialect,
  type ViewerSettings,
} from "./shared/types";

export interface GitDiffSessionConfig {
  workingFilePath: string;
  baseTempPath: string;
  baseRef: string;
  baseDisplayRef: string;
  cleanupBase: () => void;
  rematerializeBase?: () => Promise<void>;
}

function isLocalDatabasePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".duckdb") ||
    lower.endsWith(".ddb") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".sqlite3") ||
    isSqliteFile(filePath)
  );
}

type ActiveDiffState =
  | {
      mode: "memory";
      snapCols: ColumnInfo[];
      snapRows: unknown[][];
      currCols: ColumnInfo[];
      currRows: unknown[][];
      columns: DiffColumnInfo[];
      allRows: DiffRow[];
      changedOnlyRows: DiffRow[];
      summary: DiffSummary;
      schemaChanges: DiffSchemaChanges;
      sharedColumns: string[];
      keyColumns: string[];
      autoKeyColumns?: string[];
      duplicateKeys?: boolean;
      snapshotLabel: string;
      currentLabel: string;
      snapshotTruncated: boolean;
      currentTruncated: boolean;
      onlyChanges: boolean;
      page: number;
    }
  | {
      mode: "duckdb";
      kind: "git" | "tables";
      leftRel?: string;
      rightRel?: string;
      leftCols: ColumnInfo[];
      rightCols: ColumnInfo[];
      plan: DuckDbDiffPlan | null;
      singleSide?: { side: "added" | "removed"; rel: string };
      columns: DiffColumnInfo[];
      summary: DiffSummary;
      schemaChanges: DiffSchemaChanges;
      sharedColumns: string[];
      keyColumns: string[];
      autoKeyColumns: string[];
      duplicateKeys?: boolean;
      snapshotLabel: string;
      currentLabel: string;
      onlyChanges: boolean;
      page: number;
      tables?: PairedDiffTable[];
      activeTable?: string;
    };

export { getViewerHtml };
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
  private cachedSchema: SchemaInfo | null = null;
  private webviewReady = false;
  private initialStateSent = false;
  private pendingTarget: DeepLinkTarget | undefined;
  private prefetchedInitial: PrefetchedInitialState | null = null;
  private initError: string | null = null;
  private hasSentInitialTable = false;
  private disposed = false;
  private navGen = 0;
  private summaryGen = 0;
  private engineOverride?: "duckdb" | "native";
  private readonly attachedSourceAliases = new Map<string, string>();
  private activeResult: {
    id: number;
    source: ActiveResultSource;
    columns: ColumnInfo[];
    rows: unknown[][];
    originalRows: unknown[][];
    totalRows: number;
    totalRowsEstimated?: boolean;
    hasMore?: boolean;
    truncated: boolean;
    timeMs: number;
    page: number;
  } | null = null;
  private nextResultId = 1;
  private currentPageSize = PAGE_SIZE;
  private snapshot: {
    columns: ColumnInfo[];
    rows: unknown[][];
    totalRows: number;
    truncated: boolean;
    label: string;
  } | null = null;
  private activeDiff: ActiveDiffState | null = null;
  private gitDiffBaseAlias: string | null = null;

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
    this.initialStateSent = false;
    this.pendingTarget = initialTarget;
    this.prefetchedInitial = null;
    this.initError = null;
    this.activeResult = null;
    this.attachedSourceAliases.clear();
    this.snapshot = null;
    this.activeDiff = null;
    try {
      this.provider?.dispose();
      this.gitDiffBaseAlias = null;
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
        const baseAlias = isLocalDatabasePath(cfg.baseTempPath)
          ? await provider.attachDatabase(cfg.baseTempPath, "git_base")
          : await provider.attachFile(cfg.baseTempPath, "git_base");
        this.gitDiffBaseAlias = baseAlias;
        this.onLabelResolved?.(provider.sourceLabel);
        const schema = await provider.getSchema({ lazyCounts: true });
        let initialDiff: ActiveDiffState | null = null;
        if (!this.disposed && this.navGen === initGen) {
          const paired = pairGitDiffTables(schema.tables, baseAlias);
          const firstTarget =
            paired.find((t) => t.status === "both") ?? paired[0];
          if (firstTarget) {
            initialDiff = await this.computeDuckDbDiffForPair({
              kind: "git",
              leftRel: firstTarget.leftRel,
              rightRel: firstTarget.rightRel,
              snapshotLabel: cfg.baseDisplayRef,
              currentLabel: "Working Tree",
              autoDetectKey: true,
              onlyChanges: true,
              tables: paired,
              activeTable: firstTarget.name,
            });
          }
        }
        if (this.disposed || this.navGen !== initGen) return;
        this.cachedSchema = schema;
        this.activeDiff = initialDiff;
      } else {
        this.provider = await createProviderForUri(
          this.sourceUri,
          this.engineOverride ? { engineOverride: this.engineOverride } : undefined
        );
        await this.provider.connect();
        this.onLabelResolved?.(this.provider.sourceLabel);
        this.cachedSchema = await this.provider.getSchema({ lazyCounts: true });
      }
    } catch (err: unknown) {
      this.initError = err instanceof Error ? err.message : String(err);
    }
    if (this.disposed || this.navGen !== initGen) return;
    if (this.webviewReady) {
      await this.sendInitialState();
      return;
    }

    if (
      !this.initError &&
      !this.gitDiffConfig &&
      this.cachedSchema &&
      this.provider
    ) {
      const targetToPrefetch =
        this.pendingTarget ??
        (this.cachedSchema.tables.length > 0 && !this.isRemoteSession()
          ? { table: this.cachedSchema.tables[0].name }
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
    const needsCols = entry.columns.length === 0 && result.columns.length > 0;
    if (!needsCount && !needsCols) {
      return false;
    }
    if (result.totalRows >= 0) {
      entry.rowCount = result.totalRows;
      entry.rowCountEstimated = Boolean(result.totalRowsEstimated) || undefined;
    }
    if (needsCols) {
      entry.columns = result.columns.map((c) => ({ name: c.name, type: c.type }));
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
      this.activeDiff = null;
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
    if (this.initError) {
      this.initialStateSent = true;
      await this.webview.postMessage({ type: "error", message: this.initError });
      return;
    }
    if (!this.cachedSchema) return;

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
        schema: this.cachedSchema,
      });
      if (this.activeDiff) {
        this.hasSentInitialTable = true;
        await this.postDiffPage(0);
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
      this.cachedSchema.tables.length > 0 &&
      !this.isRemoteSession()
    ) {
      this.hasSentInitialTable = true;
      await this.applyTarget({ table: this.cachedSchema.tables[0].name });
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

    if (this.activeDiff?.mode !== "duckdb") {
      this.activeDiff = null;
    }
    this.activeResult = {
      id,
      source: opts.source,
      columns: result.columns,
      rows: displayRows,
      originalRows: storedRows,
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
    const { rows: wireRows, truncatedCells } = truncatePageRows(pageRows);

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

  private async computeDuckDbDiffForPair(opts: {
    kind: "git" | "tables";
    leftRel?: string;
    rightRel?: string;
    snapshotLabel: string;
    currentLabel: string;
    keyColumns?: readonly string[];
    autoDetectKey?: boolean;
    autoKeyColumnsOverride?: string[];
    onlyChanges: boolean;
    tables?: PairedDiffTable[];
    activeTable?: string;
  }): Promise<Extract<ActiveDiffState, { mode: "duckdb" }>> {
    if (!this.provider) {
      throw new Error("DripView session is not initialized.");
    }
    const runSql = (sql: string, maxRows?: number) =>
      this.provider!.runQuery(sql, maxRows);

    if (!opts.leftRel && !opts.rightRel) {
      throw new Error("No tables available to compare.");
    }

    if (!opts.leftRel || !opts.rightRel) {
      const side: "added" | "removed" = opts.rightRel ? "added" : "removed";
      const rel = (opts.rightRel ?? opts.leftRel)!;
      const rawCols = await describeDuckDbRelation(runSql, rel);
      const cols: DiffColumnInfo[] = rawCols.map((c) => ({
        name: c.name,
        type: c.type,
        status: side,
        ...(side === "removed" ? { oldType: c.type } : {}),
      }));
      const summary = await computeSingleSideDuckDbDiffSummary(
        runSql,
        rel,
        side
      );
      return {
        mode: "duckdb",
        kind: opts.kind,
        leftRel: opts.leftRel,
        rightRel: opts.rightRel,
        leftCols: side === "removed" ? rawCols : [],
        rightCols: side === "added" ? rawCols : [],
        plan: null,
        singleSide: { side, rel },
        columns: cols,
        summary,
        schemaChanges: {
          added: side === "added" ? rawCols.map((c) => c.name) : [],
          removed: side === "removed" ? rawCols.map((c) => c.name) : [],
          typeChanged: [],
        },
        sharedColumns: [],
        keyColumns: [],
        autoKeyColumns: [],
        snapshotLabel: opts.snapshotLabel,
        currentLabel: opts.currentLabel,
        onlyChanges: opts.onlyChanges,
        page: 0,
        tables: opts.tables,
        activeTable: opts.activeTable,
      };
    }

    const [leftCols, rightCols] = await Promise.all([
      describeDuckDbRelation(runSql, opts.leftRel),
      describeDuckDbRelation(runSql, opts.rightRel),
    ]);
    const prelimPlan = buildDuckDbDiffPlan({
      leftRel: opts.leftRel,
      rightRel: opts.rightRel,
      leftCols,
      rightCols,
    });
    const autoKeys = opts.autoKeyColumnsOverride
      ? opts.autoKeyColumnsOverride
      : opts.autoDetectKey
        ? await detectDuckDbAutoKey(
            runSql,
            opts.leftRel,
            opts.rightRel,
            prelimPlan.aligned.sharedColumns
          )
        : [];
    const chosenKeys =
      opts.keyColumns !== undefined ? [...opts.keyColumns] : autoKeys;

    const plan =
      chosenKeys.length > 0
        ? buildDuckDbDiffPlan({
            leftRel: opts.leftRel,
            rightRel: opts.rightRel,
            leftCols,
            rightCols,
            keyColumns: chosenKeys,
          })
        : prelimPlan;

    const sumRes = await runSql(plan.summarySql, 1);
    const sRow = sumRes.rows[0] ?? [0, 0, 0, 0, false];
    const summary: DiffSummary = {
      added: Number(sRow[0] ?? 0),
      removed: Number(sRow[1] ?? 0),
      changed: Number(sRow[2] ?? 0),
      unchanged: Number(sRow[3] ?? 0),
    };
    const duplicateKeys = Boolean(sRow[4]);
    const columns: DiffColumnInfo[] = plan.aligned.columns.map(
      ({ name, type, status, oldType }) => ({
        name,
        type,
        ...(status ? { status } : {}),
        ...(oldType !== undefined ? { oldType } : {}),
      })
    );

    return {
      mode: "duckdb",
      kind: opts.kind,
      leftRel: opts.leftRel,
      rightRel: opts.rightRel,
      leftCols,
      rightCols,
      plan,
      columns,
      summary,
      schemaChanges: plan.aligned.schemaChanges,
      sharedColumns: plan.aligned.sharedColumns,
      keyColumns: plan.keyColumns,
      autoKeyColumns: autoKeys,
      ...(duplicateKeys ? { duplicateKeys: true } : {}),
      snapshotLabel: opts.snapshotLabel,
      currentLabel: opts.currentLabel,
      onlyChanges: opts.onlyChanges,
      page: 0,
      tables: opts.tables,
      activeTable: opts.activeTable,
    };
  }

  private async postDiffPage(requestedPage: number): Promise<void> {
    if (!this.activeDiff) return;
    const diff = this.activeDiff;
    const pageSize = this.currentPageSize;

    if (diff.mode === "memory") {
      const sourceRows = diff.onlyChanges ? diff.changedOnlyRows : diff.allRows;
      const totalRows = sourceRows.length;
      const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
      const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
      diff.page = page;
      const start = page * pageSize;
      const pageRows: DiffRow[] = sourceRows
        .slice(start, start + pageSize)
        .map((dr) => ({
          rowIndex: dr.rowIndex,
          status: dr.status,
          cells: dr.cells.map((cell) => truncateDiffCell(cell)),
          changedCells: dr.changedCells?.map((cc) => ({
            col: cc.col,
            oldVal: truncateDiffCell(cc.oldVal),
            newVal: truncateDiffCell(cc.newVal),
          })),
        }));

      const msg: DiffResultMsg = {
        type: "diffResult",
        columns: diff.columns,
        rows: pageRows,
        totalRows,
        page,
        pageSize,
        summary: diff.summary,
        snapshotLabel: diff.snapshotLabel,
        currentLabel: diff.currentLabel,
        snapshotTruncated: diff.snapshotTruncated,
        currentTruncated: diff.currentTruncated,
        onlyChanges: diff.onlyChanges,
        schemaChanges: diff.schemaChanges,
        sharedColumns: diff.sharedColumns,
        keyColumns: diff.keyColumns,
        ...(diff.autoKeyColumns ? { autoKeyColumns: diff.autoKeyColumns } : {}),
        ...(diff.duplicateKeys ? { duplicateKeys: true } : {}),
        engine: "memory",
      };
      await this.webview.postMessage(msg);
      return;
    }

    if (!this.provider) return;
    const totalRows = diff.onlyChanges
      ? diff.summary.added + diff.summary.removed + diff.summary.changed
      : diff.summary.added +
        diff.summary.removed +
        diff.summary.changed +
        diff.summary.unchanged;
    const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
    const page = Math.max(0, Math.min(requestedPage, totalPages - 1));
    diff.page = page;

    let pageRows: DiffRow[] = [];
    if (totalRows > 0) {
      if (diff.plan) {
        const sql = diff.plan.buildPageSql({
          onlyChanges: diff.onlyChanges,
          page,
          pageSize,
        });
        const res = await this.provider.runQuery(sql, pageSize);
        pageRows = decodeDuckDbDiffPageRows(res.rows, diff.plan);
      } else if (diff.singleSide) {
        pageRows = await fetchSingleSideDuckDbDiffPage(
          (sql, maxRows) => this.provider!.runQuery(sql, maxRows),
          diff.singleSide.rel,
          diff.singleSide.side,
          diff.columns,
          page,
          pageSize
        );
      }
    }

    const msg: DiffResultMsg = {
      type: "diffResult",
      columns: diff.columns,
      rows: pageRows,
      totalRows,
      page,
      pageSize,
      summary: diff.summary,
      snapshotLabel: diff.snapshotLabel,
      currentLabel: diff.currentLabel,
      snapshotTruncated: false,
      currentTruncated: false,
      onlyChanges: diff.onlyChanges,
      schemaChanges: diff.schemaChanges,
      sharedColumns: diff.sharedColumns,
      keyColumns: diff.keyColumns,
      autoKeyColumns: diff.autoKeyColumns,
      ...(diff.duplicateKeys ? { duplicateKeys: true } : {}),
      engine: "duckdb",
      ...(diff.tables
        ? {
            tables: diff.tables.map(({ name, status }) => ({ name, status })),
            activeTable: diff.activeTable,
          }
        : {}),
    };
    await this.webview.postMessage(msg);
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
    if (this.initError) {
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
          const prevGitDiff =
            isRefresh && this.gitDiffConfig && this.activeDiff?.mode === "duckdb"
              ? {
                  activeTable: this.activeDiff.activeTable,
                  keyColumns: this.activeDiff.keyColumns,
                  onlyChanges: this.activeDiff.onlyChanges,
                  wasAuto:
                    this.activeDiff.keyColumns.length > 0 &&
                    this.activeDiff.keyColumns.join("\0") ===
                      this.activeDiff.autoKeyColumns.join("\0"),
                }
              : null;
          if (isRefresh) {
            this.activeResult = null;
            this.activeDiff = null;
            this.attachedSourceAliases.clear();
            await this.provider.reconnect();
            if (isStale()) break;
            if (this.gitDiffConfig && this.provider instanceof DuckDBProvider) {
              const baseAlias = isLocalDatabasePath(
                this.gitDiffConfig.baseTempPath
              )
                ? await this.provider.attachDatabase(
                    this.gitDiffConfig.baseTempPath,
                    "git_base"
                  )
                : await this.provider.attachFile(
                    this.gitDiffConfig.baseTempPath,
                    "git_base"
                  );
              this.gitDiffBaseAlias = baseAlias;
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
          if (isRefresh && this.gitDiffConfig && this.gitDiffBaseAlias) {
            const paired = pairGitDiffTables(
              schema.tables,
              this.gitDiffBaseAlias
            );
            const target =
              (prevGitDiff?.activeTable &&
                paired.find((t) => t.name === prevGitDiff.activeTable)) ||
              paired.find((t) => t.status === "both") ||
              paired[0];
            if (target) {
              this.activeDiff = await this.computeDuckDbDiffForPair({
                kind: "git",
                leftRel: target.leftRel,
                rightRel: target.rightRel,
                snapshotLabel: this.gitDiffConfig.baseDisplayRef,
                currentLabel: "Working Tree",
                keyColumns:
                  prevGitDiff && !prevGitDiff.wasAuto
                    ? prevGitDiff.keyColumns
                    : undefined,
                autoDetectKey: !prevGitDiff || prevGitDiff.wasAuto,
                onlyChanges: prevGitDiff?.onlyChanges ?? true,
                tables: paired,
                activeTable: target.name,
              });
              if (!isStale()) {
                await this.postDiffPage(0);
              }
            }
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
          const val = this.activeResult.rows[fullRowIdx]?.[msg.col];
          await this.webview.postMessage({
            type: "cellValue",
            resultId: this.activeResult.id,
            row: msg.row,
            col: msg.col,
            value: val === null || val === undefined ? null : String(val),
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
          const includeHeaders = Boolean(msg.includeHeaders);
          const tsv = formatRangeAsTsv(
            pageRows,
            this.activeResult.columns,
            clamped,
            { includeHeaders }
          );
          await vscode.env.clipboard.writeText(tsv);
          const rowCount = clamped.maxRow - clamped.minRow + 1;
          const colCount = clamped.maxCol - clamped.minCol + 1;
          const message =
            rowCount === 1 && colCount === 1 && !includeHeaders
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
        case "getChartData": {
          if (!this.activeResult || !this.provider) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          const dataset = await this.collectActiveDatasetRows(CHART_MAX_ROWS);
          if (!dataset || this.activeResult?.id !== resultId) break;
          const { rows: wireRows } = truncatePageRows(dataset.rows, 200);
          const chartMsg: ChartDataMsg = {
            type: "chartData",
            resultId: dataset.resultId,
            columns: dataset.columns,
            rows: wireRows,
            totalRows: dataset.totalRows,
            truncated: dataset.truncated,
          };
          await this.webview.postMessage(chartMsg);
          break;
        }
        case "takeSnapshot": {
          if (!this.activeResult || !this.provider) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          const dataset = await this.collectActiveDatasetRows(
            this.getMaxQueryRows()
          );
          if (!dataset || this.activeResult?.id !== resultId) break;
          this.snapshot = {
            columns: dataset.columns,
            rows: dataset.rows,
            totalRows: dataset.totalRows,
            truncated: dataset.truncated,
            label: dataset.label,
          };
          const snapMsg: SnapshotSavedMsg = {
            type: "snapshotSaved",
            rowCount: dataset.rows.length,
            colCount: dataset.columns.length,
            label: dataset.label,
            truncated: dataset.truncated,
          };
          await this.webview.postMessage(snapMsg);
          break;
        }
        case "compareSnapshot": {
          if (!this.activeResult || !this.provider || !this.snapshot) break;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          const resultId = this.activeResult.id;
          const current = await this.collectActiveDatasetRows(
            this.getMaxQueryRows()
          );
          if (!current || this.activeResult?.id !== resultId || !this.snapshot) {
            break;
          }
          const explicitKeys = Array.isArray(msg.keyColumns)
            ? msg.keyColumns.filter((k): k is string => typeof k === "string")
            : undefined;
          const autoKeys = detectInMemoryAutoKey(
            this.snapshot.columns,
            this.snapshot.rows,
            current.columns,
            current.rows
          );
          const effectiveKeys = explicitKeys ?? autoKeys;
          const diff = computeTableDiff(
            this.snapshot.columns,
            this.snapshot.rows,
            current.columns,
            current.rows,
            effectiveKeys.length > 0 ? { keyColumns: effectiveKeys } : undefined
          );
          this.activeDiff = {
            mode: "memory",
            snapCols: this.snapshot.columns,
            snapRows: this.snapshot.rows,
            currCols: current.columns,
            currRows: current.rows,
            columns: diff.columns,
            allRows: diff.rows,
            changedOnlyRows: diff.rows.filter((r) => r.status !== "unchanged"),
            summary: diff.summary,
            schemaChanges: diff.schemaChanges,
            sharedColumns: diff.sharedColumns,
            keyColumns: diff.keyColumns,
            autoKeyColumns: autoKeys,
            duplicateKeys: diff.duplicateKeys,
            snapshotLabel: this.snapshot.label,
            currentLabel: current.label,
            snapshotTruncated: this.snapshot.truncated,
            currentTruncated: current.truncated,
            onlyChanges: Boolean(msg.onlyChanges),
            page: 0,
          };
          await this.postDiffPage(0);
          break;
        }
        case "getDiffPage": {
          if (!this.activeDiff) break;
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          if (typeof msg.onlyChanges === "boolean") {
            this.activeDiff.onlyChanges = msg.onlyChanges;
          }
          const requested =
            typeof msg.page === "number" ? Math.floor(msg.page) : 0;
          await this.postDiffPage(requested);
          break;
        }
        case "updateDiffOptions": {
          if (!this.activeDiff) break;
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          const nextOnlyChanges =
            typeof msg.onlyChanges === "boolean"
              ? msg.onlyChanges
              : this.activeDiff.onlyChanges;

          if (this.activeDiff.mode === "memory") {
            this.activeDiff.onlyChanges = nextOnlyChanges;
            if (Array.isArray(msg.keyColumns)) {
              const nextKeys = msg.keyColumns.filter(
                (k): k is string => typeof k === "string"
              );
              const diff = computeTableDiff(
                this.activeDiff.snapCols,
                this.activeDiff.snapRows,
                this.activeDiff.currCols,
                this.activeDiff.currRows,
                { keyColumns: nextKeys }
              );
              this.activeDiff.columns = diff.columns;
              this.activeDiff.allRows = diff.rows;
              this.activeDiff.changedOnlyRows = diff.rows.filter(
                (r) => r.status !== "unchanged"
              );
              this.activeDiff.summary = diff.summary;
              this.activeDiff.schemaChanges = diff.schemaChanges;
              this.activeDiff.sharedColumns = diff.sharedColumns;
              this.activeDiff.keyColumns = diff.keyColumns;
              this.activeDiff.duplicateKeys = diff.duplicateKeys;
              await this.postDiffPage(msg.page ?? 0);
            } else {
              await this.postDiffPage(msg.page ?? this.activeDiff.page);
            }
            break;
          }

          const curDuck = this.activeDiff;
          if (
            typeof msg.table === "string" &&
            curDuck.tables &&
            msg.table !== curDuck.activeTable
          ) {
            const nextPair = curDuck.tables.find((t) => t.name === msg.table);
            if (nextPair) {
              this.activeDiff = await this.computeDuckDbDiffForPair({
                kind: curDuck.kind,
                leftRel: nextPair.leftRel,
                rightRel: nextPair.rightRel,
                snapshotLabel: curDuck.snapshotLabel,
                currentLabel: curDuck.currentLabel,
                autoDetectKey: true,
                onlyChanges: nextOnlyChanges,
                tables: curDuck.tables,
                activeTable: nextPair.name,
              });
              await this.postDiffPage(0);
              break;
            }
          }

          if (Array.isArray(msg.keyColumns)) {
            const nextKeys = msg.keyColumns.filter(
              (k): k is string => typeof k === "string"
            );
            this.activeDiff = await this.computeDuckDbDiffForPair({
              kind: curDuck.kind,
              leftRel: curDuck.leftRel,
              rightRel: curDuck.rightRel,
              snapshotLabel: curDuck.snapshotLabel,
              currentLabel: curDuck.currentLabel,
              keyColumns: nextKeys,
              autoDetectKey: false,
              autoKeyColumnsOverride: curDuck.autoKeyColumns,
              onlyChanges: nextOnlyChanges,
              tables: curDuck.tables,
              activeTable: curDuck.activeTable,
            });
            await this.postDiffPage(msg.page ?? 0);
            break;
          }

          curDuck.onlyChanges = nextOnlyChanges;
          await this.postDiffPage(msg.page ?? curDuck.page);
          break;
        }
        case "compareTables": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            const switched = await this.ensureDuckDbEngineForAction(
              "Comparing tables"
            );
            if (!switched) break;
          }
          if (!this.cachedSchema) {
            this.cachedSchema = await this.provider.getSchema({ lazyCounts: true });
          }
          const leftRel = quoteTableRef(msg.leftTable, this.cachedSchema.tables);
          const rightRel = quoteTableRef(
            msg.rightTable,
            this.cachedSchema.tables
          );
          this.activeDiff = await this.computeDuckDbDiffForPair({
            kind: "tables",
            leftRel,
            rightRel,
            snapshotLabel: msg.leftTable,
            currentLabel: msg.rightTable,
            autoDetectKey: true,
            onlyChanges: false,
          });
          await this.postDiffPage(0);
          break;
        }
        case "promptCompareTable": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            const switched = await this.ensureDuckDbEngineForAction(
              "Comparing tables"
            );
            if (!switched) break;
          }
          if (!this.cachedSchema) {
            this.cachedSchema = await this.provider.getSchema({ lazyCounts: true });
          }
          const candidates = this.cachedSchema.tables
            .filter((t) => t.name !== msg.table)
            .map((t) => ({
              label: t.name,
              description:
                t.rowCount >= 0
                  ? `${t.rowCount.toLocaleString()} rows · ${t.columns.length} cols`
                  : `${t.columns.length} cols`,
            }));
          if (candidates.length === 0) {
            void vscode.window.showInformationMessage(
              "Attach another file or database (+ in Schema) to compare tables."
            );
            break;
          }
          const picked = await vscode.window.showQuickPick(candidates, {
            title: `Compare "${msg.table}" with…`,
            placeHolder: "Select the target table to compare against",
          });
          if (!picked) break;
          const leftRel = quoteTableRef(msg.table, this.cachedSchema.tables);
          const rightRel = quoteTableRef(picked.label, this.cachedSchema.tables);
          this.activeDiff = await this.computeDuckDbDiffForPair({
            kind: "tables",
            leftRel,
            rightRel,
            snapshotLabel: msg.table,
            currentLabel: picked.label,
            autoDetectKey: true,
            onlyChanges: false,
          });
          await this.postDiffPage(0);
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
        const updatedSchema = await this.provider.getSchema({
          lazyCounts: true,
        });
        this.cachedSchema = updatedSchema;
        await this.webview.postMessage({
          type: "schemaLoaded",
          schema: updatedSchema,
        });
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
    this.prefetchedInitial = null;
    this.activeResult = null;
    this.snapshot = null;
    this.activeDiff = null;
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
