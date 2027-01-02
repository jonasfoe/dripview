import { computeTableColumnSummary } from "./columnSummary";
import type { CoreDiffController } from "./coreDiff";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormatSpecs";
import {
  buildWrappedQuerySql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
  type DerivedResultSql,
} from "./resultState";
import { isSchemaMutatingSql } from "./scratchpadUri";
import {
  resolveCellImageForValue,
  resolveColumnSparklines,
} from "./sessionHelpers";
import {
  clampCopyRange,
  formatColumnLines,
  formatPageAsCsv,
  formatPageAsJson,
  formatRangeAsCsv,
  formatRangeAsJson,
} from "./shared/exportFormat";
import {
  PAGE_SIZE,
  buildCellImageRowMap,
  buildFallbackDiagramData,
  buildWhereClauseSql,
  collectPageImageBadges,
  computeColumnSummaryInMemory,
  filterRowsByColumnFilters,
  formatRangeAsTsv,
  normalizePageSize,
  runDuckDbChartQuery,
  sortRowsByColumn,
  truncatePageRows,
  type ChartQueryRequest,
  type ChartQueryResult,
  type ChartResultMsg,
  type ColumnFilter,
  type ColumnInfo,
  type CopyRangeFormat,
  type ExtensionMessage,
  type HighlightSearch,
  type QueryResultMsg,
  type SchemaInfo,
  type SortDir,
  type SqlDialect,
  type StoredCellImage,
  type WebviewIncomingMessage,
} from "./shared/types";

export interface ActiveResultState {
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
}

export interface PostQueryResultOpts {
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
  preserveView?: boolean;
  preserveTabId?: number;
}

export interface CoreSessionHost {
  readonly provider: IDataProvider | null;
  readonly disposed: boolean;
  readonly cachedSchema: SchemaInfo | null;
  setCachedSchema(schema: SchemaInfo): void;
  getMaxQueryRows(): number;
  getSqlDialect(): SqlDialect;
  quoteTable(table: string): string;
  isRemoteSource(table?: string): boolean;
  getSparklinesAutoPaused(
    source: ActiveResultSource,
    pageRowCount: number,
    totalRows: number,
    hasMore?: boolean
  ): "remote" | "native" | undefined;
  postMessage(msg: WebviewIncomingMessage): Promise<void> | void;
  writeClipboard(text: string): Promise<void> | void;
  getHistory(): string[];
  addToHistory(sql: string): void;
  ensureDuckDbEngine(actionLabel: string): Promise<boolean>;
  readonly postCancelImmediately?: boolean;
  fetchTableRowsForSnapshot?(
    source: Extract<ActiveResultSource, { kind: "table" }>,
    limit: number
  ): Promise<IQueryResult>;
  onAfterSelectTable?(
    table: string,
    result: IQueryResult,
    isStale: () => boolean
  ): Promise<void>;
  onAfterPostQueryResult?(info: {
    result: IQueryResult;
    source: ActiveResultSource;
    resultId: number;
    navGen: number;
  }): void;
  onMaterializeQueryResult?(info: {
    resultId: number;
    result: IQueryResult;
    storedRows: unknown[][];
    truncated: boolean;
    source: ActiveResultSource;
    executedSql?: string;
    preserveTabId?: number;
  }): Promise<void>;
  onTableResultPosted?(): Promise<void>;
  isResultBackedByStore?(resultId: number): boolean;
  isEditInSqlDisabled?(resultId: number): boolean;
  filterResultStoreQuery?(
    resultId: number,
    filters: ColumnFilter[] | undefined,
    sortColumn?: string,
    sortDir?: SortDir
  ): Promise<IQueryResult | null>;
  runResultStoreChartQuery?(
    resultId: number,
    request: ChartQueryRequest,
    isStale: () => boolean
  ): Promise<ChartQueryResult | null>;
  onClearTransientDiff?(): void;
  readonly diffCtrl?: CoreDiffController;
}

export class CoreViewerSession {
  activeResult: ActiveResultState | null = null;
  currentPageSize = PAGE_SIZE;
  private nextResultId = 1;
  private navGen = 0;
  private summaryGen = 0;
  private sparklineGen = 0;
  private lastSparklineSig: string | null = null;
  private chartGen = 0;
  private diagramGen = 0;
  private activeBackgroundOps = 0;
  private activeForegroundOps = 0;

  constructor(private readonly host: CoreSessionHost) {}

  private preemptBackgroundOps(): void {
    this.sparklineGen++;
    this.summaryGen++;
    this.chartGen++;
    this.lastSparklineSig = null;
    if (this.activeBackgroundOps > 0 && this.activeForegroundOps === 0) {
      this.host.provider?.interrupt?.();
    }
  }

  getNavGen(): number {
    return this.navGen;
  }

  bumpNavGen(): number {
    return ++this.navGen;
  }

  isNavStale(expectedGen: number): boolean {
    return this.host.disposed || this.navGen !== expectedGen;
  }

  invalidateAsyncGens(): void {
    this.navGen++;
    this.summaryGen++;
    this.sparklineGen++;
    this.chartGen++;
    this.diagramGen++;
  }

  resetForNewSource(): void {
    this.activeResult = null;
    this.lastSparklineSig = null;
    this.summaryGen++;
    this.sparklineGen++;
    this.chartGen++;
    this.diagramGen++;
  }

  deriveActiveSql(): DerivedResultSql | null {
    if (!this.activeResult) return null;
    return deriveActiveResultSql(
      this.activeResult.source,
      this.host.cachedSchema?.tables,
      this.host.provider?.engineKind,
      this.host.getSqlDialect()
    );
  }

  getActivePageRows(): unknown[][] {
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

  async postQueryResult(
    result: IQueryResult,
    opts: PostQueryResultOpts
  ): Promise<void> {
    const hostPaginated = opts.source.kind === "query";
    const maxRows = this.host.getMaxQueryRows();
    const cappedByHost = hostPaginated && result.rows.length > maxRows;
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
      this.host.cachedSchema?.tables,
      this.host.provider?.engineKind,
      this.host.getSqlDialect()
    );

    if (this.host.onClearTransientDiff) {
      this.host.onClearTransientDiff();
    } else {
      this.host.diffCtrl?.clearTransientOnQueryResult();
    }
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
    const sparklinesAutoPaused = this.host.getSparklinesAutoPaused(
      opts.source,
      pageRows.length,
      totalRows,
      result.hasMore
    );

    if (opts.source.kind === "query" && this.host.onMaterializeQueryResult) {
      await this.host.onMaterializeQueryResult({
        resultId: id,
        result,
        storedRows,
        truncated,
        source: opts.source,
        executedSql: opts.executedSql,
        preserveTabId: opts.preserveTabId,
      });
    } else if (opts.source.kind === "table" && this.host.onTableResultPosted) {
      await this.host.onTableResultPosted();
    }
    const backedByStore = Boolean(this.host.isResultBackedByStore?.(id));
    const disableEditInSql = Boolean(this.host.isEditInSqlDisabled?.(id));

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
      canExport: derived.canExport || backedByStore,
      ...(backedByStore ? { backedByResultStore: true } : {}),
      ...(disableEditInSql ? { disableEditInSql: true } : {}),
      ...(opts.preserveView ? { preserveView: true } : {}),
    };
    await this.host.postMessage(msg);

    this.host.onAfterPostQueryResult?.({
      result,
      source: opts.source,
      resultId: id,
      navGen: opts.navGen ?? this.navGen,
    });
  }

  async postHostPaginatedPage(requestedPage: number): Promise<void> {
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
      this.host.cachedSchema?.tables,
      this.host.provider?.engineKind,
      this.host.getSqlDialect()
    );
    const backedByStore = Boolean(
      this.host.isResultBackedByStore?.(this.activeResult.id)
    );
    const disableEditInSql = Boolean(
      this.host.isEditInSqlDisabled?.(this.activeResult.id)
    );
    await this.host.postMessage({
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
      canExport: derived.canExport || backedByStore,
      ...(backedByStore ? { backedByResultStore: true } : {}),
      ...(disableEditInSql ? { disableEditInSql: true } : {}),
    });
  }

  async collectActiveDatasetRows(limit: number): Promise<{
    resultId: number;
    columns: ColumnInfo[];
    rows: unknown[][];
    totalRows: number;
    truncated: boolean;
    label: string;
  } | null> {
    if (!this.activeResult || !this.host.provider) return null;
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

    if (this.host.fetchTableRowsForSnapshot) {
      const res = await this.host.fetchTableRowsForSnapshot(source, limit);
      const rows = res.rows.slice(0, limit);
      const truncated = Boolean(
        res.truncated ||
          res.hasMore ||
          res.rows.length > limit ||
          (res.totalRows >= 0 && res.totalRows > rows.length)
      );
      return {
        resultId: active.id,
        columns: res.columns.length > 0 ? res.columns : active.columns,
        rows,
        totalRows: res.totalRows >= 0 ? res.totalRows : active.totalRows,
        truncated,
        label,
      };
    }

    if (this.host.provider.engineKind === "duckdb") {
      const fullTableSql = deriveActiveResultSql(
        source,
        this.host.cachedSchema?.tables,
        "duckdb"
      ).exportSql!;
      const res = await this.host.provider.runQuery(fullTableSql, limit);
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
    const res = await this.host.provider.getTableData(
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

  async loadTable(
    table: string,
    page: number,
    sortColumn?: string,
    sortDir?: SortDir,
    pageSize?: number,
    filters?: ColumnFilter[]
  ): Promise<void> {
    if (!this.host.provider) return;
    this.preemptBackgroundOps();
    const opGen = ++this.navGen;
    const isStale = () => this.host.disposed || this.navGen !== opGen;
    if (typeof pageSize === "number") {
      this.currentPageSize = normalizePageSize(pageSize);
    }
    const cleanSortCol = sortColumn || undefined;
    const cleanFilters =
      Array.isArray(filters) && filters.length > 0 ? filters : undefined;
    this.activeForegroundOps++;
    let result: IQueryResult;
    try {
      result = await this.host.provider.getTableData(
        table,
        page,
        cleanSortCol,
        sortDir,
        undefined,
        this.currentPageSize,
        isStale,
        cleanFilters
      );
    } finally {
      this.activeForegroundOps--;
    }
    if (isStale()) return;
    await this.postQueryResult(result, {
      source: {
        kind: "table",
        table,
        sortColumn: cleanSortCol,
        sortDir,
        filters: cleanFilters,
      },
      page,
      navGen: opGen,
    });
    if (isStale()) return;
    if (table && !cleanFilters?.length && this.host.onAfterSelectTable) {
      await this.host.onAfterSelectTable(table, result, isStale);
    }
  }

  async postError(err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    if (/interrupt/i.test(message)) {
      await this.host.postMessage({ type: "queryCancelled" });
    } else {
      await this.host.postMessage({ type: "error", message });
    }
  }

  async handleMessage(msg: ExtensionMessage): Promise<boolean> {
    let opGen: number | undefined;
    try {
      switch (msg.type) {
        case "selectTable": {
          if (!this.host.provider) return true;
          opGen = this.navGen + 1;
          await this.loadTable(
            msg.table,
            msg.page ?? 0,
            msg.sortColumn ?? undefined,
            msg.sortDir,
            msg.pageSize,
            msg.filters
          );
          return true;
        }
        case "runQuery": {
          if (!this.host.provider) return true;
          this.preemptBackgroundOps();
          opGen = ++this.navGen;
          const isStale = () => this.host.disposed || this.navGen !== opGen;
          if (!msg.skipHistory) {
            this.host.addToHistory(msg.sql);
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
                  dialect: this.host.getSqlDialect(),
                })!
              : msg.sql;
          this.activeForegroundOps++;
          let result: IQueryResult;
          try {
            result = await this.host.provider.runQuery(
              execSql,
              this.host.getMaxQueryRows()
            );
          } finally {
            this.activeForegroundOps--;
          }
          if (isStale()) return true;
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
            navGen: opGen,
          });
          if (
            isSchemaMutatingSql(msg.sql) &&
            this.host.provider.engineKind === "duckdb" &&
            !isStale()
          ) {
            const refreshedSchema = await this.host.provider.getSchema({
              lazyCounts: true,
            });
            if (!isStale()) {
              this.host.setCachedSchema(refreshedSchema);
              await this.host.postMessage({
                type: "schemaLoaded",
                schema: refreshedSchema,
              });
            }
          }
          return true;
        }
        case "cancelQuery": {
          this.host.provider?.interrupt?.();
          if (this.host.postCancelImmediately) {
            await this.host.postMessage({ type: "queryCancelled" });
          }
          return true;
        }
        case "getQueryPage": {
          if (
            !this.activeResult ||
            this.activeResult.source.kind !== "query" ||
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          const requested =
            typeof msg.page === "number" ? Math.floor(msg.page) : 0;
          await this.postHostPaginatedPage(requested);
          return true;
        }
        case "filterQueryResult": {
          if (!this.activeResult || this.activeResult.id !== msg.resultId) {
            return true;
          }
          const filters = Array.isArray(msg.filters) ? msg.filters : [];
          const nextFilters = filters.length > 0 ? filters : undefined;
          if (this.activeResult.source.kind === "table") {
            opGen = this.navGen + 1;
            await this.loadTable(
              this.activeResult.source.table,
              0,
              this.activeResult.source.sortColumn,
              this.activeResult.source.sortDir,
              this.currentPageSize,
              nextFilters
            );
            return true;
          }
          opGen = ++this.navGen;
          const isStale = () => this.host.disposed || this.navGen !== opGen;
          const querySource = this.activeResult.source;
          const dialect = this.host.getSqlDialect();

          if (msg.applyToSql) {
            if (
              !this.host.provider ||
              !querySource.baseSql ||
              !isWrappableSelectSql(querySource.baseSql)
            ) {
              return true;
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
            if (!bakedSql) return true;
            this.preemptBackgroundOps();
            this.host.addToHistory(bakedSql);
            this.activeForegroundOps++;
            let result: IQueryResult;
            try {
              result = await this.host.provider.runQuery(
                bakedSql,
                this.host.getMaxQueryRows()
              );
            } finally {
              this.activeForegroundOps--;
            }
            if (isStale()) return true;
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
              navGen: opGen,
            });
            return true;
          }

          if (
            !msg.applyToSql &&
            this.host.filterResultStoreQuery &&
            this.host.isResultBackedByStore?.(this.activeResult.id)
          ) {
            const storeRes = await this.host.filterResultStoreQuery(
              this.activeResult.id,
              nextFilters,
              querySource.sqlAlreadySorted ? undefined : querySource.sortColumn,
              querySource.sortDir
            );
            if (storeRes) {
              this.activeResult.rows = storeRes.rows;
              this.activeResult.totalRows = storeRes.rows.length;
              querySource.filters = nextFilters;
              await this.postHostPaginatedPage(0);
              return true;
            }
          }

          if (
            this.host.provider &&
            querySource.baseSql &&
            isWrappableSelectSql(querySource.baseSql)
          ) {
            this.preemptBackgroundOps();
            const execSql = nextFilters
              ? buildWrappedQuerySql(querySource.baseSql, {
                  filters: nextFilters,
                  dialect,
                })!
              : querySource.baseSql;
            this.activeForegroundOps++;
            let result: IQueryResult;
            try {
              result = await this.host.provider.runQuery(
                execSql,
                this.host.getMaxQueryRows()
              );
            } finally {
              this.activeForegroundOps--;
            }
            if (isStale()) return true;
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
              navGen: opGen,
            });
            return true;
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
              const dir: SortDir =
                querySource.sortDir === "DESC" ? "DESC" : "ASC";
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
          return true;
        }
        case "sortQueryResult": {
          if (
            !this.activeResult ||
            this.activeResult.source.kind !== "query" ||
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          const querySource = this.activeResult.source;
          if (msg.wrapInSql && msg.sortColumn) {
            if (!this.host.provider || this.host.provider.engineKind !== "duckdb") {
              return true;
            }
            const derived = deriveActiveResultSql(
              querySource,
              this.host.cachedSchema?.tables,
              "duckdb"
            );
            if (!derived.canWrapSortInSql || !querySource.baseSql) {
              return true;
            }
            opGen = ++this.navGen;
            const isStale = () => this.host.disposed || this.navGen !== opGen;
            const dir: SortDir = msg.sortDir === "DESC" ? "DESC" : "ASC";
            const wrappedSql = buildWrappedQuerySql(querySource.baseSql, {
              filters: querySource.filters,
              sortColumn: msg.sortColumn,
              sortDir: dir,
              dialect: "duckdb",
            });
            if (!wrappedSql) return true;
            this.preemptBackgroundOps();
            this.host.addToHistory(wrappedSql);
            this.activeForegroundOps++;
            let result: IQueryResult;
            try {
              result = await this.host.provider.runQuery(
                wrappedSql,
                this.host.getMaxQueryRows()
              );
            } finally {
              this.activeForegroundOps--;
            }
            if (isStale()) return true;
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
              navGen: opGen,
            });
            return true;
          }

          if (
            this.host.filterResultStoreQuery &&
            this.host.isResultBackedByStore?.(this.activeResult.id)
          ) {
            const nextSortCol = msg.sortColumn || undefined;
            const nextSortDir: SortDir | undefined = nextSortCol
              ? msg.sortDir === "DESC"
                ? "DESC"
                : "ASC"
              : undefined;
            const storeRes = await this.host.filterResultStoreQuery(
              this.activeResult.id,
              querySource.filters,
              nextSortCol,
              nextSortDir
            );
            if (storeRes) {
              this.activeResult.rows = storeRes.rows;
              this.activeResult.totalRows = storeRes.rows.length;
              querySource.sortColumn = nextSortCol;
              querySource.sortDir = nextSortDir;
              querySource.sqlAlreadySorted = false;
              await this.postHostPaginatedPage(0);
              return true;
            }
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
            if (colIdx === -1) return true;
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
          return true;
        }
        case "copyColumn": {
          if (!this.activeResult || typeof msg.col !== "number") return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          if (msg.col < 0 || msg.col >= this.activeResult.columns.length) {
            return true;
          }
          const pageRows = this.getActivePageRows();
          const lines = formatColumnLines(
            pageRows,
            msg.col,
            Boolean(msg.unique)
          );
          await this.host.writeClipboard(lines.join("\n"));
          await this.host.postMessage({
            type: "copied",
            message: msg.unique
              ? `Copied ${lines.length.toLocaleString()} unique value${lines.length !== 1 ? "s" : ""} (current page)`
              : `Copied ${lines.length.toLocaleString()} value${lines.length !== 1 ? "s" : ""} (current page)`,
          });
          return true;
        }
        case "getCellValue": {
          if (
            !this.activeResult ||
            this.activeResult.id !== msg.resultId ||
            typeof msg.row !== "number" ||
            typeof msg.col !== "number"
          ) {
            return true;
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
            provider: this.host.provider,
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
            schemaTables: this.host.cachedSchema?.tables,
          });

          await this.host.postMessage({
            type: "cellValue",
            resultId: this.activeResult.id,
            row: msg.row,
            col: msg.col,
            value: val === null || val === undefined ? null : String(val),
            ...(image ? { image } : {}),
            ...(imageOmittedReason ? { imageOmittedReason } : {}),
          });
          return true;
        }
        case "copyPage": {
          if (!this.activeResult) return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          const format = msg.format === "json" ? "json" : "csv";
          const pageRows = this.getActivePageRows();
          const text =
            format === "json"
              ? formatPageAsJson(this.activeResult.columns, pageRows)
              : formatPageAsCsv(this.activeResult.columns, pageRows);
          await this.host.writeClipboard(text);
          await this.host.postMessage({
            type: "copied",
            message: `Copied ${pageRows.length.toLocaleString()} row${pageRows.length !== 1 ? "s" : ""} (current page) as ${format.toUpperCase()}`,
          });
          return true;
        }
        case "copyRange": {
          if (!this.activeResult || !msg.range) return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          const pageRows = this.getActivePageRows();
          const colCountTotal = this.activeResult.columns.length;
          if (pageRows.length === 0 || colCountTotal === 0) return true;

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
          await this.host.writeClipboard(text);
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
          await this.host.postMessage({ type: "copied", message });
          return true;
        }
        case "countTableRows": {
          if (!this.host.provider || !msg.table) return true;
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
            const dialect = this.host.getSqlDialect();
            const quotedTable = this.host.quoteTable(table);
            const whereSql = buildWhereClauseSql(activeFilters, { dialect });
            const countSql =
              dialect === "duckdb"
                ? `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable} ${whereSql}`
                : `SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereSql}`;
            const res = await this.host.provider.runQuery(countSql, 1);
            const count = Number(res.rows[0]?.[0] ?? 0);
            if (!Number.isFinite(count) || count < 0) return true;
            if (this.activeResult && activeTableSource) {
              this.activeResult.totalRows = count;
              this.activeResult.totalRowsEstimated = false;
              this.activeResult.hasMore =
                (this.activeResult.page + 1) * this.currentPageSize < count;
            }
            await this.host.postMessage({
              type: "tableCountUpdated",
              table,
              rowCount: count,
              rowCountEstimated: false,
              resultId: msg.resultId ?? this.activeResult?.id,
            });
            return true;
          }

          let count: number;
          if (this.host.provider.countTableRows) {
            count = await this.host.provider.countTableRows(table);
          } else {
            const quotedTable = quoteTableRef(
              table,
              this.host.cachedSchema?.tables
            );
            const res = await this.host.provider.runQuery(
              `SELECT COUNT(*)::BIGINT AS cnt FROM ${quotedTable}`,
              1
            );
            count = Number(res.rows[0]?.[0] ?? 0);
          }
          if (!Number.isFinite(count) || count < 0) return true;
          if (this.host.cachedSchema) {
            const entry = this.host.cachedSchema.tables.find(
              (t) => t.name === table
            );
            if (entry) {
              entry.rowCount = count;
              entry.rowCountEstimated = false;
              await this.host.postMessage({
                type: "schemaLoaded",
                schema: this.host.cachedSchema,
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
          await this.host.postMessage({
            type: "tableCountUpdated",
            table,
            rowCount: count,
            rowCountEstimated: false,
            resultId: msg.resultId ?? this.activeResult?.id,
          });
          return true;
        }
        case "getChartQuery": {
          if (!this.activeResult || !this.host.provider) return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          const resultId = this.activeResult.id;
          const myChartGen = ++this.chartGen;
          const isStale = () =>
            this.host.disposed ||
            this.chartGen !== myChartGen ||
            this.activeResult?.id !== resultId;

          if (
            this.host.runResultStoreChartQuery &&
            this.host.isResultBackedByStore?.(resultId)
          ) {
            this.activeBackgroundOps++;
            try {
              const storeChart = await this.host.runResultStoreChartQuery(
                resultId,
                msg.request,
                isStale
              );
              if (storeChart) {
                if (isStale()) return true;
                const chartMsg: ChartResultMsg = {
                  type: "chartResult",
                  resultId,
                  requestKey: msg.requestKey,
                  result: storeChart,
                };
                await this.host.postMessage(chartMsg);
                return true;
              }
            } catch (chartErr: unknown) {
              if (isStale()) return true;
              const chartErrMsg: ChartResultMsg = {
                type: "chartResult",
                resultId,
                requestKey: msg.requestKey,
                error:
                  chartErr instanceof Error ? chartErr.message : String(chartErr),
              };
              await this.host.postMessage(chartErrMsg);
              return true;
            } finally {
              this.activeBackgroundOps--;
            }
          }

          if (this.host.provider.engineKind === "native") {
            const chartErrMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              error: "Charts require the DuckDB engine.",
            };
            await this.host.postMessage(chartErrMsg);
            return true;
          }
          this.activeBackgroundOps++;
          try {
            const result = await runDuckDbChartQuery({
              runner: (sql, maxRows) =>
                this.host.provider!.runQuery(sql, maxRows),
              source: this.activeResult.source,
              columns: this.activeResult.columns,
              schemaTables: this.host.cachedSchema?.tables,
              request: msg.request,
              isStale,
            });
            if (isStale()) return true;
            const chartMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              result,
            };
            await this.host.postMessage(chartMsg);
          } catch (chartErr: unknown) {
            if (isStale()) return true;
            const chartErrMsg: ChartResultMsg = {
              type: "chartResult",
              resultId,
              requestKey: msg.requestKey,
              error:
                chartErr instanceof Error ? chartErr.message : String(chartErr),
            };
            await this.host.postMessage(chartErrMsg);
          } finally {
            this.activeBackgroundOps--;
          }
          return true;
        }
        case "takeSnapshot": {
          await this.host.diffCtrl?.handleTakeSnapshot(msg);
          return true;
        }
        case "compareSnapshot": {
          await this.host.diffCtrl?.handleCompareSnapshot(msg);
          return true;
        }
        case "getDiffPage": {
          await this.host.diffCtrl?.handleGetDiffPage(msg);
          return true;
        }
        case "updateDiffOptions": {
          await this.host.diffCtrl?.handleUpdateDiffOptions(msg);
          return true;
        }
        case "compareTables": {
          await this.host.diffCtrl?.handleCompareTables(
            msg.leftTable,
            msg.rightTable
          );
          return true;
        }
        case "promptCompareTable": {
          await this.host.diffCtrl?.handlePromptCompareTable(msg.table);
          return true;
        }
        case "summarize": {
          if (!this.host.provider) return true;
          if (this.host.provider.engineKind === "native") {
            const switched = await this.host.ensureDuckDbEngine(
              "Profiling a table (SUMMARIZE)"
            );
            if (!switched) {
              await this.host.postMessage({ type: "queryCancelled" });
              return true;
            }
          }
          this.preemptBackgroundOps();
          opGen = ++this.navGen;
          const isStale = () => this.host.disposed || this.navGen !== opGen;
          const sql = `SUMMARIZE ${quoteTableRef(
            msg.table,
            this.host.cachedSchema?.tables
          )}`;
          this.activeForegroundOps++;
          let result: IQueryResult;
          try {
            result = await this.host.provider.runQuery(
              sql,
              this.host.getMaxQueryRows()
            );
          } finally {
            this.activeForegroundOps--;
          }
          if (isStale()) return true;
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: sql,
              contextTable: msg.table,
            },
            navGen: opGen,
          });
          return true;
        }
        case "describeTable": {
          if (!this.host.provider) return true;
          this.preemptBackgroundOps();
          opGen = ++this.navGen;
          const isStale = () => this.host.disposed || this.navGen !== opGen;
          const isNative =
            this.host.provider.engineKind === "native" &&
            this.host.provider.describeTable;
          const sql = isNative
            ? undefined
            : `DESCRIBE ${quoteTableRef(
                msg.table,
                this.host.cachedSchema?.tables
              )}`;
          this.activeForegroundOps++;
          let result: IQueryResult;
          try {
            result = isNative
              ? await this.host.provider.describeTable!(msg.table)
              : await this.host.provider.runQuery(
                  sql!,
                  this.host.getMaxQueryRows()
                );
          } finally {
            this.activeForegroundOps--;
          }
          if (isStale()) return true;
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: sql,
              contextTable: msg.table,
            },
            navGen: opGen,
          });
          return true;
        }
        case "getHistory": {
          await this.host.postMessage({
            type: "historyLoaded",
            history: this.host.getHistory(),
          });
          return true;
        }
        case "getDiagramSchema": {
          if (!this.host.provider) return true;
          const myDiagramGen = ++this.diagramGen;
          const isStale = () =>
            this.host.disposed || this.diagramGen !== myDiagramGen;
          this.activeBackgroundOps++;
          try {
            let schema = this.host.cachedSchema;
            if (!schema) {
              schema = await this.host.provider.getSchema({ lazyCounts: true });
              if (isStale()) return true;
              this.host.setCachedSchema(schema);
            }
            const diagram = this.host.provider.getDiagramMetadata
              ? await this.host.provider.getDiagramMetadata(schema)
              : buildFallbackDiagramData(schema);
            if (isStale()) return true;
            await this.host.postMessage({
              type: "diagramSchema",
              diagram,
            });
          } catch (diagErr: unknown) {
            if (isStale()) return true;
            await this.host.postMessage({
              type: "diagramSchema",
              error:
                diagErr instanceof Error ? diagErr.message : String(diagErr),
            });
          } finally {
            this.activeBackgroundOps--;
          }
          return true;
        }
        case "getColumnSummary": {
          if (!this.activeResult) return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
          }
          const resultId = this.activeResult.id;
          const colIdx =
            typeof msg.colIdx === "number" &&
            Number.isInteger(msg.colIdx) &&
            msg.colIdx >= 0 &&
            msg.colIdx < this.activeResult.columns.length &&
            this.activeResult.columns[msg.colIdx].name === msg.column
              ? msg.colIdx
              : this.activeResult.columns.findIndex(
                  (c) => c.name === msg.column
                );
          const col = colIdx >= 0 ? this.activeResult.columns[colIdx] : undefined;
          if (!col) {
            await this.host.postMessage({
              type: "columnSummary",
              resultId,
              column: msg.column,
              error: `Column "${msg.column}" is not in the active result.`,
            });
            return true;
          }
          const mySummaryGen = ++this.summaryGen;
          const isStale = () =>
            this.host.disposed ||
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
                colIdx,
              }
            );
            if (!isStale() && summary) {
              await this.host.postMessage({
                type: "columnSummary",
                resultId,
                column: col.name,
                colIdx,
                summary,
              });
            }
            return true;
          }

          if (!this.host.provider) return true;
          this.activeBackgroundOps++;
          try {
            const summary = await computeTableColumnSummary({
              provider: this.host.provider,
              table: this.activeResult.source.table,
              column: col.name,
              columnType: col.type,
              schemaTables: this.host.cachedSchema?.tables,
              filters: this.activeResult.source.filters,
              isStale,
            });
            if (isStale()) return true;
            await this.host.postMessage({
              type: "columnSummary",
              resultId,
              column: col.name,
              colIdx,
              summary,
            });
          } catch (sumErr: unknown) {
            if (isStale()) return true;
            await this.host.postMessage({
              type: "columnSummary",
              resultId,
              column: col.name,
              colIdx,
              error:
                sumErr instanceof Error ? sumErr.message : String(sumErr),
            });
          } finally {
            this.activeBackgroundOps--;
          }
          return true;
        }
        case "getColumnSparklines": {
          if (!this.activeResult) return true;
          if (
            msg.resultId !== undefined &&
            this.activeResult.id !== msg.resultId
          ) {
            return true;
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
            this.host.disposed ||
            this.sparklineGen !== mySparklineGen ||
            this.activeResult?.id !== resultId;

          const tableName =
            this.activeResult.source.kind === "table"
              ? this.activeResult.source.table
              : undefined;
          this.activeBackgroundOps++;
          try {
            await resolveColumnSparklines({
              sourceKind: this.activeResult.source.kind,
              table: tableName,
              filters: this.activeResult.source.filters,
              columns: this.activeResult.columns,
              rows: this.activeResult.rows,
              totalRows: this.activeResult.totalRows,
              totalRowsEstimated: this.activeResult.totalRowsEstimated,
              hasMore: this.activeResult.hasMore,
              requestedColumns: Array.isArray(msg.columns)
                ? msg.columns
                : undefined,
              requestedColumnIndices: Array.isArray(msg.columnIndices)
                ? msg.columnIndices
                : undefined,
              allowRemoteScan: reqAllowRemote,
              mode: reqMode,
              isRemote: this.host.isRemoteSource(tableName),
              provider: this.host.provider,
              schemaTables: this.host.cachedSchema?.tables,
              isStale,
              postBatch: async (sparklines) => {
                await this.host.postMessage({
                  type: "columnSparklines",
                  resultId,
                  sparklines,
                  ...(msg.requestGen !== undefined
                    ? { requestGen: msg.requestGen }
                    : {}),
                });
              },
            });
          } catch (sparkErr: unknown) {
            if (!isStale()) {
              throw sparkErr;
            }
          } finally {
            this.activeBackgroundOps--;
          }
          return true;
        }
        default:
          return false;
      }
    } catch (err: unknown) {
      if (
        this.host.disposed ||
        (opGen !== undefined && this.navGen !== opGen)
      ) {
        return true;
      }
      await this.postError(err);
      return true;
    }
  }
}
