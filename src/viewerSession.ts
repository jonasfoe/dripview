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
  private lastExecutedSql: string | undefined;
  private readonly attachedSourceAliases = new Map<string, string>();
  private activeResult: {
    id: number;
    columns: ColumnInfo[];
    rows: unknown[][];
    originalRows: unknown[][];
    hostPaginated: boolean;
    totalRows: number;
    totalRowsEstimated?: boolean;
    hasMore?: boolean;
    truncated: boolean;
    timeMs: number;
    page: number;
    table?: string;
    contextTable?: string;
    sortColumn?: string;
    sortDir?: SortDir;
    querySql?: string;
    exportSql?: string;
    baseExportSql?: string;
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
    this.lastExecutedSql = undefined;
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

  private async postQueryResult(
    result: IQueryResult,
    opts: {
      hostPaginated: boolean;
      page?: number;
      table?: string;
      contextTable?: string;
      sortColumn?: string;
      sortDir?: SortDir;
      highlightRow?: number;
      highlightColumn?: string;
      highlightFieldPath?: string;
      highlightSearch?: HighlightSearch;
      executedSql?: string;
      querySql?: string;
      exportSql?: string;
    }
  ): Promise<void> {
    const maxRows = this.getMaxQueryRows();
    const cappedByHost =
      opts.hostPaginated && result.rows.length > maxRows;
    const storedRows = cappedByHost
      ? result.rows.slice(0, maxRows)
      : result.rows;
    const truncated = Boolean(result.truncated || cappedByHost);
    const totalRows = opts.hostPaginated ? storedRows.length : result.totalRows;
    const page = opts.page ?? 0;
    const pageSize = this.currentPageSize;
    const id = this.nextResultId++;
    const canExport =
      this.provider?.engineKind === "duckdb" && Boolean(opts.exportSql);
    if (opts.exportSql ?? opts.executedSql) {
      this.lastExecutedSql = opts.exportSql ?? opts.executedSql;
    }

    this.activeDiff = null;
    this.activeResult = {
      id,
      columns: result.columns,
      rows: storedRows,
      originalRows: storedRows,
      hostPaginated: opts.hostPaginated,
      totalRows,
      totalRowsEstimated: result.totalRowsEstimated,
      hasMore: result.hasMore,
      truncated,
      timeMs: result.timeMs,
      page,
      table: opts.table,
      contextTable: opts.contextTable,
      sortColumn: opts.sortColumn,
      sortDir: opts.sortDir,
      querySql: opts.querySql,
      exportSql: canExport ? opts.exportSql : undefined,
      baseExportSql: canExport ? opts.exportSql : undefined,
    };

    const pageRows = opts.hostPaginated
      ? storedRows.slice(page * pageSize, (page + 1) * pageSize)
      : storedRows;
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
      table: opts.table,
      contextTable: opts.contextTable,
      page,
      pageSize,
      sortColumn: opts.sortColumn,
      sortDir: opts.sortDir,
      highlightRow: opts.highlightRow,
      highlightColumn: opts.highlightColumn,
      highlightFieldPath: opts.highlightFieldPath,
      highlightSearch: opts.highlightSearch,
      executedSql: opts.executedSql,
      exportSql: canExport ? opts.exportSql : undefined,
      canExport,
    };
    await this.webview.postMessage(msg);
  }

  private async postHostPaginatedPage(requestedPage: number): Promise<void> {
    if (!this.activeResult || !this.activeResult.hostPaginated) return;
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
    const canExport =
      this.provider?.engineKind === "duckdb" &&
      Boolean(this.activeResult.exportSql);
    await this.webview.postMessage({
      type: "queryResult",
      resultId: this.activeResult.id,
      columns: this.activeResult.columns,
      rows: wireRows,
      totalRows: this.activeResult.totalRows,
      truncated: this.activeResult.truncated || undefined,
      truncatedCells: truncatedCells.length > 0 ? truncatedCells : undefined,
      timeMs: this.activeResult.timeMs,
      contextTable: this.activeResult.contextTable,
      page,
      pageSize,
      sortColumn: this.activeResult.sortColumn ?? "",
      sortDir: this.activeResult.sortDir,
      exportSql: canExport ? this.activeResult.exportSql : undefined,
      canExport,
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
    const label =
      active.table ??
      (active.contextTable
        ? `query (${active.contextTable})`
        : "query result");

    if (active.hostPaginated) {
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

    if (this.provider.engineKind === "duckdb" && active.table) {
      const quotedTable = quoteTableRef(
        active.table,
        this.cachedSchema?.tables
      );
      const orderClause = active.sortColumn
        ? ` ORDER BY ${quoteIdent(active.sortColumn)} ${active.sortDir === "DESC" ? "DESC" : "ASC"}`
        : "";
      const res = await this.provider.runQuery(
        `SELECT * FROM ${quotedTable}${orderClause}`,
        limit
      );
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

    if (active.table) {
      const fetchSize = Math.min(limit, 1000);
      const res = await this.provider.getTableData(
        active.table,
        0,
        active.sortColumn,
        active.sortDir,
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

    return {
      resultId: active.id,
      columns: active.columns,
      rows: active.rows.slice(0, limit),
      totalRows: active.totalRows,
      truncated: active.rows.length > limit,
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
          hostPaginated: true,
          contextTable: ctxTable,
          executedSql: target.filterSql,
          querySql: target.filterSql,
          exportSql: isDuckDb ? target.filterSql : undefined,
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
          hostPaginated: true,
          contextTable: table,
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
        const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
        const exportSql = `SELECT * FROM ${quotedTable}`;
        await this.postQueryResult(result, {
          hostPaginated: false,
          table,
          page,
          highlightRow,
          highlightColumn: target.column,
          highlightFieldPath,
          highlightSearch,
          executedSql: `${exportSql} LIMIT ${pageSize}${offsetClause}`,
          exportSql: isDuckDb ? exportSql : undefined,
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
          const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
          const exportSql = `SELECT * FROM ${quotedTable}`;
          await this.postQueryResult(result, {
            hostPaginated: false,
            table,
            page: 0,
            highlightColumn: schemaMode.highlightColumn,
            highlightFieldPath: schemaMode.highlightColumn
              ? highlightFieldPath
              : undefined,
            highlightSearch: schemaMode.highlightColumn
              ? highlightSearch
              : undefined,
            executedSql: `${exportSql} LIMIT ${pageSize}`,
            exportSql: isDuckDb ? exportSql : undefined,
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
            hostPaginated: true,
            contextTable: table,
            executedSql: target.sql,
            querySql: target.sql,
            exportSql: isDuckDb ? target.sql : undefined,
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
            hostPaginated: true,
            contextTable: table,
            executedSql: rowsSql,
            querySql: rowsSql,
            exportSql: isDuckDb ? rowsSql : undefined,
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
      const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
      const exportSql = `SELECT * FROM ${quotedTable}`;
      await this.postQueryResult(result, {
        hostPaginated: false,
        table,
        page: 0,
        highlightColumn: target.column,
        highlightFieldPath,
        highlightSearch,
        executedSql: `${exportSql} LIMIT ${pageSize}`,
        exportSql: isDuckDb ? exportSql : undefined,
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
                  table: this.activeResult.table,
                  page: this.activeResult.page,
                  sortColumn: this.activeResult.sortColumn,
                  sortDir: this.activeResult.sortDir,
                  querySql: this.activeResult.querySql,
                  contextTable: this.activeResult.contextTable,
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
            const isDuckDb = this.provider.engineKind === "duckdb";
            if (prev?.table && schema.tables.some((t) => t.name === prev.table)) {
              let page = prev.page;
              let result = await this.provider.getTableData(
                prev.table,
                page,
                prev.sortColumn,
                prev.sortDir,
                undefined,
                this.currentPageSize
              );
              if (page > 0 && result.rows.length === 0 && result.totalRows > 0) {
                page = Math.max(
                  0,
                  Math.ceil(result.totalRows / this.currentPageSize) - 1
                );
                result = await this.provider.getTableData(
                  prev.table,
                  page,
                  prev.sortColumn,
                  prev.sortDir,
                  undefined,
                  this.currentPageSize
                );
              }
              const quotedTable = quoteTableRef(prev.table, schema.tables);
              const orderClause = prev.sortColumn
                ? ` ORDER BY ${quoteIdent(prev.sortColumn)} ${prev.sortDir === "DESC" ? "DESC" : "ASC"}`
                : "";
              const exportSql = `SELECT * FROM ${quotedTable}${orderClause}`;
              await this.postQueryResult(result, {
                hostPaginated: false,
                table: prev.table,
                page,
                sortColumn: prev.sortColumn,
                sortDir: prev.sortDir,
                exportSql: isDuckDb ? exportSql : undefined,
              });
              await this.maybeUpdateLazySchema(prev.table, result);
            } else if (prev?.querySql) {
              const result = await this.provider.runQuery(
                prev.querySql,
                this.getMaxQueryRows()
              );
              const ctxTable =
                prev.contextTable &&
                schema.tables.some((t) => t.name === prev.contextTable)
                  ? prev.contextTable
                  : undefined;
              await this.postQueryResult(result, {
                hostPaginated: true,
                contextTable: ctxTable,
                querySql: prev.querySql,
                exportSql: isDuckDb ? prev.querySql : undefined,
              });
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
          const quotedTable = quoteTableRef(
            msg.table!,
            this.cachedSchema?.tables
          );
          const orderClause = sortColumn
            ? ` ORDER BY ${quoteIdent(sortColumn)} ${sortDir === "DESC" ? "DESC" : "ASC"}`
            : "";
          const exportSql = `SELECT * FROM ${quotedTable}${orderClause}`;
          await this.postQueryResult(result, {
            hostPaginated: false,
            table: msg.table,
            page: msg.page ?? 0,
            sortColumn,
            sortDir,
            exportSql:
              this.provider.engineKind === "duckdb" ? exportSql : undefined,
          });
          if (msg.table) {
            await this.maybeUpdateLazySchema(msg.table, result);
          }
          break;
        }
        case "runQuery": {
          if (!this.provider) break;
          this.lastExecutedSql = msg.sql!;
          this.addToHistory(msg.sql!);
          const result = await this.provider.runQuery(
            msg.sql!,
            this.getMaxQueryRows()
          );
          await this.postQueryResult(result, {
            hostPaginated: true,
            querySql: msg.sql!,
            exportSql:
              this.provider.engineKind === "duckdb" ? msg.sql! : undefined,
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
            !this.activeResult.hostPaginated ||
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
            !this.activeResult.hostPaginated ||
            this.activeResult.id !== msg.resultId
          ) {
            break;
          }
          if (msg.wrapInSql && msg.sortColumn) {
            if (!this.provider || this.provider.engineKind !== "duckdb") {
              break;
            }
            const baseSql = normalizeSqlForCopy(
              this.activeResult.querySql ??
                this.activeResult.baseExportSql ??
                ""
            );
            if (!baseSql) break;
            const dir: SortDir = msg.sortDir === "DESC" ? "DESC" : "ASC";
            const wrappedSql = `SELECT * FROM (\n${baseSql}\n) AS _q\nORDER BY ${quoteIdent(msg.sortColumn)} ${dir}`;
            this.addToHistory(wrappedSql);
            const result = await this.provider.runQuery(
              wrappedSql,
              this.getMaxQueryRows()
            );
            await this.postQueryResult(result, {
              hostPaginated: true,
              contextTable: this.activeResult.contextTable,
              executedSql: wrappedSql,
              querySql: wrappedSql,
              exportSql: wrappedSql,
              sortColumn: msg.sortColumn,
              sortDir: dir,
            });
            break;
          }

          if (!msg.sortColumn) {
            this.activeResult.rows = this.activeResult.originalRows;
            this.activeResult.sortColumn = undefined;
            this.activeResult.sortDir = undefined;
            this.activeResult.exportSql = this.activeResult.baseExportSql;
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
            this.activeResult.sortColumn = msg.sortColumn;
            this.activeResult.sortDir = dir;
            if (
              this.activeResult.baseExportSql &&
              isWrappableSelectSql(this.activeResult.baseExportSql)
            ) {
              const cleanBase = normalizeSqlForCopy(
                this.activeResult.baseExportSql
              );
              this.activeResult.exportSql = `SELECT * FROM (\n${cleanBase}\n) AS _q\nORDER BY ${quoteIdent(msg.sortColumn)} ${dir}`;
            } else {
              this.activeResult.exportSql = this.activeResult.baseExportSql;
            }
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
          const pageRows = this.activeResult.hostPaginated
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
          const fullRowIdx = this.activeResult.hostPaginated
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
          const pageRows = this.activeResult.hostPaginated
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
          const pageRows = this.activeResult.hostPaginated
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
            !this.activeResult.hostPaginated &&
            this.activeResult.table === table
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
          this.lastExecutedSql = sql;
          const result = await this.provider.runQuery(sql, this.getMaxQueryRows());
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: msg.table,
            querySql: sql,
            exportSql: sql,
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
          if (sql) {
            this.lastExecutedSql = sql;
          }
          const result = isNative
            ? await this.provider.describeTable!(msg.table!)
            : await this.provider.runQuery(sql!, this.getMaxQueryRows());
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: msg.table,
            querySql: sql,
            exportSql: sql,
          });
          break;
        }
        case "exportToFile": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            throw new Error("Exporting query results requires DuckDB engine mode.");
          }
          const rawSql =
            this.activeResult?.exportSql ?? msg.sql ?? this.lastExecutedSql ?? "";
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

    return {
      sourceLabel: this.provider.sourceLabel,
      sourceUri: this.sourceUri.toString(),
      sourcePath:
        this.sourceUri.scheme === "file" ? this.sourceUri.fsPath : undefined,
      engineKind: this.provider.engineKind,
      dialect: this.provider.dialect,
      canAttach: this.provider.engineKind === "duckdb",
      tables,
      lastExecutedSql: this.lastExecutedSql,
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
      this.lastExecutedSql = check.normalizedSql;
      const result = await this.provider.runQuery(
        check.normalizedSql,
        this.getMaxQueryRows()
      );
      await this.postQueryResult(result, {
        hostPaginated: true,
        executedSql: check.normalizedSql,
        querySql: check.normalizedSql,
        exportSql:
          this.provider.engineKind === "duckdb"
            ? check.normalizedSql
            : undefined,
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

export function getViewerHtml(
  wv: vscode.Webview,
  extensionUri: vscode.Uri,
  filePath: string
): string {
  const styleUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "src", "webview", "style.css")
  );
  const scriptUri = wv.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "webview.js")
  );
  const nonce = getNonce();
  const fileName = path.basename(filePath);
  const modKey = process.platform === "darwin" ? "Cmd" : "Ctrl";

  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${wv.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
  <title>DripView: ${esc(fileName)}</title>
</head>
<body>
  <div class="app">
    <aside class="sidebar" id="sidebar">
      <div class="sidebar-header">
        <span class="sidebar-title">Schema</span>
        <div class="sidebar-header-actions">
          <button class="icon-btn" id="attach-file-btn" title="Attach a data file or database">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 5v14"/><path d="M5 12h14"/>
            </svg>
          </button>
          <button class="icon-btn" id="refresh-btn" title="Refresh (reconnect &amp; reload)">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>
              <path d="M21 3v5h-5"/>
              <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>
              <path d="M8 16H3v5"/>
            </svg>
          </button>
          <button class="icon-btn" id="sidebar-collapse-btn" title="Collapse schema sidebar" aria-label="Collapse schema sidebar">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="sidebar-filter">
        <input type="text" id="schema-filter" class="sidebar-filter-input" placeholder="Filter tables or columns…" autocomplete="off" spellcheck="false" />
      </div>
      <ul class="table-list" id="table-list"></ul>
      <div class="sidebar-footer">
        <span class="db-name" title="${esc(filePath)}">${esc(fileName)}</span>
      </div>
    </aside>
    <div class="sidebar-resizer" id="sidebar-resizer" title="Drag to resize sidebar (double-click to reset)"></div>

    <main class="main">
      <div class="query-bar">
        <button class="icon-btn sidebar-expand-btn" id="sidebar-expand-btn" style="display:none" title="Show schema sidebar" aria-label="Show schema sidebar">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>
          </svg>
        </button>
        <div class="query-editor-wrapper" id="query-editor-wrapper">
          <div id="query-editor"></div>
        </div>
        <div class="query-actions">
          <button class="btn btn-primary" id="run-btn" title="${modKey}+Enter (runs selection if highlighted)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <polygon points="6 3 20 12 6 21 6 3"/>
            </svg>
            Run
          </button>
          <button class="btn btn-ai" id="ask-ai-btn" style="display:none" title="Ask AI about this data in VS Code Chat (@dripview)">
            <svg class="ai-sparkle-icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
              <path d="M11 2l2.1 5.9L19 10l-5.9 2.1L11 18l-2.1-5.9L3 10l5.9-2.1L11 2z"/>
              <path d="M19 14.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1 1-2.5z" opacity="0.85"/>
            </svg>
            Ask AI
          </button>
          <button class="icon-btn" id="more-btn" title="More actions">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>
            </svg>
          </button>
          <div class="actions-dropdown" id="actions-dropdown" style="display:none">
            <button class="dropdown-item" id="csv-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h2"/><path d="M14 13h2"/><path d="M8 17h2"/><path d="M14 17h2"/>
              </svg>
              Copy page as CSV
            </button>
            <button class="dropdown-item" id="json-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/>
              </svg>
              Copy page as JSON
            </button>
            <button class="dropdown-item" id="profile-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M7 16h.01"/><path d="M11 12h.01"/><path d="M15 8h.01"/><path d="M19 4h.01"/>
              </svg>
              Profile table
            </button>
            <div class="dropdown-separator"></div>
            <button class="dropdown-item" id="export-csv-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as CSV...
            </button>
            <button class="dropdown-item" id="export-parquet-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as Parquet...
            </button>
            <button class="dropdown-item" id="export-json-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>
              </svg>
              Export as JSON...
            </button>
            <div class="dropdown-separator"></div>
            <button class="dropdown-item" id="history-btn">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
              </svg>
              Query history
            </button>
          </div>
          <div class="history-dropdown" id="history-dropdown" style="display:none"></div>
        </div>
      </div>
      <div class="query-resizer" id="query-resizer" title="Drag to resize SQL editor (double-click to reset)"></div>

      <div class="workspace-bar" id="workspace-bar">
        <div class="view-toggle-left" id="view-toggle-left" style="display:none">
          <button class="view-btn active" id="table-view-btn">Table</button>
          <button class="view-btn" id="chart-view-btn">Chart</button>
        </div>
        <div class="status-bar" id="status-bar"></div>
        <div class="view-toggle-right" id="view-toggle-right" style="display:none">
          <button class="btn btn-secondary btn-sm" id="snapshot-btn" title="Save a snapshot of the current view to compare against another query or attached file/table (use + in Schema to attach files)">Snapshot</button>
          <button class="btn btn-secondary btn-sm" id="compare-btn" style="display:none">Compare</button>
        </div>
      </div>

      <div class="error-banner" id="error-banner" style="display:none">
        <span class="error-banner-text" id="error-banner-text"></span>
        <button class="icon-btn error-banner-close" id="error-banner-close" title="Dismiss error" aria-label="Dismiss error">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
          </svg>
        </button>
      </div>

      <div class="result-area" id="result-area">
        <div class="empty-state" id="empty-state">
          <svg width="48" height="48" viewBox="0 0 48 48" fill="currentColor" opacity="0.35">
            <path d="M24 4C12.954 4 4 8.477 4 14v20c0 5.523 8.954 10 20 10s20-4.477 20-10V14c0-5.523-8.954-10-20-10zm16 10c0 2.418-6.611 6-16 6S8 16.418 8 14s6.611-6 16-6 16 3.582 16 6zM8 19.37C10.924 21.627 17.035 23 24 23s13.076-1.373 16-3.63V24c0 2.418-6.611 6-16 6S8 26.418 8 24v-4.63zM24 40c-9.389 0-16-3.582-16-6v-4.63C10.924 31.627 17.035 33 24 33s13.076-1.373 16-3.63V34c0 2.418-6.611 6-16 6z"/>
          </svg>
          <p>Select a table or run a query</p>
        </div>
        <div class="grid-wrapper" id="grid-wrapper" style="display:none">
          <div class="grid-container" id="grid-container" tabindex="0">
            <table class="data-grid" id="data-grid"></table>
          </div>
        </div>
        <div class="chart-panel" id="chart-panel" style="display:none">
          <div class="chart-controls">
            <div class="chart-control-group">
              <label>Type</label>
              <select class="builder-select" id="chart-type">
                <option value="bar">Bar</option>
                <option value="line">Line</option>
                <option value="scatter">Scatter</option>
              </select>
            </div>
            <div class="chart-control-group">
              <label>X Axis</label>
              <select class="builder-select" id="chart-x-col"></select>
            </div>
            <div class="chart-control-group">
              <label>Y Axis</label>
              <select class="builder-select" id="chart-y-col"></select>
            </div>
          </div>
          <div class="chart-canvas" id="chart-canvas"></div>
        </div>
        <div class="diff-panel" id="diff-panel" style="display:none">
          <div class="diff-summary" id="diff-summary"></div>
          <div class="diff-grid-container" id="diff-grid-container">
            <table class="data-grid diff-grid" id="diff-grid"></table>
          </div>
        </div>
      </div>

      <div class="pagination" id="pagination" style="display:none"></div>
    </main>
  </div>

  <div class="loading-overlay" id="loading" style="display:none">
    <div class="loading-card">
      <div class="spinner"></div>
      <button type="button" class="btn btn-secondary btn-sm" id="cancel-query-btn" style="display:none">Cancel</button>
    </div>
  </div>

  <div class="cell-preview-overlay" id="cell-preview" style="display:none">
    <div class="cell-preview-modal">
      <div class="cell-preview-header">
        <div class="cell-preview-title-wrap">
          <span id="cell-preview-title"></span>
          <span class="cell-preview-badge" id="cell-preview-badge" style="display:none"></span>
        </div>
        <div class="cell-preview-actions">
          <button class="btn btn-secondary btn-sm" id="cell-preview-search" style="display:none" title="Search column:value across workspace datasets in DripGrep">Search in DripGrep</button>
          <button class="btn btn-secondary btn-sm" id="cell-preview-copy">Copy</button>
          <button class="icon-btn" id="cell-preview-close" title="Close">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
            </svg>
          </button>
        </div>
      </div>
      <pre class="cell-preview-body" id="cell-preview-body"></pre>
    </div>
  </div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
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

function getNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let nonce = "";
  for (let i = 0; i < 32; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}

function isWrappableSelectSql(sql: string): boolean {
  const stripped = sql
    .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    .trimStart();
  return /^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i.test(stripped);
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

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
