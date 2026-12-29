import { CoreDiffController, type CoreDiffHost } from "../coreDiff";
import { CoreViewerSession, type CoreSessionHost } from "../coreViewerSession";
import type { IDataProvider } from "../dataProvider";
import { quoteTableRef, stripDataExtension } from "../duckdbFormatSpecs";
import {
  DEFAULT_VIEWER_SETTINGS,
  MAX_QUERY_ROWS,
  decodeImageDataUrl,
  imageMimeToExt,
  normalizePageSize,
  type EngineStateMsg,
  type ExtensionMessage,
  type ImageMimeType,
  type SchemaInfo,
  type ViewerSettings,
  type WebviewIncomingMessage,
} from "../shared/types";

const MAX_HISTORY = 50;

export interface WebHostActions {
  requestReload(): void;
  requestAttachFile(): void;
  saveExport(
    format: "csv" | "parquet" | "json",
    defaultFileName: string,
    bytes: Uint8Array
  ): void;
  saveImage?(
    defaultFileName: string,
    mime: ImageMimeType,
    bytes: Uint8Array
  ): void;
  writeClipboard(text: string): void;
  saveHistory(history: string[]): void;
  notify(level: "info" | "warn" | "error", message: string): void;
  onFileOpened?(fileName: string, tables: string[]): void;
  onFileError?(message: string, fileName?: string): void;
  pickCompareTable?(
    sourceTable: string,
    candidates: string[]
  ): Promise<string | undefined>;
}

export interface WebDataProvider extends IDataProvider {
  attachFileBuffer(
    fileName: string,
    alias: string,
    bytes: Uint8Array
  ): Promise<string>;
  attachRemoteUrl?(
    fileName: string,
    alias: string,
    remoteUrl: string
  ): Promise<string>;
  exportQueryToBytes(
    sql: string,
    format: "csv" | "parquet" | "json"
  ): Promise<Uint8Array>;
  updateBytes?(fileName: string, bytes: Uint8Array): void;
}

export interface WebSessionInitPayload {
  fileName: string;
  filePath: string;
  displayLabel?: string;
  initialTable?: string;
  bytes?: Uint8Array;
  remoteUrl?: string;
  scratchpad?: boolean;
  settings?: ViewerSettings;
  history?: string[];
  defaultPageSize?: number;
  maxQueryRows?: number;
}

export interface WebSessionOptions {
  postToUi: (msg: WebviewIncomingMessage) => void;
  hostActions: WebHostActions;
  createProvider: (init: WebSessionInitPayload) => WebDataProvider;
}

export class WebSessionController {
  private readonly postToUi: (msg: WebviewIncomingMessage) => void;
  private readonly host: WebHostActions;
  private readonly createProvider: (
    init: WebSessionInitPayload
  ) => WebDataProvider;

  private provider: WebDataProvider | null = null;
  private fileName = "";
  private displayLabel = "";
  private initialTable: string | null = null;
  private cachedSchema: SchemaInfo | null = null;
  private settings: ViewerSettings = { ...DEFAULT_VIEWER_SETTINGS };
  private history: string[] = [];
  private maxQueryRows = MAX_QUERY_ROWS;

  private uiReady = false;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private isRemotePrimary = false;
  private readonly remoteAttachedAliases = new Set<string>();
  private pendingExportFormat: "csv" | "parquet" | "json" | null = null;
  private disposed = false;

  private readonly diffCtrl: CoreDiffController;
  private readonly core: CoreViewerSession;

  constructor(opts: WebSessionOptions) {
    this.postToUi = opts.postToUi;
    this.host = opts.hostActions;
    this.createProvider = opts.createProvider;
    this.diffCtrl = new CoreDiffController(this.getDiffHost());
    this.core = new CoreViewerSession(this.getCoreHost());
  }

  private getDiffHost(): CoreDiffHost {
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
        const provider = await session.ensureProvider();
        if (!session.cachedSchema) {
          session.cachedSchema = await provider.getSchema({ lazyCounts: true });
        }
        return session.cachedSchema;
      },
      ensureDuckDbEngine: async () => true,
      collectActiveDatasetRows: (limit: number) =>
        session.core.collectActiveDatasetRows(limit),
      getActiveResultId: () => session.core.activeResult?.id ?? null,
      getMaxQueryRows: () => session.maxQueryRows,
      postMessage: (msg) => {
        session.postToUi(msg);
      },
      pickCompareTable: async (sourceTable, candidates) => {
        if (!session.host.pickCompareTable) return undefined;
        return session.host.pickCompareTable(
          sourceTable,
          candidates.map((c) => c.name)
        );
      },
      notifyInfo: (message) => {
        session.host.notify("info", message);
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
      getMaxQueryRows: () => session.maxQueryRows,
      getSqlDialect: () => "duckdb",
      quoteTable: (table) => quoteTableRef(table, session.cachedSchema?.tables),
      isRemoteSource: (table) =>
        table ? session.isRemoteTableName(table) : false,
      getSparklinesAutoPaused: (source, pageRowCount, totalRows, hasMore) => {
        const allRowsLoaded =
          !hasMore && totalRows >= 0 && totalRows <= pageRowCount;
        if (
          !allRowsLoaded &&
          source.kind === "table" &&
          session.isRemoteTableName(source.table)
        ) {
          return "remote";
        }
        return undefined;
      },
      postMessage: (msg) => {
        session.postToUi(msg);
      },
      writeClipboard: (text) => {
        session.host.writeClipboard(text);
      },
      getHistory: () => session.history,
      addToHistory: (sql) => session.recordHistory(sql),
      ensureDuckDbEngine: async () => true,
      postCancelImmediately: true,
      fetchTableRowsForSnapshot: async (source, limit) => {
        const provider = await session.ensureProvider();
        return provider.getTableData(
          source.table,
          0,
          source.sortColumn,
          source.sortDir,
          undefined,
          limit,
          () => session.disposed,
          source.filters
        );
      },
      get diffCtrl() {
        return session.diffCtrl;
      },
    };
  }

  public async initFile(payload: WebSessionInitPayload): Promise<void> {
    if (this.disposed) return;
    this.fileName = payload.fileName;
    this.displayLabel = payload.displayLabel || payload.fileName;
    this.initialTable = payload.initialTable?.trim() || null;
    if (payload.settings) {
      this.settings = { ...payload.settings };
    }
    if (Array.isArray(payload.history)) {
      this.history = payload.history.slice(0, MAX_HISTORY);
    }
    if (payload.defaultPageSize) {
      this.core.currentPageSize = normalizePageSize(payload.defaultPageSize);
    }
    if (payload.maxQueryRows) {
      this.maxQueryRows = Math.max(
        100,
        Math.min(1_000_000, Math.floor(payload.maxQueryRows))
      );
    }

    if (this.provider) {
      this.provider.dispose();
      this.provider = null;
    }
    this.cachedSchema = null;
    this.isRemotePrimary = Boolean(payload.remoteUrl);
    this.remoteAttachedAliases.clear();
    this.core.resetForNewSource();
    this.diffCtrl.clearAll();
    this.postToUi({ type: "sessionReset" });

    this.provider = this.createProvider(payload);
    this.initPromise = this.bootstrap();
    await this.initPromise;
  }

  public async reloadFile(fileName: string, bytes: Uint8Array): Promise<void> {
    if (this.disposed || !this.provider) return;
    try {
      const opGen = this.core.bumpNavGen();
      this.provider.updateBytes?.(fileName, bytes);
      await this.provider.reconnect();
      if (this.core.isNavStale(opGen)) return;
      const schema = await this.provider.getSchema({ lazyCounts: true });
      if (this.core.isNavStale(opGen)) return;
      this.cachedSchema = schema;
      this.core.resetForNewSource();
      this.diffCtrl.clearAll();
      this.postToUi({ type: "schemaLoaded", schema });
      if (schema.tables.length > 0) {
        await this.core.loadTable(schema.tables[0].name, 0);
      }
    } catch (err) {
      this.postError(err);
    }
  }

  public async attachFileData(
    fileName: string,
    bytes: Uint8Array
  ): Promise<void> {
    if (this.disposed || !this.provider) return;
    try {
      const hadNoTables = (this.cachedSchema?.tables.length ?? 0) === 0;
      const base = stripDataExtension(
        fileName.replace(/\\/g, "/").split("/").pop() || fileName
      );
      const alias = await this.provider.attachFileBuffer(fileName, base, bytes);
      const schema = await this.provider.getSchema({ lazyCounts: true });
      this.cachedSchema = schema;
      this.postToUi({ type: "schemaLoaded", schema });
      this.postToUi({
        type: "copied",
        message: `Attached ${fileName} as "${alias}"`,
      });
      if (hadNoTables && !this.core.activeResult && schema.tables.length > 0) {
        await this.core.loadTable(schema.tables[0].name, 0);
      }
    } catch (err) {
      this.postError(err);
    }
  }

  public async attachRemoteUrl(
    fileName: string,
    remoteUrl: string,
    displayLabel?: string
  ): Promise<void> {
    if (this.disposed || !this.provider) return;
    if (!this.provider.attachRemoteUrl) {
      this.postError(
        "Attaching remote URLs is not supported by this provider."
      );
      return;
    }
    try {
      const hadNoTables = (this.cachedSchema?.tables.length ?? 0) === 0;
      const base = stripDataExtension(
        fileName.replace(/\\/g, "/").split("/").pop() || fileName
      );
      const alias = await this.provider.attachRemoteUrl(
        fileName,
        base,
        remoteUrl
      );
      this.remoteAttachedAliases.add(alias);
      const schema = await this.provider.getSchema({ lazyCounts: true });
      this.cachedSchema = schema;
      this.postToUi({ type: "schemaLoaded", schema });
      this.postToUi({
        type: "copied",
        message: `Attached ${displayLabel || fileName} as "${alias}"`,
      });
      if (hadNoTables && !this.core.activeResult && schema.tables.length > 0) {
        await this.core.loadTable(schema.tables[0].name, 0);
      }
    } catch (err) {
      this.postError(err);
    }
  }

  public handleSettingsUpdated(
    settings: ViewerSettings,
    defaultPageSize?: number,
    maxQueryRows?: number
  ): void {
    this.settings = { ...settings };
    if (defaultPageSize) {
      this.core.currentPageSize = normalizePageSize(defaultPageSize);
    }
    if (maxQueryRows) {
      this.maxQueryRows = Math.max(
        100,
        Math.min(1_000_000, Math.floor(maxQueryRows))
      );
    }
    if (this.uiReady) {
      this.postToUi({ type: "settingsUpdated", settings: this.settings });
    }
  }

  public handleExportResult(res: {
    ok: boolean;
    path?: string;
    cancelled?: boolean;
    error?: string;
  }): void {
    this.pendingExportFormat = null;
    if (res.cancelled) {
      this.postToUi({ type: "exportCancelled" });
      return;
    }
    if (!res.ok) {
      this.postToUi({
        type: "error",
        message: res.error || "Failed to save export file.",
      });
      return;
    }
    this.postToUi({
      type: "exportComplete",
      path: res.path || "export",
    });
  }

  public handleHostError(message: string): void {
    this.postToUi({ type: "error", message });
  }

  private async bootstrap(): Promise<void> {
    if (!this.uiReady || !this.provider || this.disposed) return;
    const currentProvider = this.provider;
    const opLabel = this.displayLabel || this.fileName;
    const requestedTable = this.initialTable;
    const opGen = this.core.bumpNavGen();
    try {
      this.postInitialChromeState();
      await currentProvider.connect();
      if (this.provider !== currentProvider || this.core.isNavStale(opGen)) {
        return;
      }
      const schema = await currentProvider.getSchema({ lazyCounts: true });
      if (this.provider !== currentProvider || this.core.isNavStale(opGen)) {
        return;
      }
      this.cachedSchema = schema;
      this.initialized = true;
      this.postToUi({ type: "schemaLoaded", schema });
      if (schema.tables.length > 0) {
        const matched = requestedTable
          ? schema.tables.find(
              (t) => t.name === requestedTable || t.tableName === requestedTable
            )
          : undefined;
        const targetTable = matched?.name ?? schema.tables[0].name;
        await this.core.loadTable(targetTable, 0);
        if (this.disposed || this.provider !== currentProvider) return;
      }
      this.host.onFileOpened?.(
        opLabel,
        schema.tables.map((t) => t.name)
      );
    } catch (err) {
      if (this.disposed || this.provider !== currentProvider) return;
      this.postError(err);
      this.host.onFileError?.(
        err instanceof Error ? err.message : String(err),
        opLabel
      );
    }
  }

  private postInitialChromeState(): void {
    this.postToUi({
      type: "capabilities",
      hasDripGrep: false,
      hasAiChat: false,
    });
    const engineState: EngineStateMsg = {
      type: "engineState",
      engineKind: "duckdb",
      sqlDialect: "duckdb",
      isRemote: false,
      canSwitchEngine: false,
    };
    this.postToUi(engineState);
    this.postToUi({ type: "settingsUpdated", settings: this.settings });
  }

  public async handleUiMessage(msg: ExtensionMessage): Promise<void> {
    if (this.disposed) return;
    if (await this.core.handleMessage(msg)) {
      return;
    }
    try {
      switch (msg.type) {
        case "ready":
          this.uiReady = true;
          this.postInitialChromeState();
          if (this.provider && !this.initialized) {
            await this.bootstrap();
          }
          break;
        case "getSchema": {
          const provider = await this.ensureProvider();
          const schema = await provider.getSchema({ lazyCounts: true });
          this.cachedSchema = schema;
          this.postToUi({ type: "schemaLoaded", schema });
          break;
        }
        case "refresh":
          this.host.requestReload();
          break;
        case "exportToFile":
          await this.handleExportToFile(msg.format, msg.sql);
          break;
        case "saveImage": {
          const decoded = decodeImageDataUrl(msg.dataUrl);
          if (!decoded) {
            this.postError("Could not decode image data for saving.");
            break;
          }
          const ext = imageMimeToExt(decoded.mime);
          const rawBase = (msg.fileName || `image.${ext}`)
            .replace(/\\/g, "/")
            .split("/")
            .pop();
          const safeName =
            rawBase?.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() ||
            `image.${ext}`;
          this.host.saveImage?.(safeName, decoded.mime, decoded.bytes);
          break;
        }
        case "requestAttachFile":
          this.host.requestAttachFile();
          break;
        case "hideAskAiButton":
          break;
        case "openAiChat":
        case "searchInDripGrep":
        case "searchColumnInDripGrep":
        case "switchEngine":
        case "selectDatasetSnapshot":
        case "openUnifiedGitDiff":
          this.postToUi({
            type: "copied",
            message: "This action is only available in DripView Desktop.",
          });
          break;
      }
    } catch (err) {
      this.postError(err);
    }
  }

  private async ensureProvider(): Promise<WebDataProvider> {
    if (!this.provider) {
      throw new Error("No file is loaded yet.");
    }
    return this.provider;
  }

  private async handleExportToFile(
    format: "csv" | "parquet" | "json",
    explicitSql?: string
  ): Promise<void> {
    if (this.pendingExportFormat) return;
    const provider = await this.ensureProvider();
    const derived = this.core.deriveActiveSql();
    const sql = explicitSql?.trim() || derived?.exportSql;
    if (!sql) {
      throw new Error("No exportable query is currently active.");
    }
    this.pendingExportFormat = format;
    try {
      const bytes = await provider.exportQueryToBytes(sql, format);
      const base = stripDataExtension(this.fileName || "data") || "data";
      this.host.saveExport(format, `${base}_export.${format}`, bytes);
    } catch (err) {
      this.pendingExportFormat = null;
      throw err;
    }
  }

  private isRemoteTableName(tableName: string): boolean {
    return (
      this.isRemotePrimary ||
      this.remoteAttachedAliases.has(tableName) ||
      Boolean(
        this.cachedSchema?.tables.some(
          (t) =>
            t.name === tableName &&
            t.catalog &&
            this.remoteAttachedAliases.has(t.catalog)
        )
      )
    );
  }

  private recordHistory(sql: string): void {
    const trimmed = sql.trim();
    if (!trimmed) return;
    this.history = [
      trimmed,
      ...this.history.filter((entry) => entry !== trimmed),
    ].slice(0, MAX_HISTORY);
    this.host.saveHistory(this.history);
  }

  private postError(err: unknown): void {
    console.error("[DripView Web]", err);
    const message = err instanceof Error ? err.message : String(err);
    this.postToUi({ type: "error", message });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.core.invalidateAsyncGens();
    this.core.resetForNewSource();
    this.diffCtrl.clearAll();
    this.provider?.dispose();
    this.provider = null;
  }
}
