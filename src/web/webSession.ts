import { computeTableColumnSummary } from "../columnSummary";
import {
  resolveCellImageForValue,
  resolveColumnSparklines,
} from "../sessionHelpers";
import type { IDataProvider, IQueryResult } from "../dataProvider";
import {
  DEFAULT_DIFF_CACHE_TABLE_NAME,
  buildDropDiffCacheSql,
  buildDuckDbDiffPlan,
  decodeDuckDbDiffPageRows,
  describeDuckDbRelation,
  detectDuckDbAutoKey,
  type DuckDbDiffPlan,
} from "../duckdbDiff";
import { quoteTableRef, stripDataExtension } from "../duckdbFormatSpecs";
import { isSchemaMutatingSql } from "../scratchpadUri";
import {
  buildWrappedQuerySql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
} from "../resultState";
import {
  clampCopyRange,
  formatColumnLines,
  formatPageAsCsv,
  formatPageAsJson,
  formatRangeAsCsv,
  formatRangeAsJson,
} from "../shared/exportFormat";
import {
  DEFAULT_VIEWER_SETTINGS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  alignDiffColumns,
  buildCellImageRowMap,
  collectPageImageBadges,
  computeColumnSummaryInMemory,
  computeTableDiff,
  decodeImageDataUrl,
  detectInMemoryAutoKey,
  filterRowsByColumnFilters,
  formatRangeAsTsv,
  imageMimeToExt,
  normalizePageSize,
  runDuckDbChartQuery,
  sortRowsByColumn,
  truncatePageRows,
  type ChartQueryRequest,
  type ChartResultMsg,
  type ColumnFilter,
  type ColumnInfo,
  type CopyRangeFormat,
  type DiffColumnInfo,
  type DiffResultMsg,
  type DiffRow,
  type DiffSchemaChanges,
  type DiffSummary,
  type EngineStateMsg,
  type ExtensionMessage,
  type ImageMimeType,
  type QueryResultMsg,
  type SchemaInfo,
  type SortDir,
  type SparklineScanMode,
  type StoredCellImage,
  type ViewerSettings,
  type WebviewIncomingMessage,
} from "../shared/types";

const MAX_HISTORY = 50;
const SNAPSHOT_MAX_ROWS = 10_000;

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

interface ActiveResultState {
  resultId: number;
  source: ActiveResultSource;
  columns: ColumnInfo[];
  rows: unknown[][];
  originalRows: unknown[][];
  cellImageByRow?: WeakMap<unknown[], Map<number, StoredCellImage>>;
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  truncated?: boolean;
  page: number;
  pageSize: number;
  timeMs: number;
  sortColumn?: string;
  sortDir?: SortDir;
  filters?: ColumnFilter[];
  executedSql?: string;
}

interface MemorySnapshot {
  label: string;
  columns: ColumnInfo[];
  rows: unknown[][];
  truncated: boolean;
}

type ActiveWebDiff =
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
      autoKeyColumns: string[];
      duplicateKeys: boolean;
      snapshotLabel: string;
      currentLabel: string;
      snapshotTruncated: boolean;
      currentTruncated: boolean;
      onlyChanges: boolean;
      page: number;
    }
  | {
      mode: "duckdb";
      leftRel: string;
      rightRel: string;
      leftCols: ColumnInfo[];
      rightCols: ColumnInfo[];
      plan: DuckDbDiffPlan;
      columns: DiffColumnInfo[];
      summary: DiffSummary;
      schemaChanges: DiffSchemaChanges;
      sharedColumns: string[];
      keyColumns: string[];
      autoKeyColumns: string[];
      duplicateKeys: boolean;
      snapshotLabel: string;
      currentLabel: string;
      onlyChanges: boolean;
      page: number;
    };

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
  private filePath = "";
  private displayLabel = "";
  private initialTable: string | null = null;
  private cachedSchema: SchemaInfo | null = null;
  private settings: ViewerSettings = { ...DEFAULT_VIEWER_SETTINGS };
  private history: string[] = [];
  private currentPageSize = PAGE_SIZE;
  private maxQueryRows = MAX_QUERY_ROWS;

  private uiReady = false;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextResultId = 1;
  private navGen = 0;
  private sparklineGen = 0;
  private lastSparklineSig: string | null = null;
  private chartGen = 0;
  private isRemotePrimary = false;
  private readonly remoteAttachedAliases = new Set<string>();
  private activeResult: ActiveResultState | null = null;
  private snapshot: MemorySnapshot | null = null;
  private activeDiff: ActiveWebDiff | null = null;
  private pendingExportFormat: "csv" | "parquet" | "json" | null = null;
  private disposed = false;

  constructor(opts: WebSessionOptions) {
    this.postToUi = opts.postToUi;
    this.host = opts.hostActions;
    this.createProvider = opts.createProvider;
  }

  public async initFile(payload: WebSessionInitPayload): Promise<void> {
    if (this.disposed) return;
    this.fileName = payload.fileName;
    this.filePath = payload.filePath;
    this.displayLabel = payload.displayLabel || payload.fileName;
    this.initialTable = payload.initialTable?.trim() || null;
    if (payload.settings) {
      this.settings = { ...payload.settings };
    }
    if (Array.isArray(payload.history)) {
      this.history = payload.history.slice(0, MAX_HISTORY);
    }
    if (payload.defaultPageSize) {
      this.currentPageSize = normalizePageSize(payload.defaultPageSize);
    }
    if (payload.maxQueryRows) {
      this.maxQueryRows = Math.max(100, Math.min(1_000_000, Math.floor(payload.maxQueryRows)));
    }

    if (this.provider) {
      this.provider.dispose();
      this.provider = null;
    }
    this.cachedSchema = null;
    this.sparklineGen++;
    this.chartGen++;
    this.isRemotePrimary = Boolean(payload.remoteUrl);
    this.remoteAttachedAliases.clear();
    this.activeResult = null;
    this.snapshot = null;
    this.activeDiff = null;
    this.postToUi({ type: "sessionReset" });

    this.provider = this.createProvider(payload);
    this.initPromise = this.bootstrap();
    await this.initPromise;
  }

  public async reloadFile(fileName: string, bytes: Uint8Array): Promise<void> {
    if (this.disposed || !this.provider) return;
    try {
      const opGen = ++this.navGen;
      this.provider.updateBytes?.(fileName, bytes);
      await this.provider.reconnect();
      if (this.disposed || this.navGen !== opGen) return;
      const schema = await this.provider.getSchema({ lazyCounts: true });
      if (this.disposed || this.navGen !== opGen) return;
      this.cachedSchema = schema;
      this.activeResult = null;
      this.activeDiff = null;
      this.postToUi({ type: "schemaLoaded", schema });
      if (schema.tables.length > 0) {
        await this.loadTable(schema.tables[0].name, 0);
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
      if (hadNoTables && !this.activeResult && schema.tables.length > 0) {
        await this.loadTable(schema.tables[0].name, 0);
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
      this.postError("Attaching remote URLs is not supported by this provider.");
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
      if (hadNoTables && !this.activeResult && schema.tables.length > 0) {
        await this.loadTable(schema.tables[0].name, 0);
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
      this.currentPageSize = normalizePageSize(defaultPageSize);
    }
    if (maxQueryRows) {
      this.maxQueryRows = Math.max(100, Math.min(1_000_000, Math.floor(maxQueryRows)));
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
    const opGen = ++this.navGen;
    try {
      this.postInitialChromeState();
      await currentProvider.connect();
      if (this.disposed || this.provider !== currentProvider || this.navGen !== opGen) return;
      const schema = await currentProvider.getSchema({ lazyCounts: true });
      if (this.disposed || this.provider !== currentProvider || this.navGen !== opGen) return;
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
        await this.loadTable(targetTable, 0);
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
    try {
      switch (msg.type) {
        case "ready":
          this.uiReady = true;
          this.postInitialChromeState();
          if (this.provider && !this.initialized) {
            await this.bootstrap();
          }
          break;
        case "getSchema":
          await this.handleGetSchema();
          break;
        case "refresh":
          this.host.requestReload();
          break;
        case "selectTable":
          await this.loadTable(
            msg.table,
            msg.page ?? 0,
            msg.sortColumn ?? undefined,
            msg.sortDir,
            msg.pageSize,
            msg.filters
          );
          break;
        case "runQuery":
          await this.handleRunQuery(msg);
          break;
        case "cancelQuery":
          this.provider?.interrupt?.();
          this.postToUi({ type: "queryCancelled" });
          break;
        case "getQueryPage":
          this.handleGetQueryPage(msg.resultId, msg.page ?? 0, msg.pageSize);
          break;
        case "filterQueryResult":
          await this.handleFilterQueryResult(msg);
          break;
        case "sortQueryResult":
          await this.handleSortQueryResult(msg);
          break;
        case "copyColumn":
          this.handleCopyColumn(msg.col, Boolean(msg.unique));
          break;
        case "getCellValue":
          await this.handleGetCellValue(msg.resultId, msg.row, msg.col);
          break;
        case "copyPage":
          this.handleCopyPage(msg.format);
          break;
        case "copyRange":
          this.handleCopyRange(msg.range, msg.includeHeaders, msg.format);
          break;
        case "countTableRows":
          await this.handleCountTableRows(msg.table, msg.resultId);
          break;
        case "getChartQuery":
          await this.handleGetChartQuery(
            msg.resultId,
            msg.requestKey,
            msg.request
          );
          break;
        case "takeSnapshot":
          await this.handleTakeSnapshot();
          break;
        case "compareSnapshot":
          await this.handleCompareSnapshot(Boolean(msg.onlyChanges), msg.keyColumns);
          break;
        case "getDiffPage":
          await this.handleGetDiffPage(
            msg.page ?? 0,
            msg.pageSize,
            msg.onlyChanges
          );
          break;
        case "updateDiffOptions":
          await this.handleUpdateDiffOptions(msg);
          break;
        case "compareTables":
          await this.handleCompareTables(msg.leftTable, msg.rightTable);
          break;
        case "summarize":
          await this.handleSummarize(msg.table);
          break;
        case "describeTable":
          await this.handleDescribeTable(msg.table);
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
        case "getHistory":
          this.postToUi({ type: "historyLoaded", history: this.history });
          break;
        case "requestAttachFile":
          this.host.requestAttachFile();
          break;
        case "getColumnSummary":
          await this.handleGetColumnSummary(msg.column, msg.resultId);
          break;
        case "getColumnSparklines":
          await this.handleGetColumnSparklines(
            msg.columns,
            msg.resultId,
            Boolean(msg.allowRemoteScan),
            msg.mode ?? "auto",
            msg.requestGen
          );
          break;
        case "hideAskAiButton":
          break;
        case "promptCompareTable":
          await this.handlePromptCompareTable(msg.table);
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

  private async handleGetSchema(): Promise<void> {
    const provider = await this.ensureProvider();
    const schema = await provider.getSchema({ lazyCounts: true });
    this.cachedSchema = schema;
    this.postToUi({ type: "schemaLoaded", schema });
  }

  private async loadTable(
    table: string,
    page: number,
    sortCol?: string,
    sortDir?: SortDir,
    pageSize?: number,
    filters?: ColumnFilter[]
  ): Promise<void> {
    const provider = await this.ensureProvider();
    const opGen = ++this.navGen;
    const isStale = () => this.disposed || this.navGen !== opGen;
    const effectivePageSize = normalizePageSize(pageSize ?? this.currentPageSize);
    this.currentPageSize = effectivePageSize;

    const cleanFilters = filters?.length ? filters : undefined;
    const res = await provider.getTableData(
      table,
      page,
      sortCol,
      sortDir,
      undefined,
      effectivePageSize,
      isStale,
      cleanFilters
    );
    if (isStale()) return;

    const resultId = this.nextResultId++;
    const source: ActiveResultSource = {
      kind: "table",
      table,
      sortColumn: sortCol,
      sortDir,
      filters: cleanFilters,
    };
    this.chartGen++;
    this.activeResult = {
      resultId,
      source,
      columns: res.columns,
      rows: res.rows,
      originalRows: res.rows,
      cellImageByRow: buildCellImageRowMap(res.rows, res.cellImages),
      totalRows: res.totalRows,
      totalRowsEstimated: res.totalRowsEstimated,
      hasMore: res.hasMore,
      timeMs: res.timeMs,
      page,
      pageSize: effectivePageSize,
      sortColumn: sortCol,
      sortDir,
      filters: cleanFilters,
    };
    this.postQueryResultMessage(this.activeResult, res.rows);
  }

  private async handleRunQuery(
    msg: Extract<ExtensionMessage, { type: "runQuery" }>
  ): Promise<void> {
    const provider = await this.ensureProvider();
    const opGen = ++this.navGen;
    const sql = msg.sql.trim();
    if (!sql) return;

    if (!msg.skipHistory) {
      this.recordHistory(sql);
    }

    const cleanFilters = msg.filters?.length ? msg.filters : undefined;
    const sortCol = msg.sortColumn ?? undefined;
    const sortDir = msg.sortDir;

    const wrappable = isWrappableSelectSql(sql);
    const effectiveSql =
      wrappable && (cleanFilters || sortCol)
        ? (buildWrappedQuerySql(sql, {
            filters: cleanFilters,
            sortColumn: sortCol,
            sortDir,
            dialect: "duckdb",
          }) ?? sql)
        : sql;

    const res = await provider.runQuery(effectiveSql, this.maxQueryRows);
    if (this.disposed || this.navGen !== opGen) return;

    const resultId = this.nextResultId++;
    const source: ActiveResultSource = {
      kind: "query",
      baseSql: sql,
      contextTable: msg.contextTable,
      sortColumn: sortCol,
      sortDir,
      sqlAlreadySorted: Boolean(wrappable && sortCol),
      filters: cleanFilters,
    };

    const pageSize = this.currentPageSize;
    this.chartGen++;
    this.activeResult = {
      resultId,
      source,
      columns: res.columns,
      rows: res.rows,
      originalRows: res.rows,
      cellImageByRow: buildCellImageRowMap(res.rows, res.cellImages),
      totalRows: res.rows.length,
      truncated: res.truncated,
      timeMs: res.timeMs,
      page: 0,
      pageSize,
      sortColumn: sortCol,
      sortDir,
      filters: cleanFilters,
      executedSql: effectiveSql,
    };

    const pageRows = res.rows.slice(0, pageSize);
    this.postQueryResultMessage(this.activeResult, pageRows);

    if (isSchemaMutatingSql(sql) && !this.disposed && this.navGen === opGen) {
      const refreshedSchema = await provider.getSchema({ lazyCounts: true });
      if (!this.disposed && this.navGen === opGen) {
        this.cachedSchema = refreshedSchema;
        this.postToUi({ type: "schemaLoaded", schema: refreshedSchema });
      }
    }
  }

  private handleGetQueryPage(
    resultId: number,
    page: number,
    pageSize?: number
  ): void {
    const active = this.activeResult;
    if (!active || active.resultId !== resultId) return;
    if (active.source.kind === "table") {
      void this.loadTable(
        active.source.table,
        page,
        active.sortColumn,
        active.sortDir,
        pageSize ?? active.pageSize,
        active.filters
      );
      return;
    }
    const effectivePageSize = normalizePageSize(pageSize ?? active.pageSize);
    this.currentPageSize = effectivePageSize;
    const totalPages = Math.max(1, Math.ceil(active.rows.length / effectivePageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    active.page = safePage;
    active.pageSize = effectivePageSize;
    const start = safePage * effectivePageSize;
    const pageRows = active.rows.slice(start, start + effectivePageSize);
    this.postQueryResultMessage(active, pageRows);
  }

  private async handleFilterQueryResult(
    msg: Extract<ExtensionMessage, { type: "filterQueryResult" }>
  ): Promise<void> {
    const active = this.activeResult;
    if (!active || active.resultId !== msg.resultId) return;
    const filters = msg.filters.length > 0 ? msg.filters : undefined;

    if (active.source.kind === "table") {
      await this.loadTable(
        active.source.table,
        0,
        active.sortColumn,
        active.sortDir,
        active.pageSize,
        filters
      );
      return;
    }

    const baseSql = active.source.baseSql;
    if (msg.applyToSql && baseSql && isWrappableSelectSql(baseSql)) {
      const needsSort = Boolean(
        active.sortColumn && !active.source.sqlAlreadySorted
      );
      const bakedSql = buildWrappedQuerySql(baseSql, {
        filters,
        sortColumn: needsSort ? active.sortColumn : undefined,
        sortDir: active.sortDir,
        dialect: "duckdb",
      });
      if (!bakedSql) return;
      await this.handleRunQuery({
        type: "runQuery",
        sql: bakedSql,
        sortColumn: active.sortColumn ?? null,
        sortDir: active.sortDir,
        contextTable: active.source.contextTable,
      });
      return;
    }

    if (baseSql && isWrappableSelectSql(baseSql)) {
      await this.handleRunQuery({
        type: "runQuery",
        sql: baseSql,
        filters,
        sortColumn: active.sortColumn ?? null,
        sortDir: active.sortDir,
        contextTable: active.source.contextTable,
        skipHistory: true,
      });
      return;
    }

    const filteredRows = filters
      ? filterRowsByColumnFilters(active.originalRows, active.columns, filters)
      : active.originalRows;
    const resultId = this.nextResultId++;
    this.chartGen++;
    this.activeResult = {
      ...active,
      resultId,
      filters,
      rows: filteredRows,
      totalRows: filteredRows.length,
      page: 0,
      source: { ...active.source, filters },
    };
    this.postQueryResultMessage(
      this.activeResult,
      filteredRows.slice(0, active.pageSize)
    );
  }

  private async handleSortQueryResult(
    msg: Extract<ExtensionMessage, { type: "sortQueryResult" }>
  ): Promise<void> {
    const active = this.activeResult;
    if (!active || active.resultId !== msg.resultId) return;
    const sortCol = msg.sortColumn ?? undefined;
    const sortDir: SortDir = msg.sortDir === "DESC" ? "DESC" : "ASC";

    if (active.source.kind === "table") {
      await this.loadTable(
        active.source.table,
        0,
        sortCol,
        sortDir,
        active.pageSize,
        active.filters
      );
      return;
    }

    if (msg.wrapInSql && active.source.baseSql && isWrappableSelectSql(active.source.baseSql)) {
      await this.handleRunQuery({
        type: "runQuery",
        sql: active.source.baseSql,
        filters: active.filters,
        sortColumn: sortCol ?? null,
        sortDir,
        contextTable: active.source.contextTable,
        skipHistory: true,
      });
      return;
    }

    if (!sortCol) {
      const restored = active.filters
        ? filterRowsByColumnFilters(active.originalRows, active.columns, active.filters)
        : active.originalRows;
      active.rows = restored;
      active.sortColumn = undefined;
      active.sortDir = undefined;
      active.page = 0;
      active.source = { ...active.source, sortColumn: undefined, sortDir: undefined };
      this.postQueryResultMessage(active, active.rows.slice(0, active.pageSize));
      return;
    }

    const colIdx = active.columns.findIndex((c) => c.name === sortCol);
    if (colIdx < 0) return;
    const sorted = sortRowsByColumn(
      active.rows,
      colIdx,
      active.columns[colIdx].type,
      sortDir
    );
    active.rows = sorted;
    active.sortColumn = sortCol;
    active.sortDir = sortDir;
    active.page = 0;
    active.source = { ...active.source, sortColumn: sortCol, sortDir };
    this.postQueryResultMessage(active, sorted.slice(0, active.pageSize));
  }

  private getCurrentPageRows(): unknown[][] {
    const active = this.activeResult;
    if (!active) return [];
    if (active.source.kind === "table") {
      return active.rows;
    }
    const start = active.page * active.pageSize;
    return active.rows.slice(start, start + active.pageSize);
  }

  private handleCopyColumn(colIdx: number, unique: boolean): void {
    const active = this.activeResult;
    if (!active || colIdx < 0 || colIdx >= active.columns.length) return;
    const lines = formatColumnLines(this.getCurrentPageRows(), colIdx, unique);
    this.host.writeClipboard(lines.join("\n"));
    this.postToUi({
      type: "copied",
      message: `Copied ${lines.length} ${unique ? "unique " : ""}value${lines.length === 1 ? "" : "s"}`,
    });
  }

  private async handleGetCellValue(
    resultId: number,
    rowIdx: number,
    colIdx: number
  ): Promise<void> {
    const active = this.activeResult;
    if (!active || active.resultId !== resultId) return;
    const pageRows = this.getCurrentPageRows();
    const rowArr = pageRows[rowIdx];
    const raw = rowArr?.[colIdx];
    const storedImg = rowArr
      ? active.cellImageByRow?.get(rowArr)?.get(colIdx)
      : undefined;
    const { image, imageOmittedReason } = await resolveCellImageForValue({
      storedImg,
      rawValue: raw,
      provider: this.provider,
      tableSource:
        active.source.kind === "table"
          ? {
              table: active.source.table,
              filters: active.filters,
              sortColumn: active.sortColumn,
              sortDir: active.sortDir,
              offset: active.page * active.pageSize + rowIdx,
            }
          : undefined,
      columnName: active.columns[colIdx]?.name,
      schemaTables: this.cachedSchema?.tables,
    });

    this.postToUi({
      type: "cellValue",
      resultId,
      row: rowIdx,
      col: colIdx,
      value: raw === null || raw === undefined ? null : String(raw),
      ...(image ? { image } : {}),
      ...(imageOmittedReason ? { imageOmittedReason } : {}),
    });
  }

  private handleCopyPage(format: "csv" | "json"): void {
    const active = this.activeResult;
    if (!active) return;
    const pageRows = this.getCurrentPageRows();
    const text =
      format === "csv"
        ? formatPageAsCsv(active.columns, pageRows)
        : formatPageAsJson(active.columns, pageRows);
    this.host.writeClipboard(text);
    this.postToUi({
      type: "copied",
      message: `Copied ${pageRows.length} rows as ${format.toUpperCase()}`,
    });
  }

  private handleCopyRange(
    range: { minRow: number; maxRow: number; minCol: number; maxCol: number },
    includeHeaders?: boolean,
    rawFormat?: CopyRangeFormat
  ): void {
    const active = this.activeResult;
    if (!active) return;
    const pageRows = this.getCurrentPageRows();
    if (pageRows.length === 0 || active.columns.length === 0) return;
    const clamped = clampCopyRange(range, pageRows.length, active.columns.length);
    const format: CopyRangeFormat =
      rawFormat === "csv" || rawFormat === "json" ? rawFormat : "tsv";
    const withHeaders =
      format === "csv" ? includeHeaders !== false : Boolean(includeHeaders);
    const text =
      format === "json"
        ? formatRangeAsJson(pageRows, active.columns, clamped)
        : format === "csv"
          ? formatRangeAsCsv(pageRows, active.columns, clamped, {
              includeHeaders: withHeaders,
            })
          : formatRangeAsTsv(pageRows, active.columns, clamped, {
              includeHeaders: withHeaders,
            });
    this.host.writeClipboard(text);
    const rows = clamped.maxRow - clamped.minRow + 1;
    const cols = clamped.maxCol - clamped.minCol + 1;
    const isFullRows = cols === active.columns.length;
    const jsonLabel = isFullRows
      ? rows === 1
        ? "row"
        : `${rows} rows`
      : `${rows}×${cols} cell${rows * cols === 1 ? "" : "s"}`;
    const message =
      format === "json"
        ? `Copied ${jsonLabel} as JSON`
        : format === "csv"
          ? withHeaders
            ? `Copied ${rows}×${cols} cells + headers as CSV`
            : `Copied ${rows}×${cols} cells as CSV`
          : rows === 1 && cols === 1 && !withHeaders
            ? "Copied cell"
            : withHeaders
              ? `Copied ${rows}×${cols} cells + headers as TSV`
              : `Copied ${rows}×${cols} cells as TSV`;
    this.postToUi({
      type: "copied",
      message,
    });
  }

  private async handleCountTableRows(
    table: string,
    resultId?: number
  ): Promise<void> {
    const provider = await this.ensureProvider();
    if (!provider.countTableRows) return;
    const count = await provider.countTableRows(table);
    if (count < 0) return;
    const entry = this.cachedSchema?.tables.find((t) => t.name === table);
    if (entry) {
      entry.rowCount = count;
      entry.rowCountEstimated = undefined;
    }
    if (
      this.activeResult?.source.kind === "table" &&
      this.activeResult.source.table === table &&
      !this.activeResult.filters?.length
    ) {
      this.activeResult.totalRows = count;
      this.activeResult.totalRowsEstimated = false;
    }
    this.postToUi({
      type: "tableCountUpdated",
      table,
      rowCount: count,
      rowCountEstimated: false,
      resultId,
    });
  }

  private async handleGetChartQuery(
    resultId: number | undefined,
    requestKey: string,
    request: ChartQueryRequest
  ): Promise<void> {
    const active = this.activeResult;
    if (!active) return;
    if (resultId !== undefined && active.resultId !== resultId) return;
    const targetResultId = active.resultId;
    const myChartGen = ++this.chartGen;
    const isStale = () =>
      this.disposed ||
      this.chartGen !== myChartGen ||
      this.activeResult?.resultId !== targetResultId;
    try {
      const provider = await this.ensureProvider();
      if (isStale()) return;
      const result = await runDuckDbChartQuery({
        runner: (sql, maxRows) => provider.runQuery(sql, maxRows),
        source: active.source,
        columns: active.columns,
        schemaTables: this.cachedSchema?.tables,
        request,
        isStale,
      });
      if (isStale()) return;
      const msg: ChartResultMsg = {
        type: "chartResult",
        resultId: targetResultId,
        requestKey,
        result,
      };
      this.postToUi(msg);
    } catch (err: unknown) {
      if (isStale()) return;
      const msg: ChartResultMsg = {
        type: "chartResult",
        resultId: targetResultId,
        requestKey,
        error: err instanceof Error ? err.message : String(err),
      };
      this.postToUi(msg);
    }
  }

  private async collectSnapshotRows(active: ActiveResultState): Promise<{
    rows: unknown[][];
    truncated: boolean;
  }> {
    if (active.source.kind === "table") {
      const provider = await this.ensureProvider();
      const res = await provider.getTableData(
        active.source.table,
        0,
        active.sortColumn,
        active.sortDir,
        undefined,
        SNAPSHOT_MAX_ROWS,
        () => this.disposed,
        active.filters
      );
      const rows = res.rows.slice(0, SNAPSHOT_MAX_ROWS);
      const truncated =
        Boolean(res.hasMore) ||
        res.rows.length > SNAPSHOT_MAX_ROWS ||
        (res.totalRows >= 0 && res.totalRows > rows.length);
      return { rows, truncated };
    }
    const rows = active.rows.slice(0, SNAPSHOT_MAX_ROWS);
    const truncated =
      active.rows.length > SNAPSHOT_MAX_ROWS ||
      Boolean(active.truncated) ||
      (active.totalRows >= 0 && active.totalRows > rows.length);
    return { rows, truncated };
  }

  private async handleTakeSnapshot(): Promise<void> {
    const active = this.activeResult;
    if (!active) return;
    const { rows, truncated } = await this.collectSnapshotRows(active);
    const label =
      active.source.kind === "table" ? active.source.table : "Query result";
    this.snapshot = {
      label,
      columns: active.columns.map((c) => ({ ...c })),
      rows,
      truncated,
    };
    this.postToUi({
      type: "snapshotSaved",
      rowCount: rows.length,
      colCount: active.columns.length,
      label,
      truncated,
    });
  }

  private async handleCompareSnapshot(
    onlyChanges: boolean,
    keyColumns?: string[]
  ): Promise<void> {
    const active = this.activeResult;
    const snap = this.snapshot;
    if (!active || !snap) return;

    const { rows: currRows, truncated: currTruncated } =
      await this.collectSnapshotRows(active);
    const currentLabel =
      active.source.kind === "table" ? active.source.table : "Query result";

    const autoKey = detectInMemoryAutoKey(
      snap.columns,
      snap.rows,
      active.columns,
      currRows
    );
    const chosenKeys = keyColumns ?? autoKey;
    const diff = computeTableDiff(
      snap.columns,
      snap.rows,
      active.columns,
      currRows,
      { keyColumns: chosenKeys }
    );
    const changedOnlyRows = diff.rows.filter((r) => r.status !== "unchanged");
    this.activeDiff = {
      mode: "memory",
      snapCols: snap.columns,
      snapRows: snap.rows,
      currCols: active.columns,
      currRows,
      columns: diff.columns,
      allRows: diff.rows,
      changedOnlyRows,
      summary: diff.summary,
      schemaChanges: diff.schemaChanges,
      sharedColumns: diff.sharedColumns,
      keyColumns: diff.keyColumns,
      autoKeyColumns: autoKey,
      duplicateKeys: Boolean(diff.duplicateKeys),
      snapshotLabel: snap.label,
      currentLabel,
      snapshotTruncated: snap.truncated,
      currentTruncated: currTruncated,
      onlyChanges,
      page: 0,
    };
    this.postDiffPage(0, this.currentPageSize);
  }

  private async handleCompareTables(
    leftTable: string,
    rightTable: string
  ): Promise<void> {
    const provider = await this.ensureProvider();
    const schema = this.cachedSchema ?? (await provider.getSchema({ lazyCounts: true }));
    const leftRel = quoteTableRef(leftTable, schema.tables);
    const rightRel = quoteTableRef(rightTable, schema.tables);
    const runner = (sql: string, maxRows?: number) =>
      provider.runQuery(sql, maxRows);
    const [leftCols, rightCols] = await Promise.all([
      describeDuckDbRelation(runner, leftRel),
      describeDuckDbRelation(runner, rightRel),
    ]);
    const alignedPreview = alignDiffColumns(leftCols, rightCols);
    const autoKey = await detectDuckDbAutoKey(
      runner,
      leftRel,
      rightRel,
      alignedPreview.sharedColumns
    );
    await this.rebuildDuckDbDiff({
      leftRel,
      rightRel,
      leftCols,
      rightCols,
      snapshotLabel: leftTable,
      currentLabel: rightTable,
      keyColumns: autoKey,
      autoKeyColumns: autoKey,
      onlyChanges: false,
      page: 0,
      pageSize: this.currentPageSize,
    });
  }

  private async rebuildDuckDbDiff(opts: {
    leftRel: string;
    rightRel: string;
    leftCols: ColumnInfo[];
    rightCols: ColumnInfo[];
    snapshotLabel: string;
    currentLabel: string;
    keyColumns: string[];
    autoKeyColumns: string[];
    onlyChanges: boolean;
    page: number;
    pageSize: number;
  }): Promise<void> {
    const provider = await this.ensureProvider();
    const plan = buildDuckDbDiffPlan({
      leftRel: opts.leftRel,
      rightRel: opts.rightRel,
      leftCols: opts.leftCols,
      rightCols: opts.rightCols,
      keyColumns: opts.keyColumns,
    });
    await provider.runQuery(buildDropDiffCacheSql(DEFAULT_DIFF_CACHE_TABLE_NAME));
    await provider.runQuery(plan.buildMaterializeSql(DEFAULT_DIFF_CACHE_TABLE_NAME));
    const sumRes = await provider.runQuery(
      plan.buildCachedSummarySql(DEFAULT_DIFF_CACHE_TABLE_NAME)
    );
    const sumRow = sumRes.rows[0] ?? [0, 0, 0, 0];
    const summary: DiffSummary = {
      added: Number(sumRow[0] ?? 0),
      removed: Number(sumRow[1] ?? 0),
      changed: Number(sumRow[2] ?? 0),
      unchanged: Number(sumRow[3] ?? 0),
    };
    this.activeDiff = {
      mode: "duckdb",
      leftRel: opts.leftRel,
      rightRel: opts.rightRel,
      leftCols: opts.leftCols,
      rightCols: opts.rightCols,
      plan,
      columns: plan.aligned.columns,
      summary,
      schemaChanges: plan.aligned.schemaChanges,
      sharedColumns: plan.aligned.sharedColumns,
      keyColumns: plan.keyColumns,
      autoKeyColumns: opts.autoKeyColumns,
      duplicateKeys: Boolean(sumRow[4]),
      snapshotLabel: opts.snapshotLabel,
      currentLabel: opts.currentLabel,
      onlyChanges: opts.onlyChanges,
      page: opts.page,
    };
    await this.postDiffPage(opts.page, opts.pageSize);
  }

  private async handlePromptCompareTable(sourceTable: string): Promise<void> {
    const provider = await this.ensureProvider();
    const schema =
      this.cachedSchema ?? (await provider.getSchema({ lazyCounts: true }));
    const candidates = schema.tables
      .map((t) => t.name)
      .filter((name) => name !== sourceTable);
    if (candidates.length === 0) {
      this.postToUi({
        type: "copied",
        message: "Need at least two tables to compare — attach another file first.",
      });
      return;
    }
    let targetTable: string | undefined;
    if (this.host.pickCompareTable) {
      targetTable = await this.host.pickCompareTable(sourceTable, candidates);
      if (!targetTable) return;
    } else {
      const activeTable =
        this.activeResult?.source.kind === "table"
          ? this.activeResult.source.table
          : undefined;
      targetTable =
        activeTable && activeTable !== sourceTable
          ? activeTable
          : candidates[0];
    }
    await this.handleCompareTables(sourceTable, targetTable);
  }

  private async handleGetDiffPage(
    page: number,
    pageSize?: number,
    onlyChanges?: boolean
  ): Promise<void> {
    if (!this.activeDiff) return;
    if (onlyChanges !== undefined) {
      this.activeDiff.onlyChanges = onlyChanges;
    }
    await this.postDiffPage(page, pageSize ?? this.currentPageSize);
  }

  private async handleUpdateDiffOptions(
    msg: Extract<ExtensionMessage, { type: "updateDiffOptions" }>
  ): Promise<void> {
    const diff = this.activeDiff;
    if (!diff) return;
    const onlyChanges = msg.onlyChanges ?? diff.onlyChanges;
    const page = msg.page ?? 0;
    const pageSize = msg.pageSize ?? this.currentPageSize;

    if (msg.keyColumns) {
      if (diff.mode === "memory") {
        const recomputed = computeTableDiff(
          diff.snapCols,
          diff.snapRows,
          diff.currCols,
          diff.currRows,
          { keyColumns: msg.keyColumns }
        );
        diff.columns = recomputed.columns;
        diff.allRows = recomputed.rows;
        diff.changedOnlyRows = recomputed.rows.filter(
          (r) => r.status !== "unchanged"
        );
        diff.summary = recomputed.summary;
        diff.keyColumns = recomputed.keyColumns;
        diff.duplicateKeys = Boolean(recomputed.duplicateKeys);
        diff.onlyChanges = onlyChanges;
        diff.page = page;
        await this.postDiffPage(page, pageSize);
        return;
      }
      await this.rebuildDuckDbDiff({
        leftRel: diff.leftRel,
        rightRel: diff.rightRel,
        leftCols: diff.leftCols,
        rightCols: diff.rightCols,
        snapshotLabel: diff.snapshotLabel,
        currentLabel: diff.currentLabel,
        keyColumns: msg.keyColumns,
        autoKeyColumns: diff.autoKeyColumns,
        onlyChanges,
        page,
        pageSize,
      });
      return;
    }

    diff.onlyChanges = onlyChanges;
    diff.page = page;
    await this.postDiffPage(page, pageSize);
  }

  private async postDiffPage(page: number, pageSize: number): Promise<void> {
    const diff = this.activeDiff;
    if (!diff) return;
    const effectivePageSize = normalizePageSize(pageSize);

    if (diff.mode === "memory") {
      const sourceRows = diff.onlyChanges ? diff.changedOnlyRows : diff.allRows;
      const totalPages = Math.max(1, Math.ceil(sourceRows.length / effectivePageSize));
      const safePage = Math.max(0, Math.min(page, totalPages - 1));
      diff.page = safePage;
      const start = safePage * effectivePageSize;
      const msg: DiffResultMsg = {
        type: "diffResult",
        columns: diff.columns,
        rows: sourceRows.slice(start, start + effectivePageSize),
        totalRows: sourceRows.length,
        page: safePage,
        pageSize: effectivePageSize,
        summary: diff.summary,
        snapshotLabel: diff.snapshotLabel,
        currentLabel: diff.currentLabel,
        snapshotTruncated: diff.snapshotTruncated,
        currentTruncated: diff.currentTruncated,
        onlyChanges: diff.onlyChanges,
        schemaChanges: diff.schemaChanges,
        sharedColumns: diff.sharedColumns,
        keyColumns: diff.keyColumns,
        autoKeyColumns: diff.autoKeyColumns,
        duplicateKeys: diff.duplicateKeys,
        engine: "memory",
      };
      this.postToUi(msg);
      return;
    }

    const provider = await this.ensureProvider();
    const totalRows = diff.onlyChanges
      ? diff.summary.added + diff.summary.removed + diff.summary.changed
      : diff.summary.added +
        diff.summary.removed +
        diff.summary.changed +
        diff.summary.unchanged;
    const totalPages = Math.max(1, Math.ceil(totalRows / effectivePageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    diff.page = safePage;
    const pageSql = diff.plan.buildCachedPageSql({
      onlyChanges: diff.onlyChanges,
      page: safePage,
      pageSize: effectivePageSize,
      cacheTableName: DEFAULT_DIFF_CACHE_TABLE_NAME,
    });
    const res = await provider.runQuery(pageSql, effectivePageSize);
    const decoded = decodeDuckDbDiffPageRows(res.rows, diff.plan);
    const msg: DiffResultMsg = {
      type: "diffResult",
      columns: diff.columns,
      rows: decoded,
      totalRows,
      page: safePage,
      pageSize: effectivePageSize,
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
      duplicateKeys: diff.duplicateKeys,
      engine: "duckdb",
    };
    this.postToUi(msg);
  }

  private async handleSummarize(table: string): Promise<void> {
    const ref = quoteTableRef(table, this.cachedSchema?.tables);
    await this.handleRunQuery({
      type: "runQuery",
      sql: `SUMMARIZE ${ref}`,
      contextTable: table,
    });
  }

  private async handleDescribeTable(table: string): Promise<void> {
    const provider = await this.ensureProvider();
    if (!provider.describeTable) return;
    const res = await provider.describeTable(table);
    const resultId = this.nextResultId++;
    this.chartGen++;
    this.activeResult = {
      resultId,
      source: {
        kind: "query",
        baseSql: `DESCRIBE ${quoteTableRef(table, this.cachedSchema?.tables)}`,
        contextTable: table,
      },
      columns: res.columns,
      rows: res.rows,
      originalRows: res.rows,
      totalRows: res.rows.length,
      timeMs: res.timeMs,
      page: 0,
      pageSize: this.currentPageSize,
    };
    this.postQueryResultMessage(
      this.activeResult,
      res.rows.slice(0, this.currentPageSize)
    );
  }

  private async handleExportToFile(
    format: "csv" | "parquet" | "json",
    explicitSql?: string
  ): Promise<void> {
    if (this.pendingExportFormat) return;
    const provider = await this.ensureProvider();
    const derived = this.activeResult
      ? deriveActiveResultSql(
          this.activeResult.source,
          this.cachedSchema?.tables,
          "duckdb",
          "duckdb"
        )
      : null;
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

  private async handleGetColumnSummary(
    column: string,
    resultId?: number
  ): Promise<void> {
    const active = this.activeResult;
    if (!active) return;
    if (resultId !== undefined && active.resultId !== resultId) return;
    const colInfo = active.columns.find((c) => c.name === column);
    if (!colInfo) return;

    if (active.source.kind === "table" && this.provider) {
      try {
        const summary = await computeTableColumnSummary({
          provider: this.provider,
          table: active.source.table,
          column,
          columnType: colInfo.type,
          schemaTables: this.cachedSchema?.tables,
          filters: active.filters,
          isStale: () => this.disposed || this.activeResult?.resultId !== active.resultId,
        });
        this.postToUi({
          type: "columnSummary",
          resultId: active.resultId,
          column,
          summary,
        });
        return;
      } catch (err) {
        this.postToUi({
          type: "columnSummary",
          resultId: active.resultId,
          column,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    const summary = computeColumnSummaryInMemory(
      active.rows,
      active.columns,
      column,
      { truncated: Boolean(active.truncated) }
    );
    this.postToUi({
      type: "columnSummary",
      resultId: active.resultId,
      column,
      summary: summary ?? undefined,
    });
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

  private async handleGetColumnSparklines(
    columns?: string[],
    resultId?: number,
    allowRemoteScan = false,
    mode: SparklineScanMode = "auto",
    requestGen?: number
  ): Promise<void> {
    const active = this.activeResult;
    if (!active) return;
    if (resultId !== undefined && active.resultId !== resultId) return;
    const sparklineSig = `${active.resultId}|${mode}|${allowRemoteScan ? 1 : 0}`;
    const mySparklineGen =
      this.lastSparklineSig === sparklineSig
        ? this.sparklineGen
        : ++this.sparklineGen;
    this.lastSparklineSig = sparklineSig;
    const isStale = () =>
      this.disposed ||
      this.sparklineGen !== mySparklineGen ||
      this.activeResult?.resultId !== active.resultId;

    const tableName =
      active.source.kind === "table" ? active.source.table : undefined;
    await resolveColumnSparklines({
      sourceKind: active.source.kind,
      table: tableName,
      filters: active.filters,
      columns: active.columns,
      rows: active.rows,
      totalRows: active.totalRows,
      totalRowsEstimated: active.totalRowsEstimated,
      hasMore: active.hasMore,
      requestedColumns: Array.isArray(columns) ? columns : undefined,
      allowRemoteScan,
      mode,
      isRemote: tableName ? this.isRemoteTableName(tableName) : false,
      provider: this.provider,
      schemaTables: this.cachedSchema?.tables,
      isStale,
      postBatch: (sparklines) => {
        this.postToUi({
          type: "columnSparklines",
          resultId: active.resultId,
          sparklines,
          ...(requestGen !== undefined ? { requestGen } : {}),
        });
      },
    });
  }

  private postQueryResultMessage(
    active: ActiveResultState,
    pageRows: unknown[][]
  ): void {
    const derived = deriveActiveResultSql(
      active.source,
      this.cachedSchema?.tables,
      "duckdb",
      "duckdb"
    );
    const imageCells = collectPageImageBadges(pageRows, active.cellImageByRow);
    const { rows, truncatedCells } = truncatePageRows(pageRows);
    const allRowsLoaded =
      !active.hasMore &&
      active.totalRows >= 0 &&
      active.totalRows <= active.rows.length;
    const sparklinesAutoPaused =
      active.source.kind === "table" &&
      !allRowsLoaded &&
      this.isRemoteTableName(active.source.table)
        ? ("remote" as const)
        : undefined;
    const msg: QueryResultMsg = {
      type: "queryResult",
      resultId: active.resultId,
      columns: active.columns,
      rows,
      totalRows: active.totalRows,
      ...(active.totalRowsEstimated ? { totalRowsEstimated: true } : {}),
      ...(active.hasMore !== undefined ? { hasMore: active.hasMore } : {}),
      ...(active.truncated ? { truncated: true } : {}),
      ...(truncatedCells.length > 0 ? { truncatedCells } : {}),
      ...(imageCells.length > 0 ? { imageCells } : {}),
      ...(sparklinesAutoPaused ? { sparklinesAutoPaused } : {}),
      timeMs: active.timeMs,
      table: active.source.kind === "table" ? active.source.table : undefined,
      contextTable:
        active.source.kind === "query"
          ? active.source.contextTable
          : active.source.table,
      page: active.page,
      pageSize: active.pageSize,
      sortColumn: active.sortColumn,
      sortDir: active.sortDir,
      filters: active.filters,
      executedSql: active.executedSql,
      activeSql: derived.activeSql,
      exportSql: derived.exportSql,
      canExport: derived.canExport,
    };
    this.postToUi(msg);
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
    this.sparklineGen++;
    this.chartGen++;
    this.provider?.dispose();
    this.provider = null;
  }
}
