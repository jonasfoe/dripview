import * as fs from "fs";
import * as vscode from "vscode";
import * as path from "path";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import { validateReadOnlySql } from "./aiSqlGuard";
import type {
  AiAttachSourceInput,
  AiAttachSourceResult,
  AiRunQueryResult,
  AiSessionContext,
  AiTableContext,
} from "./aiTypes";
import {
  createProviderForUri,
  getRemoteConnectionSchema,
  listRemoteConnections,
  resolveRemoteConnectionParams,
} from "./connectionResolver";
import { sessionRegistry } from "./sessionRegistry";
import type {
  DataConnectionSummary,
  IDataProvider,
  IQueryResult,
} from "./dataProvider";
import {
  DuckDBProvider,
  quoteIdent,
  quoteTableRef,
  stripDataExtension,
} from "./duckdbProvider";
import {
  buildWrappedSortedSql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
  type DerivedResultSql,
} from "./resultState";
import { getViewerHtml } from "./viewerHtml";
import {
  ATTACHABLE_DATA_EXTENSIONS,
  CHART_MAX_ROWS,
  DATABASE_FILE_EXTENSIONS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  computeTableDiff,
  extractHighlightSearch,
  formatRangeAsTsv,
  normalizePageSize,
  normalizeSqlForCopy,
  resolveSchemaTargetMode,
  sortRowsByColumn,
  truncateDiffCell,
  truncatePageRows,
  type ChartDataMsg,
  type ColumnInfo,
  type DeepLinkTarget,
  type DiffResultMsg,
  type DiffRow,
  type DiffSummary,
  type ExtensionMessage,
  type HighlightSearch,
  type QueryResultMsg,
  type SchemaInfo,
  type SnapshotSavedMsg,
  type SortDir,
} from "./shared/types";

export { getViewerHtml };
export {
  buildWrappedSortedSql,
  deriveActiveResultSql,
  isWrappableSelectSql,
  type ActiveResultSource,
};

const HISTORY_KEY = "dripview.queryHistory";
const MAX_HISTORY = 50;

export class DripViewSession implements vscode.Disposable {
  private provider: IDataProvider | null = null;
  private readonly disposables: vscode.Disposable[] = [];
  private cachedSchema: SchemaInfo | null = null;
  private webviewReady = false;
  private pendingTarget: DeepLinkTarget | undefined;
  private initError: string | null = null;
  private hasSentInitialTable = false;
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
  private activeDiff: {
    columns: ColumnInfo[];
    allRows: DiffRow[];
    changedOnlyRows: DiffRow[];
    summary: DiffSummary;
    snapshotLabel: string;
    currentLabel: string;
    snapshotTruncated: boolean;
    currentTruncated: boolean;
    onlyChanges: boolean;
    page: number;
  } | null = null;

  private getMaxQueryRows(): number {
    const raw = vscode.workspace
      .getConfiguration("dripview")
      .get<number>("maxQueryRows", MAX_QUERY_ROWS);
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return MAX_QUERY_ROWS;
    }
    return Math.max(100, Math.min(1_000_000, Math.floor(raw)));
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly webview: vscode.Webview,
    private readonly sourceUri: vscode.Uri,
    private readonly onLabelResolved?: (label: string) => void
  ) {
    const displayPath =
      sourceUri.scheme === "file" ? sourceUri.fsPath : sourceUri.toString();
    this.webview.html = getViewerHtml(
      this.webview,
      this.context.extensionUri,
      displayPath
    );
    this.webview.onDidReceiveMessage(
      (msg: ExtensionMessage) => this.handleMessage(msg),
      null,
      this.disposables
    );
  }

  async initialize(initialTarget?: DeepLinkTarget): Promise<void> {
    this.pendingTarget = initialTarget;
    this.initError = null;
    this.activeResult = null;
    this.attachedSourceAliases.clear();
    this.snapshot = null;
    this.activeDiff = null;
    try {
      this.provider?.dispose();
      this.provider = await createProviderForUri(this.sourceUri);
      await this.provider.connect();
      this.onLabelResolved?.(this.provider.sourceLabel);
      this.cachedSchema = await this.provider.getSchema({ lazyCounts: true });
    } catch (err: unknown) {
      this.initError = err instanceof Error ? err.message : String(err);
    }
    if (this.webviewReady) {
      await this.sendInitialState();
    }
  }

  private isRemoteSession(): boolean {
    return (
      this.sourceUri.scheme === "dripdb" ||
      Boolean(this.provider?.dialect)
    );
  }

  private async sendInitialState(): Promise<void> {
    if (this.initError) {
      await this.webview.postMessage({ type: "error", message: this.initError });
      return;
    }
    if (!this.cachedSchema) return;

    await this.webview.postMessage({
      type: "schemaLoaded",
      schema: this.cachedSchema,
    });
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
    if (!this.cachedSchema) return;
    const entry = this.cachedSchema.tables.find((t) => t.name === table);
    if (!entry) return;
    const needsCount =
      (entry.rowCount < 0 && result.totalRows >= 0) ||
      (Boolean(entry.rowCountEstimated) &&
        !result.totalRowsEstimated &&
        result.totalRows >= 0);
    const needsCols = entry.columns.length === 0 && result.columns.length > 0;
    if (!needsCount && !needsCols) {
      return;
    }
    if (result.totalRows >= 0) {
      entry.rowCount = result.totalRows;
      entry.rowCountEstimated = Boolean(result.totalRowsEstimated) || undefined;
    }
    if (needsCols) {
      entry.columns = result.columns.map((c) => ({ name: c.name, type: c.type }));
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

  private deriveActiveSql(): DerivedResultSql | null {
    if (!this.activeResult) return null;
    return deriveActiveResultSql(
      this.activeResult.source,
      this.cachedSchema?.tables,
      this.provider?.engineKind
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
      initialSort?: { colIdx: number; dir: SortDir };
    }
  ): Promise<void> {
    const hostPaginated = opts.source.kind === "query";
    const maxRows = this.getMaxQueryRows();
    const cappedByHost =
      hostPaginated && result.rows.length > maxRows;
    const storedRows = cappedByHost
      ? result.rows.slice(0, maxRows)
      : result.rows;
    const displayRows = opts.initialSort
      ? sortRowsByColumn(
          storedRows,
          opts.initialSort.colIdx,
          result.columns[opts.initialSort.colIdx].type,
          opts.initialSort.dir
        )
      : storedRows;
    const truncated = Boolean(result.truncated || cappedByHost);
    const totalRows = hostPaginated ? storedRows.length : result.totalRows;
    const page = opts.page ?? 0;
    const pageSize = this.currentPageSize;
    const id = this.nextResultId++;
    const derived = deriveActiveResultSql(
      opts.source,
      this.cachedSchema?.tables,
      this.provider?.engineKind
    );

    this.activeDiff = null;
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
      this.provider?.engineKind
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
      fetchSize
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

  private async postDiffPage(requestedPage: number): Promise<void> {
    if (!this.activeDiff) return;
    const diff = this.activeDiff;
    const sourceRows = diff.onlyChanges ? diff.changedOnlyRows : diff.allRows;
    const pageSize = this.currentPageSize;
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
    };
    await this.webview.postMessage(msg);
  }

  async applyTarget(target: DeepLinkTarget): Promise<void> {
    if (!this.provider || !this.webviewReady) {
      this.pendingTarget = target;
      return;
    }
    try {
      const isDuckDb = this.provider.engineKind === "duckdb";
      const pageSize = this.currentPageSize;
      const maxRows = this.getMaxQueryRows();
      const highlightFieldPath = target.fieldPath || undefined;
      const highlightSearch = extractHighlightSearch(target);
      if (target.filterSql) {
        this.addToHistory(target.filterSql);
        const result = await this.provider.runQuery(target.filterSql, maxRows);
        const ctxTable = target.table
          ? this.resolveTargetTable(target.table)
          : undefined;
        await this.postQueryResult(result, {
          source: {
            kind: "query",
            baseSql: target.filterSql,
            contextTable: ctxTable,
          },
          executedSql: target.filterSql,
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
        });
        return;
      }

      if (!this.cachedSchema) {
        this.cachedSchema = await this.provider.getSchema();
      }
      const table = this.resolveTargetTable(target.table);

      if (this.provider.engineKind === "native" && table && target.where) {
        const result = await this.provider.getTableData(
          table,
          0,
          undefined,
          undefined,
          target.where,
          pageSize
        );
        await this.postQueryResult(result, {
          source: { kind: "query", contextTable: table },
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
        });
        return;
      }

      const rowIdx =
        target.row !== undefined && target.row >= 0 ? target.row : undefined;
      if (table && rowIdx !== undefined) {
        const page = Math.floor(rowIdx / pageSize);
        const highlightRow = rowIdx % pageSize;
        const offsetClause = page > 0 ? ` OFFSET ${page * pageSize}` : "";
        const result = await this.provider.getTableData(
          table,
          page,
          undefined,
          undefined,
          undefined,
          pageSize
        );
        const source: ActiveResultSource = { kind: "table", table };
        const derived = deriveActiveResultSql(
          source,
          this.cachedSchema?.tables,
          this.provider.engineKind
        );
        await this.postQueryResult(result, {
          source,
          page,
          highlightRow,
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
          executedSql: `${derived.activeSql} LIMIT ${pageSize}${offsetClause}`,
        });
        await this.maybeUpdateLazySchema(table, result);
        return;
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
            pageSize
          );
          const source: ActiveResultSource = { kind: "table", table };
          const derived = deriveActiveResultSql(
            source,
            this.cachedSchema?.tables,
            this.provider.engineKind
          );
          await this.postQueryResult(result, {
            source,
            page: 0,
            highlightColumn: schemaMode.highlightColumn,
            highlightFieldPath: schemaMode.highlightColumn
              ? highlightFieldPath
              : undefined,
            highlightSearch: schemaMode.highlightColumn
              ? highlightSearch
              : undefined,
            executedSql: `${derived.activeSql} LIMIT ${pageSize}`,
          });
          await this.maybeUpdateLazySchema(table, result);
          return;
        }
      }

      if (target.sql) {
        const isDuckDbOnlySql =
          target.sql.includes("EXCLUDE (") || target.sql.includes("QUALIFY ");
        if (isDuckDb || !isDuckDbOnlySql) {
          this.addToHistory(target.sql);
          const result = await this.provider.runQuery(target.sql, maxRows);
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: target.sql,
              contextTable: table,
            },
            executedSql: target.sql,
            highlightColumn: target.column,
            highlightFieldPath,
            highlightSearch,
          });
          return;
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
          await this.postQueryResult(result, {
            source: {
              kind: "query",
              baseSql: rowsSql,
              contextTable: table,
            },
            executedSql: rowsSql,
            highlightColumn: target.column,
            highlightFieldPath,
            highlightSearch,
          });
          return;
        }
      }

      if (!table) return;

      const result = await this.provider.getTableData(
        table,
        0,
        undefined,
        undefined,
        undefined,
        pageSize
      );
      const source: ActiveResultSource = { kind: "table", table };
      const derived = deriveActiveResultSql(
        source,
        this.cachedSchema?.tables,
        this.provider.engineKind
      );
      await this.postQueryResult(result, {
        source,
        page: 0,
        highlightColumn: target.column,
        highlightFieldPath,
        highlightSearch,
        executedSql: `${derived.activeSql} LIMIT ${pageSize}`,
      });
      await this.maybeUpdateLazySchema(table, result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (/interrupt/i.test(message)) {
        await this.webview.postMessage({ type: "queryCancelled" });
      } else {
        await this.webview.postMessage({ type: "error", message });
      }
    }
  }

  private async handleMessage(msg: ExtensionMessage): Promise<void> {
    try {
      switch (msg.type) {
        case "ready": {
          this.webviewReady = true;
          let hasAiChat = false;
          if (typeof vscode.chat?.createChatParticipant === "function") {
            try {
              const commands = await vscode.commands.getCommands(true);
              hasAiChat = commands.includes("workbench.action.chat.open");
            } catch {
              hasAiChat = false;
            }
          }
          await this.webview.postMessage({
            type: "capabilities",
            hasDripGrep: Boolean(
              vscode.extensions.getExtension("dripgrep.dripgrep")
            ),
            hasAiChat,
          });
          await this.sendInitialState();
          break;
        }
        case "getSchema":
        case "refresh": {
          if (!this.provider) break;
          const prev =
            msg.type === "refresh" && this.activeResult
              ? {
                  source: { ...this.activeResult.source },
                  page: this.activeResult.page,
                }
              : null;
          if (msg.type === "refresh") {
            this.activeResult = null;
            this.activeDiff = null;
            this.attachedSourceAliases.clear();
            await this.provider.reconnect();
          }
          const schema = await this.provider.getSchema({ lazyCounts: true });
          this.cachedSchema = schema;
          await this.webview.postMessage({
            type: "schemaLoaded",
            schema,
          });
          if (msg.type === "refresh") {
            const prevSource = prev?.source;
            if (
              prevSource?.kind === "table" &&
              schema.tables.some((t) => t.name === prevSource.table)
            ) {
              let page = prev!.page;
              let result = await this.provider.getTableData(
                prevSource.table,
                page,
                prevSource.sortColumn,
                prevSource.sortDir,
                undefined,
                this.currentPageSize
              );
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
                  this.currentPageSize
                );
              }
              await this.postQueryResult(result, {
                source: prevSource,
                page,
              });
              await this.maybeUpdateLazySchema(prevSource.table, result);
            } else if (prevSource?.kind === "query" && prevSource.baseSql) {
              const baseSql = prevSource.baseSql;
              const result = await this.provider.runQuery(
                baseSql,
                this.getMaxQueryRows()
              );
              const ctxTable =
                prevSource.contextTable &&
                schema.tables.some((t) => t.name === prevSource.contextTable)
                  ? prevSource.contextTable
                  : undefined;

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
                    },
                    initialSort: { colIdx, dir },
                  });
                } else {
                  await this.postQueryResult(result, {
                    source: {
                      kind: "query",
                      baseSql,
                      contextTable: ctxTable,
                    },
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
                  },
                });
              } else {
                await this.postQueryResult(result, {
                  source: {
                    kind: "query",
                    baseSql,
                    contextTable: ctxTable,
                  },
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
          if (typeof msg.pageSize === "number") {
            this.currentPageSize = normalizePageSize(msg.pageSize);
          }
          const sortColumn = msg.sortColumn || undefined;
          const sortDir = msg.sortDir as SortDir | undefined;
          const result = await this.provider.getTableData(
            msg.table!,
            msg.page ?? 0,
            sortColumn,
            sortDir,
            undefined,
            this.currentPageSize
          );
          await this.postQueryResult(result, {
            source: {
              kind: "table",
              table: msg.table!,
              sortColumn,
              sortDir,
            },
            page: msg.page ?? 0,
          });
          if (msg.table) {
            await this.maybeUpdateLazySchema(msg.table, result);
          }
          break;
        }
        case "runQuery": {
          if (!this.provider) break;
          this.addToHistory(msg.sql!);
          const result = await this.provider.runQuery(
            msg.sql!,
            this.getMaxQueryRows()
          );
          await this.postQueryResult(result, {
            source: { kind: "query", baseSql: msg.sql! },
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
            const wrappedSql = buildWrappedSortedSql(
              querySource.baseSql,
              msg.sortColumn,
              dir
            );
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

          if (!msg.sortColumn) {
            this.activeResult.rows = this.activeResult.originalRows;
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
              this.activeResult.originalRows,
              colIdx,
              this.activeResult.columns[colIdx].type,
              dir
            );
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
          const pageSize = this.currentPageSize;
          const pageRows =
            this.activeResult.source.kind === "query"
              ? this.activeResult.rows.slice(
                  this.activeResult.page * pageSize,
                  (this.activeResult.page + 1) * pageSize
                )
              : this.activeResult.rows;
          const colIdx = msg.col;
          const lines = msg.unique
            ? Array.from(
                new Set(
                  pageRows
                    .map((row) => row[colIdx])
                    .filter((v) => v !== null && v !== undefined)
                    .map((v) => String(v))
                )
              )
            : pageRows.map((row) => {
                const v = row[colIdx];
                return v === null || v === undefined ? "" : String(v);
              });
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
          const pageSize = this.currentPageSize;
          const pageRows =
            this.activeResult.source.kind === "query"
              ? this.activeResult.rows.slice(
                  this.activeResult.page * pageSize,
                  (this.activeResult.page + 1) * pageSize
                )
              : this.activeResult.rows;
          let text: string;
          if (format === "json") {
            const data = pageRows.map((row) => {
              const obj: Record<string, unknown> = {};
              this.activeResult!.columns.forEach((col, i) => {
                obj[col.name] = row[i];
              });
              return obj;
            });
            text = JSON.stringify(data, null, 2);
          } else {
            const header = this.activeResult.columns
              .map((c) => csvEscCell(c.name))
              .join(",");
            const lines = pageRows.map((row) =>
              row
                .map((cell) =>
                  csvEscCell(
                    cell === null || cell === undefined ? "" : String(cell)
                  )
                )
                .join(",")
            );
            text = [header, ...lines].join("\n");
          }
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
          const pageSize = this.currentPageSize;
          const pageRows =
            this.activeResult.source.kind === "query"
              ? this.activeResult.rows.slice(
                  this.activeResult.page * pageSize,
                  (this.activeResult.page + 1) * pageSize
                )
              : this.activeResult.rows;
          const colCountTotal = this.activeResult.columns.length;
          if (pageRows.length === 0 || colCountTotal === 0) break;

          const minRow = Math.max(
            0,
            Math.min(msg.range.minRow, msg.range.maxRow, pageRows.length - 1)
          );
          const maxRow = Math.max(
            0,
            Math.min(
              Math.max(msg.range.minRow, msg.range.maxRow),
              pageRows.length - 1
            )
          );
          const minCol = Math.max(
            0,
            Math.min(msg.range.minCol, msg.range.maxCol, colCountTotal - 1)
          );
          const maxCol = Math.max(
            0,
            Math.min(
              Math.max(msg.range.minCol, msg.range.maxCol),
              colCountTotal - 1
            )
          );
          const clamped = { minRow, maxRow, minCol, maxCol };
          const includeHeaders = Boolean(msg.includeHeaders);
          const tsv = formatRangeAsTsv(
            pageRows,
            this.activeResult.columns,
            clamped,
            { includeHeaders }
          );
          await vscode.env.clipboard.writeText(tsv);
          const rowCount = maxRow - minRow + 1;
          const colCount = maxCol - minCol + 1;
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
          const diff = computeTableDiff(
            this.snapshot.columns,
            this.snapshot.rows,
            current.columns,
            current.rows
          );
          this.activeDiff = {
            columns: diff.columns,
            allRows: diff.rows,
            changedOnlyRows: diff.rows.filter((r) => r.status !== "unchanged"),
            summary: diff.summary,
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
        case "summarize": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            throw new Error("SUMMARIZE requires DuckDB engine mode.");
          }
          const sql = `SUMMARIZE ${quoteTableRef(msg.table!, this.cachedSchema?.tables)}`;
          const result = await this.provider.runQuery(sql, this.getMaxQueryRows());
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
          const isNative =
            this.provider.engineKind === "native" && this.provider.describeTable;
          const sql = isNative
            ? undefined
            : `DESCRIBE ${quoteTableRef(msg.table!, this.cachedSchema?.tables)}`;
          const result = isNative
            ? await this.provider.describeTable!(msg.table!)
            : await this.provider.runQuery(sql!, this.getMaxQueryRows());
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
          if (this.provider.engineKind === "native") {
            throw new Error("Exporting query results requires DuckDB engine mode.");
          }
          if (
            msg.resultId !== undefined &&
            (!this.activeResult || this.activeResult.id !== msg.resultId)
          ) {
            break;
          }
          const derived = this.deriveActiveSql();
          const rawSql = derived ? (derived.exportSql ?? "") : (msg.sql ?? "");
          const cleanSql = normalizeSqlForCopy(rawSql);
          if (!cleanSql) {
            throw new Error("No exportable query is currently active.");
          }
          const format = msg.format as "csv" | "parquet" | "json";
          const filterMap: Record<string, Record<string, string[]>> = {
            csv: { "CSV Files": ["csv"] },
            parquet: { "Parquet Files": ["parquet"] },
            json: { "JSON Files": ["json"] },
          };
          const baseName =
            this.sourceUri.scheme === "file"
              ? stripDataExtension(this.sourceUri.fsPath)
              : stripDataExtension(this.provider.sourceLabel);
          const saveUri = await vscode.window.showSaveDialog({
            filters: filterMap[format],
            defaultUri: vscode.Uri.file(`${baseName}_export.${format}`),
          });
          if (!saveUri) {
            await this.webview.postMessage({ type: "exportCancelled" });
            break;
          }
          const escaped = saveUri.fsPath.replace(/'/g, "''");
          await this.provider.runQuery(
            `COPY (\n${cleanSql}\n) TO '${escaped}' (FORMAT '${format}')`
          );
          await this.webview.postMessage({
            type: "exportComplete",
            path: saveUri.fsPath,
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
          await this.promptAttachSource();
          break;
        }
        case "openAiChat": {
          sessionRegistry.markFocusedBySession(this);
          if (!(await ensureAiNoticeAcknowledged(this.context))) {
            break;
          }
          await vscode.commands.executeCommand("workbench.action.chat.open", {
            query: "@dripview ",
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
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (/interrupt/i.test(message)) {
        await this.webview.postMessage({ type: "queryCancelled" });
      } else {
        await this.webview.postMessage({ type: "error", message });
      }
    }
  }

  private defaultDialogUri(): vscode.Uri | undefined {
    if (this.sourceUri.scheme === "file") {
      return vscode.Uri.file(path.dirname(this.sourceUri.fsPath));
    }
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private async refreshAttachedSchema(): Promise<void> {
    if (!this.provider) return;
    const updatedSchema = await this.provider.getSchema({ lazyCounts: true });
    this.cachedSchema = updatedSchema;
    await this.webview.postMessage({
      type: "schemaLoaded",
      schema: updatedSchema,
    });
  }

  private async seedRemoteEstimatesForAlias(
    uri: string,
    alias: string
  ): Promise<void> {
    if (!(this.provider instanceof DuckDBProvider)) return;
    try {
      const remoteSchema = await getRemoteConnectionSchema(uri);
      if (!remoteSchema) return;
      const map = new Map<string, number>();
      for (const t of remoteSchema.tables) {
        if (t.rowCount >= 0) {
          map.set(`${alias}.${t.name}`, t.rowCount);
        }
      }
      if (map.size > 0) {
        this.provider.setRemoteRowEstimates(map);
      }
    } catch {
      // Best-effort estimate seeding
    }
  }

  private async attachDataFileDialog(): Promise<void> {
    if (!this.provider) return;
    const files = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: this.defaultDialogUri(),
      openLabel: "Attach Data File",
      filters: {
        "Data Files": [...ATTACHABLE_DATA_EXTENSIONS],
      },
    });
    if (!files || files.length === 0) return;
    const attachPath = files[0].fsPath;
    const alias = stripDataExtension(path.basename(attachPath));
    const actualAlias = await this.provider.attachFile(attachPath, alias);
    this.attachedSourceAliases.set(`file:${path.resolve(attachPath)}`, actualAlias);
    await this.refreshAttachedSchema();
  }

  private async attachLocalDatabaseDialog(): Promise<void> {
    if (!this.provider) return;
    const files = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: this.defaultDialogUri(),
      openLabel: "Attach Database",
      filters: {
        "Database Files": [...DATABASE_FILE_EXTENSIONS],
      },
    });
    if (!files || files.length === 0) return;
    const dbPath = files[0].fsPath;
    const alias = stripDataExtension(path.basename(dbPath));
    const actualAlias = await this.provider.attachDatabase(dbPath, alias);
    this.attachedSourceAliases.set(`file:${path.resolve(dbPath)}`, actualAlias);
    await this.refreshAttachedSchema();
  }

  private async attachRemoteConnection(
    conn: DataConnectionSummary
  ): Promise<void> {
    if (!this.provider) return;
    const params = await resolveRemoteConnectionParams(conn.uri);
    if (!params) {
      throw new Error(`Database connection '${conn.name}' not found.`);
    }
    const alias = params.database || params.name;
    const actualAlias = await this.provider.attachRemoteDatabase(params, alias);
    this.attachedSourceAliases.set(`remote:${conn.uri}`, actualAlias);
    await this.seedRemoteEstimatesForAlias(conn.uri, actualAlias);
    await this.refreshAttachedSchema();
  }

  async promptAttachDatabase(): Promise<void> {
    await this.showAttachPicker({ includeDataFiles: false });
  }

  async promptAttachSource(): Promise<void> {
    await this.showAttachPicker({ includeDataFiles: true });
  }

  private async showAttachPicker(opts: {
    includeDataFiles: boolean;
  }): Promise<void> {
    if (!this.provider) return;
    if (this.provider.engineKind === "native") {
      const msg =
        "Attaching files or databases requires DuckDB engine mode (unavailable in native database fallback).";
      await this.webview.postMessage({ type: "error", message: msg });
      void vscode.window.showErrorMessage(msg);
      return;
    }

    try {
      const { hasProvider, addCommand, connections } =
        await listRemoteConnections();

      type AttachItem = vscode.QuickPickItem & {
        action?: "dataFile" | "localDb" | "remote" | "addRemote" | "installDripDb";
        conn?: DataConnectionSummary;
      };

      const items: AttachItem[] = [];
      if (opts.includeDataFiles) {
        items.push({
          label: "$(file-add) Attach Data File…",
          description: "CSV, TSV, Parquet, Arrow, Excel (.xlsx), JSON, .gz",
          action: "dataFile",
        });
      }
      items.push({
        label: "$(database) Attach Local Database File…",
        description: ".duckdb, .ddb, .sqlite, .sqlite3, .db",
        action: "localDb",
      });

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
          description: "Configure a new MySQL or PostgreSQL connection in DripDB and attach it",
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
          await this.attachDataFileDialog();
          break;
        case "localDb":
          await this.attachLocalDatabaseDialog();
          break;
        case "remote":
          if (picked.conn) {
            await this.attachRemoteConnection(picked.conn);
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
            await this.attachRemoteConnection(targetConn);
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
      await this.webview.postMessage({ type: "error", message });
      void vscode.window.showErrorMessage(`Attach failed: ${message}`);
    }
  }

  private buildAiTables(schema?: SchemaInfo | null): AiTableContext[] {
    const tables = schema?.tables ?? [];
    return tables.map((t) => ({
      name: t.name,
      tableRef: quoteTableRef(t.name, tables),
      catalog: t.catalog,
      schema: t.schema,
      tableName: t.tableName,
      rowCount: t.rowCount,
      columns: t.columns,
    }));
  }

  private resolveAttachPath(rawPath: string): string {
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
    if (this.sourceUri.scheme === "file") {
      candidates.push(path.dirname(this.sourceUri.fsPath));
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
    const tables = this.buildAiTables(this.cachedSchema);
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
    if (!this.provider) {
      throw new Error("DripView session is not initialized yet.");
    }
    if (this.provider.engineKind !== "duckdb") {
      throw new Error(
        "Attaching files or databases requires DuckDB engine mode (unavailable in native database fallback)."
      );
    }
    if (!this.cachedSchema) {
      this.cachedSchema = await this.provider.getSchema();
    }
    const beforeNames = new Set(this.cachedSchema.tables.map((t) => t.name));

    let attachedAlias: string;
    if (input.kind === "dataFile" || input.kind === "localDb") {
      if (!input.path?.trim()) {
        throw new Error(`'path' is required when attaching a ${input.kind}.`);
      }
      const resolvedPath = this.resolveAttachPath(input.path);
      const sourceKey = `file:${resolvedPath}`;
      const existingAlias = this.attachedSourceAliases.get(sourceKey);
      if (existingAlias) {
        return {
          attachedAlias: existingAlias,
          alreadyAttached: true,
          newTables: [],
          allTables: this.buildAiTables(this.cachedSchema),
        };
      }
      const desiredAlias =
        input.alias?.trim() || stripDataExtension(path.basename(resolvedPath));
      attachedAlias =
        input.kind === "dataFile"
          ? await this.provider.attachFile(resolvedPath, desiredAlias)
          : await this.provider.attachDatabase(resolvedPath, desiredAlias);
      this.attachedSourceAliases.set(sourceKey, attachedAlias);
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
      const existingAlias = this.attachedSourceAliases.get(sourceKey);
      if (existingAlias) {
        return {
          attachedAlias: existingAlias,
          alreadyAttached: true,
          newTables: [],
          allTables: this.buildAiTables(this.cachedSchema),
        };
      }
      const params = await resolveRemoteConnectionParams(conn.uri);
      if (!params) {
        throw new Error(`DripDB connection '${conn.name}' could not be resolved.`);
      }
      const desiredAlias =
        input.alias?.trim() || params.database || params.name;
      attachedAlias = await this.provider.attachRemoteDatabase(
        params,
        desiredAlias
      );
      this.attachedSourceAliases.set(sourceKey, attachedAlias);
      await this.seedRemoteEstimatesForAlias(conn.uri, attachedAlias);
    } else {
      throw new Error(`Unsupported attachment kind: ${String(input.kind)}`);
    }

    await this.refreshAttachedSchema();
    const allTables = this.buildAiTables(this.cachedSchema);
    const newTables = allTables.filter((t) => !beforeNames.has(t.name));
    return {
      attachedAlias,
      alreadyAttached: false,
      newTables,
      allTables,
    };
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
    this.activeResult = null;
    this.snapshot = null;
    this.activeDiff = null;
    this.attachedSourceAliases.clear();
    this.provider?.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}

function truncateAiPreviewRows(rows: unknown[][], maxChars = 200): unknown[][] {
  return rows.map((row) =>
    row.map((cell) =>
      typeof cell === "string" && cell.length > maxChars
        ? cell.slice(0, maxChars) + "…"
        : cell
    )
  );
}

function csvEscCell(str: string): string {
  if (
    str.includes(",") ||
    str.includes('"') ||
    str.includes("\n") ||
    str.includes("\r")
  ) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}
