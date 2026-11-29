import * as vscode from "vscode";
import * as path from "path";
import {
  createProviderForUri,
  listRemoteConnections,
  resolveMysqlConnectionParams,
} from "./connectionResolver";
import type {
  DataConnectionSummary,
  IDataProvider,
  IQueryResult,
} from "./dataProvider";
import { quoteTableRef, stripDataExtension } from "./duckdbProvider";
import {
  ATTACHABLE_DATA_EXTENSIONS,
  DATABASE_FILE_EXTENSIONS,
  MAX_QUERY_ROWS,
  PAGE_SIZE,
  resolveSchemaTargetMode,
  truncatePageRows,
  type ColumnInfo,
  type DeepLinkTarget,
  type ExtensionMessage,
  type QueryResultMsg,
  type SchemaInfo,
  type SortDir,
} from "./shared/types";

const HISTORY_KEY = "dripview.queryHistory";
const MAX_HISTORY = 50;

function quoteMysqlIdent(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

function escapeSqlStr(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildNativeMysqlWhereSql(
  table: string,
  where: { column: string; value: string; matchCase?: boolean }
): string {
  const qTable = quoteMysqlIdent(table);
  const qCol = quoteMysqlIdent(where.column);
  const rawVal = where.value;
  const trimmed = rawVal.trim();
  const hasGlob = rawVal.includes("*") || rawVal.includes("?");

  let pred: string;
  if (!hasGlob && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    pred = `${qCol} = ${trimmed}`;
  } else if (hasGlob) {
    const likePat = rawVal
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_")
      .replace(/\*/g, "%")
      .replace(/\?/g, "_");
    pred = `${qCol} LIKE ${escapeSqlStr(likePat)} ESCAPE '\\\\'`;
  } else {
    pred = `${qCol} = ${escapeSqlStr(rawVal)}`;
  }

  return `SELECT * FROM ${qTable} WHERE ${pred} LIMIT 200`;
}

export class DripViewSession implements vscode.Disposable {
  private provider: IDataProvider | null = null;
  private readonly disposables: vscode.Disposable[] = [];
  private cachedSchema: SchemaInfo | null = null;
  private webviewReady = false;
  private pendingTarget: DeepLinkTarget | undefined;
  private initError: string | null = null;
  private hasSentInitialTable = false;
  private activeResult: {
    id: number;
    columns: ColumnInfo[];
    rows: unknown[][];
    hostPaginated: boolean;
    totalRows: number;
    truncated: boolean;
    timeMs: number;
    page: number;
    contextTable?: string;
  } | null = null;
  private nextResultId = 1;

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
    try {
      this.provider?.dispose();
      this.provider = await createProviderForUri(this.sourceUri);
      await this.provider.connect();
      this.onLabelResolved?.(this.provider.sourceLabel);
      this.cachedSchema = await this.provider.getSchema();
    } catch (err: unknown) {
      this.initError = err instanceof Error ? err.message : String(err);
    }
    if (this.webviewReady) {
      await this.sendInitialState();
    }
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
    } else if (!this.hasSentInitialTable && this.cachedSchema.tables.length > 0) {
      this.hasSentInitialTable = true;
      await this.applyTarget({ table: this.cachedSchema.tables[0].name });
    }
  }

  private async maybeUpdateLazySchema(
    table: string,
    result: { totalRows: number; columns: { name: string; type: string }[] }
  ): Promise<void> {
    if (!this.cachedSchema) return;
    const entry = this.cachedSchema.tables.find((t) => t.name === table);
    if (!entry || (entry.rowCount >= 0 && entry.columns.length > 0)) {
      return;
    }
    entry.rowCount = result.totalRows;
    entry.columns = result.columns.map((c) => ({ name: c.name, type: c.type }));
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
      sortDir?: string;
      highlightRow?: number;
      highlightColumn?: string;
      executedSql?: string;
    }
  ): Promise<void> {
    const cappedByHost =
      opts.hostPaginated && result.rows.length > MAX_QUERY_ROWS;
    const storedRows = cappedByHost
      ? result.rows.slice(0, MAX_QUERY_ROWS)
      : result.rows;
    const truncated = Boolean(result.truncated || cappedByHost);
    const totalRows = opts.hostPaginated ? storedRows.length : result.totalRows;
    const page = opts.page ?? 0;
    const id = this.nextResultId++;

    this.activeResult = {
      id,
      columns: result.columns,
      rows: storedRows,
      hostPaginated: opts.hostPaginated,
      totalRows,
      truncated,
      timeMs: result.timeMs,
      page,
      contextTable: opts.contextTable,
    };

    const pageRows = opts.hostPaginated
      ? storedRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
      : storedRows;
    const { rows: wireRows, truncatedCells } = truncatePageRows(pageRows);

    const msg: QueryResultMsg = {
      type: "queryResult",
      resultId: id,
      columns: result.columns,
      rows: wireRows,
      totalRows,
      truncated: truncated || undefined,
      truncatedCells: truncatedCells.length > 0 ? truncatedCells : undefined,
      timeMs: result.timeMs,
      table: opts.table,
      contextTable: opts.contextTable,
      page,
      sortColumn: opts.sortColumn,
      sortDir: opts.sortDir,
      highlightRow: opts.highlightRow,
      highlightColumn: opts.highlightColumn,
      executedSql: opts.executedSql,
    };
    await this.webview.postMessage(msg);
  }

  async applyTarget(target: DeepLinkTarget): Promise<void> {
    if (!this.provider || !this.webviewReady) {
      this.pendingTarget = target;
      return;
    }
    try {
      if (target.filterSql) {
        this.addToHistory(target.filterSql);
        const result = await this.provider.runQuery(target.filterSql);
        const ctxTable = target.table
          ? this.resolveTargetTable(target.table)
          : undefined;
        await this.postQueryResult(result, {
          hostPaginated: true,
          contextTable: ctxTable,
          executedSql: target.filterSql,
          highlightColumn: target.column,
        });
        return;
      }

      if (!this.cachedSchema) {
        this.cachedSchema = await this.provider.getSchema();
      }
      const table = this.resolveTargetTable(target.table);

      if (this.provider.engineKind === "native" && table && target.where) {
        const nativeSql = buildNativeMysqlWhereSql(table, target.where);
        this.addToHistory(nativeSql);
        const result = await this.provider.runQuery(nativeSql);
        await this.postQueryResult(result, {
          hostPaginated: true,
          contextTable: table,
          executedSql: nativeSql,
          highlightColumn: target.column,
        });
        return;
      }

      const rowIdx =
        target.row !== undefined && target.row >= 0 ? target.row : undefined;
      if (table && rowIdx !== undefined) {
        const page = Math.floor(rowIdx / PAGE_SIZE);
        const highlightRow = rowIdx % PAGE_SIZE;
        const offsetClause = page > 0 ? ` OFFSET ${page * PAGE_SIZE}` : "";
        const result = await this.provider.getTableData(table, page);
        const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
        await this.postQueryResult(result, {
          hostPaginated: false,
          table,
          page,
          highlightRow,
          highlightColumn: target.column,
          executedSql: `SELECT * FROM ${quotedTable} LIMIT ${PAGE_SIZE}${offsetClause}`,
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
          const result = await this.provider.getTableData(table, 0);
          const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
          await this.postQueryResult(result, {
            hostPaginated: false,
            table,
            page: 0,
            highlightColumn: schemaMode.highlightColumn,
            executedSql: `SELECT * FROM ${quotedTable} LIMIT ${PAGE_SIZE}`,
          });
          await this.maybeUpdateLazySchema(table, result);
          return;
        }
      }

      if (target.sql) {
        const isDuckDbOnlySql =
          target.sql.includes("EXCLUDE (") || target.sql.includes("QUALIFY ");
        if (this.provider.engineKind === "duckdb" || !isDuckDbOnlySql) {
          this.addToHistory(target.sql);
          const result = await this.provider.runQuery(target.sql);
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: table,
            executedSql: target.sql,
            highlightColumn: target.column,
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
          const result = await this.provider.runQuery(rowsSql);
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: table,
            executedSql: rowsSql,
            highlightColumn: target.column,
          });
          return;
        }
      }

      if (!table) return;

      const result = await this.provider.getTableData(table, 0);
      const quotedTable = quoteTableRef(table, this.cachedSchema?.tables);
      await this.postQueryResult(result, {
        hostPaginated: false,
        table,
        page: 0,
        highlightColumn: target.column,
        executedSql: `SELECT * FROM ${quotedTable} LIMIT ${PAGE_SIZE}`,
      });
      await this.maybeUpdateLazySchema(table, result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await this.webview.postMessage({ type: "error", message });
    }
  }

  private async handleMessage(msg: ExtensionMessage): Promise<void> {
    try {
      switch (msg.type) {
        case "ready": {
          this.webviewReady = true;
          await this.webview.postMessage({
            type: "capabilities",
            hasDripGrep: Boolean(
              vscode.extensions.getExtension("dripgrep.dripgrep")
            ),
          });
          await this.sendInitialState();
          break;
        }
        case "getSchema":
        case "refresh": {
          if (!this.provider) break;
          if (msg.type === "refresh") {
            this.activeResult = null;
            await this.provider.reconnect();
          }
          const schema = await this.provider.getSchema();
          this.cachedSchema = schema;
          await this.webview.postMessage({
            type: "schemaLoaded",
            schema,
          });
          break;
        }
        case "selectTable": {
          if (!this.provider) break;
          const result = await this.provider.getTableData(
            msg.table!,
            msg.page ?? 0,
            msg.sortColumn,
            msg.sortDir as SortDir | undefined
          );
          await this.postQueryResult(result, {
            hostPaginated: false,
            table: msg.table,
            page: msg.page ?? 0,
            sortColumn: msg.sortColumn,
            sortDir: msg.sortDir,
          });
          if (msg.table) {
            await this.maybeUpdateLazySchema(msg.table, result);
          }
          break;
        }
        case "runQuery": {
          if (!this.provider) break;
          this.addToHistory(msg.sql!);
          const result = await this.provider.runQuery(msg.sql!);
          await this.postQueryResult(result, {
            hostPaginated: true,
          });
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
          const totalPages = Math.max(
            1,
            Math.ceil(this.activeResult.totalRows / PAGE_SIZE)
          );
          const requested =
            typeof msg.page === "number" ? Math.floor(msg.page) : 0;
          const page = Math.max(0, Math.min(requested, totalPages - 1));
          this.activeResult.page = page;
          const start = page * PAGE_SIZE;
          const pageRows = this.activeResult.rows.slice(start, start + PAGE_SIZE);
          const { rows: wireRows, truncatedCells } =
            truncatePageRows(pageRows);
          await this.webview.postMessage({
            type: "queryResult",
            resultId: this.activeResult.id,
            columns: this.activeResult.columns,
            rows: wireRows,
            totalRows: this.activeResult.totalRows,
            truncated: this.activeResult.truncated || undefined,
            truncatedCells:
              truncatedCells.length > 0 ? truncatedCells : undefined,
            timeMs: this.activeResult.timeMs,
            contextTable: this.activeResult.contextTable,
            page,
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
            ? this.activeResult.page * PAGE_SIZE + msg.row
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
        case "summarize": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            throw new Error("SUMMARIZE requires DuckDB engine mode.");
          }
          const result = await this.provider.runQuery(
            `SUMMARIZE ${quoteTableRef(msg.table!, this.cachedSchema?.tables)}`
          );
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: msg.table,
          });
          break;
        }
        case "describeTable": {
          if (!this.provider) break;
          const descSql =
            this.provider.engineKind === "native"
              ? `DESCRIBE ${quoteMysqlIdent(msg.table!)}`
              : `DESCRIBE ${quoteTableRef(msg.table!, this.cachedSchema?.tables)}`;
          const result = await this.provider.runQuery(descSql);
          await this.postQueryResult(result, {
            hostPaginated: true,
            contextTable: msg.table,
          });
          break;
        }
        case "exportToFile": {
          if (!this.provider) break;
          if (this.provider.engineKind === "native") {
            throw new Error("Exporting query results requires DuckDB engine mode.");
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
          if (!saveUri) break;
          const escaped = saveUri.fsPath.replace(/'/g, "''");
          await this.provider.runQuery(
            `COPY (${msg.sql}) TO '${escaped}' (FORMAT '${format}')`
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
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await this.webview.postMessage({ type: "error", message });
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
    const updatedSchema = await this.provider.getSchema();
    this.cachedSchema = updatedSchema;
    await this.webview.postMessage({
      type: "schemaLoaded",
      schema: updatedSchema,
    });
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
    await this.provider.attachFile(attachPath, alias);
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
    await this.provider.attachDatabase(dbPath, alias);
    await this.refreshAttachedSchema();
  }

  private async attachRemoteConnection(
    conn: DataConnectionSummary
  ): Promise<void> {
    if (!this.provider) return;
    const params = await resolveMysqlConnectionParams(conn.uri);
    if (!params) {
      throw new Error(`Database connection '${conn.name}' not found.`);
    }
    const alias = params.database || params.name;
    await this.provider.attachRemoteDatabase(params, alias);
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
        "Attaching files or databases requires DuckDB engine mode (unavailable in native MySQL fallback).";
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
          description: "Configure a new MySQL connection in DripDB and attach it",
          action: "addRemote",
        });
      } else if (!hasProvider) {
        items.push({
          label: "$(extensions) Install DripDB for MySQL connections…",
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

  private addToHistory(sql: string): void {
    const history = this.context.globalState.get<string[]>(HISTORY_KEY, []);
    const filtered = history.filter((q) => q !== sql);
    filtered.unshift(sql);
    if (filtered.length > MAX_HISTORY) filtered.length = MAX_HISTORY;
    this.context.globalState.update(HISTORY_KEY, filtered);
  }

  dispose(): void {
    this.activeResult = null;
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
    <aside class="sidebar">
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
        </div>
      </div>
      <ul class="table-list" id="table-list"></ul>
      <div class="sidebar-footer">
        <span class="db-name" title="${esc(filePath)}">${esc(fileName)}</span>
      </div>
    </aside>

    <main class="main">
      <div class="query-bar">
        <div class="query-mode-toggle">
          <button class="mode-btn active" id="sql-mode-btn">SQL</button>
          <button class="mode-btn" id="builder-mode-btn">Builder</button>
        </div>
        <div class="query-editor-wrapper" id="query-editor-wrapper">
          <div id="query-editor"></div>
        </div>
        <div class="query-builder" id="query-builder" style="display:none">
          <div class="builder-section">
            <label class="builder-label">FROM</label>
            <select class="builder-select" id="builder-table"><option value="">Select table...</option></select>
          </div>
          <div class="builder-section">
            <label class="builder-label">SELECT</label>
            <div class="builder-columns" id="builder-columns"></div>
          </div>
          <div class="builder-section">
            <label class="builder-label">WHERE</label>
            <div id="builder-filters"></div>
            <button class="btn btn-secondary btn-sm" id="add-filter-btn">+ Add filter</button>
          </div>
          <div class="builder-section builder-row-inline">
            <div class="builder-inline-item">
              <label class="builder-label">GROUP BY</label>
              <select class="builder-select" id="builder-groupby" multiple></select>
            </div>
            <div class="builder-inline-item">
              <label class="builder-label">ORDER BY</label>
              <div class="builder-orderby-wrapper">
                <select class="builder-select" id="builder-orderby"><option value="">None</option></select>
                <select class="builder-select builder-select-sm" id="builder-order-dir">
                  <option value="ASC">ASC</option>
                  <option value="DESC">DESC</option>
                </select>
              </div>
            </div>
            <div class="builder-inline-item">
              <label class="builder-label">LIMIT</label>
              <input class="builder-input" id="builder-limit" type="number" value="100" min="1" max="100000">
            </div>
          </div>
          <div class="builder-preview">
            <label class="builder-label">Generated SQL</label>
            <pre class="builder-sql" id="builder-sql-preview">-- Select a table to build a query</pre>
          </div>
        </div>
        <div class="query-actions">
          <button class="btn btn-primary" id="run-btn" title="${modKey}+Enter">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <polygon points="6 3 20 12 6 21 6 3"/>
            </svg>
            Run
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
              Copy as CSV
            </button>
            <button class="dropdown-item" id="json-btn" disabled>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/>
              </svg>
              Copy as JSON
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

      <div class="status-bar" id="status-bar"></div>

      <div class="view-toggle" id="view-toggle" style="display:none">
        <div class="view-toggle-left">
          <button class="view-btn active" id="table-view-btn">Table</button>
          <button class="view-btn" id="chart-view-btn">Chart</button>
        </div>
        <div class="view-toggle-right">
          <button class="btn btn-secondary btn-sm" id="snapshot-btn">Snapshot</button>
          <button class="btn btn-secondary btn-sm" id="compare-btn" style="display:none">Compare</button>
        </div>
      </div>

      <div class="result-area" id="result-area">
        <div class="empty-state" id="empty-state">
          <svg width="48" height="48" viewBox="0 0 48 48" fill="currentColor" opacity="0.35">
            <path d="M24 4C12.954 4 4 8.477 4 14v20c0 5.523 8.954 10 20 10s20-4.477 20-10V14c0-5.523-8.954-10-20-10zm16 10c0 2.418-6.611 6-16 6S8 16.418 8 14s6.611-6 16-6 16 3.582 16 6zM8 19.37C10.924 21.627 17.035 23 24 23s13.076-1.373 16-3.63V24c0 2.418-6.611 6-16 6S8 26.418 8 24v-4.63zM24 40c-9.389 0-16-3.582-16-6v-4.63C10.924 31.627 17.035 33 24 33s13.076-1.373 16-3.63V34c0 2.418-6.611 6-16 6z"/>
          </svg>
          <p>Select a table or run a query</p>
        </div>
        <div class="grid-wrapper" id="grid-wrapper" style="display:none">
          <div class="grid-container" id="grid-container">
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
        <div class="error-banner" id="error-banner" style="display:none"></div>
      </div>

      <div class="pagination" id="pagination" style="display:none"></div>
    </main>
  </div>

  <div class="loading-overlay" id="loading" style="display:none">
    <div class="spinner"></div>
  </div>

  <div class="cell-preview-overlay" id="cell-preview" style="display:none">
    <div class="cell-preview-modal">
      <div class="cell-preview-header">
        <span id="cell-preview-title"></span>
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

function getNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let nonce = "";
  for (let i = 0; i < 32; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
