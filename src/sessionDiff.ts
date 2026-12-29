import * as vscode from "vscode";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import {
  DEFAULT_DIFF_CACHE_TABLE_NAME,
  buildDropDiffCacheSql,
  buildDuckDbDiffPlan,
  computeSingleSideDuckDbDiffSummary,
  decodeDuckDbDiffPageRows,
  describeDuckDbRelation,
  detectDuckDbAutoKey,
  fetchSingleSideDuckDbDiffPage,
  isMissingDiffCacheTableError,
  pairGitDiffTables,
  pickInitialDiffTable,
  scanPairedDiffTableChanges,
  type DuckDbDiffPlan,
  type PairedDiffTable,
} from "./duckdbDiff";
import { isSqliteFile, quoteTableRef } from "./duckdbFormats";
import { unwrapDuckDbProvider } from "./connectionResolver";
import { DuckDBProvider } from "./duckdbProvider";
import {
  computeTableDiff,
  detectInMemoryAutoKey,
  normalizePageSize,
  truncateDiffCell,
  type ColumnInfo,
  type DiffColumnInfo,
  type DiffResultMsg,
  type DiffRow,
  type DiffSchemaChanges,
  type DiffSummary,
  type ExtensionMessage,
  type SchemaInfo,
  type SnapshotSavedMsg,
  type WebviewIncomingMessage,
} from "./shared/types";

export interface GitDiffSessionConfig {
  workingFilePath: string;
  baseTempPath: string;
  baseRef: string;
  baseDisplayRef: string;
  cleanupBase: () => void;
  rematerializeBase?: () => Promise<void>;
}

export function isLocalDatabasePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".duckdb") ||
    lower.endsWith(".ddb") ||
    lower.endsWith(".db") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".sqlite3") ||
    isSqliteFile(filePath)
  );
}

export type ActiveDiffState =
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
      cacheTableName?: string;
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

export interface SessionDiffHost {
  readonly provider: IDataProvider | null;
  readonly cachedSchema: SchemaInfo | null;
  readonly pageSize: number;
  setPageSize(pageSize: number): void;
  ensureCachedSchema(): Promise<SchemaInfo>;
  ensureDuckDbEngine(actionLabel: string): Promise<boolean>;
  collectActiveDatasetRows(limit: number): Promise<{
    resultId: number;
    columns: ColumnInfo[];
    rows: unknown[][];
    totalRows: number;
    truncated: boolean;
    label: string;
  } | null>;
  getActiveResultId(): number | null;
  getMaxQueryRows(): number;
  postMessage(msg: WebviewIncomingMessage): Promise<void>;
}

export class SessionDiffController {
  private snapshot: {
    columns: ColumnInfo[];
    rows: unknown[][];
    totalRows: number;
    truncated: boolean;
    label: string;
  } | null = null;
  private activeDiff: ActiveDiffState | null = null;
  private gitDiffBaseAlias: string | null = null;
  private activeCacheTable: string | null = null;

  constructor(private readonly host: SessionDiffHost) {}

  get hasActiveDiff(): boolean {
    return this.activeDiff !== null;
  }

  get baseAlias(): string | null {
    return this.gitDiffBaseAlias;
  }

  private async dropActiveCacheTable(
    provider?: IDataProvider | null
  ): Promise<void> {
    const cacheName = this.activeCacheTable;
    this.activeCacheTable = null;
    const duck = unwrapDuckDbProvider(provider);
    if (!cacheName || !duck || !duck.isConnectionOpen()) {
      return;
    }
    try {
      await duck.runQuery(buildDropDiffCacheSql(cacheName), 1);
    } catch {
      /* ignore cleanup errors */
    }
  }

  clearAll(): void {
    this.snapshot = null;
    this.activeDiff = null;
    this.gitDiffBaseAlias = null;
    this.activeCacheTable = null;
  }

  clearTransientOnQueryResult(): void {
    if (this.activeDiff?.mode !== "duckdb") {
      this.activeDiff = null;
    }
  }

  clearForSwitchOrRefresh(): void {
    this.activeDiff = null;
    this.gitDiffBaseAlias = null;
    this.activeCacheTable = null;
  }

  captureGitRefreshState(): {
    activeTable?: string;
    keyColumns: string[];
    onlyChanges: boolean;
    wasAuto: boolean;
  } | null {
    if (this.activeDiff?.mode !== "duckdb") {
      return null;
    }
    return {
      activeTable: this.activeDiff.activeTable,
      keyColumns: this.activeDiff.keyColumns,
      onlyChanges: this.activeDiff.onlyChanges,
      wasAuto:
        this.activeDiff.keyColumns.length > 0 &&
        this.activeDiff.keyColumns.join("\0") ===
          this.activeDiff.autoKeyColumns.join("\0"),
    };
  }

  async attachGitBase(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig
  ): Promise<string> {
    const baseAlias = isLocalDatabasePath(cfg.baseTempPath)
      ? await provider.attachDatabase(cfg.baseTempPath, "git_base")
      : await provider.attachFile(cfg.baseTempPath, "git_base");
    this.gitDiffBaseAlias = baseAlias;
    return baseAlias;
  }

  async initializeGitDiff(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig,
    isStale: () => boolean
  ): Promise<SchemaInfo | null> {
    const baseAlias = await this.attachGitBase(provider, cfg);
    if (isStale()) return null;
    const schema = await provider.getSchema({ lazyCounts: true });
    if (isStale()) return null;

    const rawPaired = pairGitDiffTables(schema.tables, baseAlias);
    const paired = await scanPairedDiffTableChanges(
      (sql, maxRows) => provider.runQuery(sql, maxRows),
      rawPaired
    );
    if (isStale()) return null;

    const firstTarget = pickInitialDiffTable(paired);
    if (firstTarget) {
      const computed = await this.computeDuckDbDiffForPair(
        {
          kind: "git",
          leftRel: firstTarget.leftRel,
          rightRel: firstTarget.rightRel,
          snapshotLabel: cfg.baseDisplayRef,
          currentLabel: "Working Tree",
          autoDetectKey: true,
          onlyChanges: true,
          tables: paired,
          activeTable: firstTarget.name,
        },
        provider
      );
      if (isStale()) {
        await this.dropActiveCacheTable(provider);
        return null;
      }
      this.syncTableCount(computed);
      this.activeDiff = computed;
    }
    return schema;
  }

  async refreshGitDiff(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig,
    schema: SchemaInfo,
    prevGitDiff: {
      activeTable?: string;
      keyColumns: string[];
      onlyChanges: boolean;
      wasAuto: boolean;
    } | null,
    isStale: () => boolean
  ): Promise<void> {
    if (!this.gitDiffBaseAlias) return;
    const rawPaired = pairGitDiffTables(schema.tables, this.gitDiffBaseAlias);
    const paired = await scanPairedDiffTableChanges(
      (sql, maxRows) => provider.runQuery(sql, maxRows),
      rawPaired
    );
    if (isStale()) return;

    const target =
      (prevGitDiff?.activeTable &&
        paired.find((t) => t.name === prevGitDiff.activeTable)) ||
      pickInitialDiffTable(paired);
    if (!target) return;

    const computed = await this.computeDuckDbDiffForPair(
      {
        kind: "git",
        leftRel: target.leftRel,
        rightRel: target.rightRel,
        snapshotLabel: cfg.baseDisplayRef,
        currentLabel: "Working Tree",
        keyColumns:
          prevGitDiff && !prevGitDiff.wasAuto
            ? prevGitDiff.keyColumns
            : undefined,
        autoDetectKey: !prevGitDiff || prevGitDiff.wasAuto,
        onlyChanges: prevGitDiff?.onlyChanges ?? true,
        tables: paired,
        activeTable: target.name,
      },
      provider
    );
    if (isStale()) {
      await this.dropActiveCacheTable(provider);
      return;
    }
    this.syncTableCount(computed);
    this.activeDiff = computed;
    await this.postDiffPage(0);
  }

  private syncTableCount(
    diff: Extract<ActiveDiffState, { mode: "duckdb" }>
  ): void {
    if (!diff.tables || !diff.activeTable) return;
    const entry = diff.tables.find((t) => t.name === diff.activeTable);
    if (!entry) return;
    entry.changeCount =
      diff.summary.added + diff.summary.removed + diff.summary.changed;
    entry.hasSchemaChanges =
      diff.schemaChanges.added.length > 0 ||
      diff.schemaChanges.removed.length > 0 ||
      diff.schemaChanges.typeChanged.length > 0;
  }

  private async computeDuckDbDiffForPair(
    opts: {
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
    },
    providerOverride?: IDataProvider
  ): Promise<Extract<ActiveDiffState, { mode: "duckdb" }>> {
    const provider = providerOverride ?? this.host.provider;
    if (!provider) {
      throw new Error("DripView session is not initialized.");
    }
    const runSql = (sql: string, maxRows?: number) =>
      provider.runQuery(sql, maxRows);

    if (!opts.leftRel && !opts.rightRel) {
      throw new Error("No tables available to compare.");
    }

    if (!opts.leftRel || !opts.rightRel) {
      await this.dropActiveCacheTable(provider);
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

    let cacheTableName: string | undefined = DEFAULT_DIFF_CACHE_TABLE_NAME;
    let sumRes: IQueryResult;
    try {
      await runSql(plan.buildMaterializeSql(cacheTableName), 1);
      this.activeCacheTable = cacheTableName;
      sumRes = await runSql(plan.buildCachedSummarySql(cacheTableName), 1);
    } catch {
      cacheTableName = undefined;
      await this.dropActiveCacheTable(provider);
      sumRes = await runSql(plan.summarySql, 1);
    }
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
      ...(cacheTableName ? { cacheTableName } : {}),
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

  async postDiffPage(requestedPage: number): Promise<void> {
    if (!this.activeDiff) return;
    const diff = this.activeDiff;
    const pageSize = this.host.pageSize;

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
      await this.host.postMessage(msg);
      return;
    }

    const provider = this.host.provider;
    if (!provider) return;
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
        let res: IQueryResult;
        if (diff.cacheTableName) {
          const cacheName = diff.cacheTableName;
          const cachedPageSql = diff.plan.buildCachedPageSql({
            onlyChanges: diff.onlyChanges,
            page,
            pageSize,
            cacheTableName: cacheName,
          });
          try {
            res = await provider.runQuery(cachedPageSql, pageSize);
          } catch (err) {
            if (!isMissingDiffCacheTableError(err, cacheName)) {
              throw err;
            }
            try {
              await provider.runQuery(diff.plan.buildMaterializeSql(cacheName), 1);
              this.activeCacheTable = cacheName;
              res = await provider.runQuery(cachedPageSql, pageSize);
            } catch {
              diff.cacheTableName = undefined;
              this.activeCacheTable = null;
              const fallbackSql = diff.plan.buildPageSql({
                onlyChanges: diff.onlyChanges,
                page,
                pageSize,
              });
              res = await provider.runQuery(fallbackSql, pageSize);
            }
          }
        } else {
          const sql = diff.plan.buildPageSql({
            onlyChanges: diff.onlyChanges,
            page,
            pageSize,
          });
          res = await provider.runQuery(sql, pageSize);
        }
        pageRows = decodeDuckDbDiffPageRows(res.rows, diff.plan);
      } else if (diff.singleSide) {
        pageRows = await fetchSingleSideDuckDbDiffPage(
          (sql, maxRows) => provider.runQuery(sql, maxRows),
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
            tables: diff.tables.map(
              ({ name, status, changeCount, hasSchemaChanges }) => ({
                name,
                status,
                ...(changeCount !== undefined ? { changeCount } : {}),
                ...(hasSchemaChanges ? { hasSchemaChanges: true } : {}),
              })
            ),
            activeTable: diff.activeTable,
          }
        : {}),
    };
    await this.host.postMessage(msg);
  }

  async handleTakeSnapshot(
    msg: Extract<ExtensionMessage, { type: "takeSnapshot" }>
  ): Promise<void> {
    const activeId = this.host.getActiveResultId();
    if (activeId === null || !this.host.provider) return;
    if (msg.resultId !== undefined && activeId !== msg.resultId) return;
    const dataset = await this.host.collectActiveDatasetRows(
      this.host.getMaxQueryRows()
    );
    if (!dataset || this.host.getActiveResultId() !== activeId) return;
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
    await this.host.postMessage(snapMsg);
  }

  async handleCompareSnapshot(
    msg: Extract<ExtensionMessage, { type: "compareSnapshot" }>
  ): Promise<void> {
    const activeId = this.host.getActiveResultId();
    if (activeId === null || !this.host.provider || !this.snapshot) return;
    if (msg.resultId !== undefined && activeId !== msg.resultId) return;
    const current = await this.host.collectActiveDatasetRows(
      this.host.getMaxQueryRows()
    );
    if (
      !current ||
      this.host.getActiveResultId() !== activeId ||
      !this.snapshot
    ) {
      return;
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
    await this.dropActiveCacheTable(this.host.provider);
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
  }

  async handleGetDiffPage(
    msg: Extract<ExtensionMessage, { type: "getDiffPage" }>
  ): Promise<void> {
    if (!this.activeDiff) return;
    if (typeof msg.pageSize === "number") {
      this.host.setPageSize(normalizePageSize(msg.pageSize));
    }
    if (typeof msg.onlyChanges === "boolean") {
      this.activeDiff.onlyChanges = msg.onlyChanges;
    }
    const requested = typeof msg.page === "number" ? Math.floor(msg.page) : 0;
    await this.postDiffPage(requested);
  }

  async handleUpdateDiffOptions(
    msg: Extract<ExtensionMessage, { type: "updateDiffOptions" }>
  ): Promise<void> {
    if (!this.activeDiff) return;
    if (typeof msg.pageSize === "number") {
      this.host.setPageSize(normalizePageSize(msg.pageSize));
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
      return;
    }

    const curDuck = this.activeDiff;
    if (
      typeof msg.table === "string" &&
      curDuck.tables &&
      msg.table !== curDuck.activeTable
    ) {
      const nextPair = curDuck.tables.find((t) => t.name === msg.table);
      if (nextPair) {
        const computed = await this.computeDuckDbDiffForPair({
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
        this.syncTableCount(computed);
        this.activeDiff = computed;
        await this.postDiffPage(0);
        return;
      }
    }

    if (Array.isArray(msg.keyColumns)) {
      const nextKeys = msg.keyColumns.filter(
        (k): k is string => typeof k === "string"
      );
      const computed = await this.computeDuckDbDiffForPair({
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
      this.syncTableCount(computed);
      this.activeDiff = computed;
      await this.postDiffPage(msg.page ?? 0);
      return;
    }

    curDuck.onlyChanges = nextOnlyChanges;
    await this.postDiffPage(msg.page ?? curDuck.page);
  }

  async handleCompareTables(
    leftTable: string,
    rightTable: string
  ): Promise<void> {
    if (!this.host.provider) return;
    if (this.host.provider.engineKind === "native") {
      const switched = await this.host.ensureDuckDbEngine("Comparing tables");
      if (!switched) return;
    }
    const schema = await this.host.ensureCachedSchema();
    const leftRel = quoteTableRef(leftTable, schema.tables);
    const rightRel = quoteTableRef(rightTable, schema.tables);
    this.activeDiff = await this.computeDuckDbDiffForPair({
      kind: "tables",
      leftRel,
      rightRel,
      snapshotLabel: leftTable,
      currentLabel: rightTable,
      autoDetectKey: true,
      onlyChanges: false,
    });
    await this.postDiffPage(0);
  }

  async handlePromptCompareTable(table: string): Promise<void> {
    if (!this.host.provider) return;
    if (this.host.provider.engineKind === "native") {
      const switched = await this.host.ensureDuckDbEngine("Comparing tables");
      if (!switched) return;
    }
    const schema = await this.host.ensureCachedSchema();
    const candidates = schema.tables
      .filter((t) => t.name !== table)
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
      return;
    }
    const picked = await vscode.window.showQuickPick(candidates, {
      title: `Compare "${table}" with…`,
      placeHolder: "Select the target table to compare against",
    });
    if (!picked) return;
    await this.handleCompareTables(table, picked.label);
  }
}
