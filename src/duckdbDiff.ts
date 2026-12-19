import type { IQueryResult } from "./dataProvider";
import { DIFF_CACHE_TABLE_PREFIX } from "./duckdbFormatSpecs";
import {
  alignDiffColumns,
  diffValuesEqual,
  isNumericColumnType,
  quoteIdentForDialect,
  quoteTableRefForDialect,
  truncateDiffCell,
  type AlignedDiffColumn,
  type AlignedDiffSchema,
  type ColumnInfo,
  type DiffChangedCell,
  type DiffColumnInfo,
  type DiffRow,
  type DiffRowStatus,
  type DiffSummary,
  type DiffTableOption,
  type SchemaTable,
} from "./shared/types";

export type DuckDbSqlRunner = (
  sql: string,
  maxRows?: number
) => Promise<IQueryResult>;

export { DIFF_CACHE_TABLE_PREFIX };

export const DEFAULT_DIFF_CACHE_TABLE_NAME = `${DIFF_CACHE_TABLE_PREFIX}cache`;

export function qualifyDiffCacheTable(
  tableName = DEFAULT_DIFF_CACHE_TABLE_NAME
): string {
  return `temp.main.${quoteDuckIdent(tableName)}`;
}

export function buildDropDiffCacheSql(
  tableName = DEFAULT_DIFF_CACHE_TABLE_NAME
): string {
  return `DROP TABLE IF EXISTS ${qualifyDiffCacheTable(tableName)}`;
}

export function isMissingDiffCacheTableError(
  err: unknown,
  tableName = DEFAULT_DIFF_CACHE_TABLE_NAME
): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/does not exist|catalog error/i.test(msg)) {
    return false;
  }
  const lower = msg.toLowerCase();
  return (
    lower.includes(tableName.toLowerCase()) ||
    lower.includes(DIFF_CACHE_TABLE_PREFIX.toLowerCase())
  );
}

export interface DuckDbDiffSlot {
  colIdx: number;
  leftSlot: number;
  rightSlot: number;
}

export interface DuckDbDiffPlan {
  aligned: AlignedDiffSchema;
  keyColumns: string[];
  summarySql: string;
  buildPageSql(opts: {
    onlyChanges: boolean;
    page: number;
    pageSize: number;
  }): string;
  buildMaterializeSql(cacheTableName?: string): string;
  buildCachedSummarySql(cacheTableName?: string): string;
  buildCachedPageSql(opts: {
    onlyChanges: boolean;
    page: number;
    pageSize: number;
    cacheTableName?: string;
  }): string;
  colSlots: DuckDbDiffSlot[];
}

export interface PairedDiffTable extends DiffTableOption {
  leftRel?: string;
  rightRel?: string;
}

function quoteDuckIdent(name: string): string {
  return quoteIdentForDialect(name, "duckdb");
}

function allocInternalIdent(
  preferred: string,
  forbiddenLower: Set<string>
): string {
  let candidate = preferred;
  let suffix = 1;
  while (forbiddenLower.has(candidate.toLowerCase())) {
    candidate = `${preferred}_${suffix++}`;
  }
  forbiddenLower.add(candidate.toLowerCase());
  return candidate;
}

export function buildDuckDbDiffPlan(opts: {
  leftRel: string;
  rightRel: string;
  leftCols: readonly ColumnInfo[];
  rightCols: readonly ColumnInfo[];
  keyColumns?: readonly string[];
}): DuckDbDiffPlan {
  const aligned = alignDiffColumns(opts.leftCols, opts.rightCols);
  const sharedSet = new Set(aligned.sharedColumns);
  const keyColumns: string[] = [];
  if (opts.keyColumns) {
    const seen = new Set<string>();
    for (const k of opts.keyColumns) {
      if (sharedSet.has(k) && !seen.has(k)) {
        seen.add(k);
        keyColumns.push(k);
      }
    }
  }

  const forbidden = new Set<string>();
  for (const c of opts.leftCols) forbidden.add(c.name.toLowerCase());
  for (const c of opts.rightCols) forbidden.add(c.name.toLowerCase());

  const lPosCol = allocInternalIdent("__dv_lpos", forbidden);
  const rPosCol = allocInternalIdent("__dv_rpos", forbidden);
  const lOccCol = allocInternalIdent("__dv_locc", forbidden);
  const rOccCol = allocInternalIdent("__dv_rocc", forbidden);
  const statusCol = allocInternalIdent("__dv_status", forbidden);
  const sortPosCol = allocInternalIdent("__dv_sort_pos", forbidden);
  const rowIdxCol = allocInternalIdent("__dv_row_idx", forbidden);
  const dupCol = allocInternalIdent("__dv_dup", forbidden);

  const qLPos = quoteDuckIdent(lPosCol);
  const qRPos = quoteDuckIdent(rPosCol);
  const qLOcc = quoteDuckIdent(lOccCol);
  const qROcc = quoteDuckIdent(rOccCol);
  const qStatus = quoteDuckIdent(statusCol);
  const qSortPos = quoteDuckIdent(sortPosCol);
  const qRowIdx = quoteDuckIdent(rowIdxCol);
  const qDup = quoteDuckIdent(dupCol);

  const alignedByName = new Map<string, AlignedDiffColumn>();
  for (const c of aligned.columns) {
    if (!alignedByName.has(c.name)) {
      alignedByName.set(c.name, c);
    }
  }

  const keySet = new Set(keyColumns);
  const needsVarcharCast = (colName: string): boolean => {
    const col = alignedByName.get(colName);
    if (!col || col.status !== "type_changed") return false;
    if (
      col.oldType &&
      isNumericColumnType(col.oldType) &&
      isNumericColumnType(col.type)
    ) {
      return false;
    }
    return true;
  };

  let cteBody: string;
  let joinCond: string;
  let dupExpr: string;

  if (keyColumns.length === 0) {
    cteBody = [
      `  _l AS (SELECT *, (row_number() OVER () - 1)::BIGINT AS ${qLPos} FROM ${opts.leftRel})`,
      `  _r AS (SELECT *, (row_number() OVER () - 1)::BIGINT AS ${qRPos} FROM ${opts.rightRel})`,
    ].join(",\n");
    joinCond = `_l.${qLPos} = _r.${qRPos}`;
    dupExpr = "FALSE";
  } else {
    const partExprs = keyColumns.map((k) => {
      const qk = quoteDuckIdent(k);
      return needsVarcharCast(k) ? `CAST(${qk} AS VARCHAR)` : qk;
    });
    const partSql = partExprs.join(", ");
    cteBody = [
      `  _l0 AS (SELECT *, (row_number() OVER () - 1)::BIGINT AS ${qLPos} FROM ${opts.leftRel})`,
      `  _r0 AS (SELECT *, (row_number() OVER () - 1)::BIGINT AS ${qRPos} FROM ${opts.rightRel})`,
      `  _l AS (SELECT *, row_number() OVER (PARTITION BY ${partSql} ORDER BY ${qLPos})::BIGINT AS ${qLOcc} FROM _l0)`,
      `  _r AS (SELECT *, row_number() OVER (PARTITION BY ${partSql} ORDER BY ${qRPos})::BIGINT AS ${qROcc} FROM _r0)`,
    ].join(",\n");
    const keyJoinParts = keyColumns.map((k) => {
      const qk = quoteDuckIdent(k);
      if (needsVarcharCast(k)) {
        return `CAST(_l.${qk} AS VARCHAR) IS NOT DISTINCT FROM CAST(_r.${qk} AS VARCHAR)`;
      }
      return `_l.${qk} IS NOT DISTINCT FROM _r.${qk}`;
    });
    keyJoinParts.push(`_l.${qLOcc} = _r.${qROcc}`);
    joinCond = keyJoinParts.join(" AND ");
    dupExpr = `(COALESCE(_l.${qLOcc}, 0) > 1 OR COALESCE(_r.${qROcc}, 0) > 1)`;
  }

  const nonKeyShared = aligned.columns.filter(
    (c) => c.leftIdx >= 0 && c.rightIdx >= 0 && !keySet.has(c.name)
  );
  const diffPredParts = nonKeyShared.map((c) => {
    const qc = quoteDuckIdent(c.name);
    if (needsVarcharCast(c.name)) {
      return `(CAST(_l.${qc} AS VARCHAR) IS DISTINCT FROM CAST(_r.${qc} AS VARCHAR))`;
    }
    return `(_l.${qc} IS DISTINCT FROM _r.${qc})`;
  });
  const changedPredicate =
    diffPredParts.length > 0 ? diffPredParts.join(" OR ") : "FALSE";

  const statusExpr = [
    "CASE",
    `    WHEN _l.${qLPos} IS NULL THEN 'added'`,
    `    WHEN _r.${qRPos} IS NULL THEN 'removed'`,
    `    WHEN ${changedPredicate} THEN 'changed'`,
    `    ELSE 'unchanged'`,
    "  END",
  ].join("\n");

  const slotSelects: string[] = [];
  const pageSelectCols: string[] = [qRowIdx, qStatus];
  const colSlots: DuckDbDiffSlot[] = [];
  let nextSlot = 2;

  aligned.columns.forEach((col, ci) => {
    const qc = quoteDuckIdent(col.name);
    let leftSlot = -1;
    let rightSlot = -1;
    if (col.leftIdx >= 0) {
      const lIdent = allocInternalIdent(`__dv_l_${ci}`, forbidden);
      const qLIdent = quoteDuckIdent(lIdent);
      slotSelects.push(`_l.${qc} AS ${qLIdent}`);
      pageSelectCols.push(qLIdent);
      leftSlot = nextSlot++;
    }
    if (col.rightIdx >= 0) {
      const rIdent = allocInternalIdent(`__dv_r_${ci}`, forbidden);
      const qRIdent = quoteDuckIdent(rIdent);
      slotSelects.push(`_r.${qc} AS ${qRIdent}`);
      pageSelectCols.push(qRIdent);
      rightSlot = nextSlot++;
    }
    colSlots.push({ colIdx: ci, leftSlot, rightSlot });
  });

  const diffSelectCols = [
    `COALESCE(_r.${qRPos}, _l.${qLPos}) AS ${qRowIdx}`,
    `${statusExpr} AS ${qStatus}`,
    `COALESCE(_r.${qRPos}, _l.${qLPos}) AS ${qSortPos}`,
    `${dupExpr} AS ${qDup}`,
    ...slotSelects,
  ];

  const cte = [
    "WITH",
    `${cteBody},`,
    `  __dv_diff AS (`,
    `    SELECT`,
    `      ${diffSelectCols.join(",\n      ")}`,
    `    FROM _l`,
    `    FULL OUTER JOIN _r ON ${joinCond}`,
    `  )`,
  ].join("\n");

  const summarySelectBody = [
    "SELECT",
    `  COUNT(*) FILTER (WHERE ${qStatus} = 'added')::BIGINT AS added,`,
    `  COUNT(*) FILTER (WHERE ${qStatus} = 'removed')::BIGINT AS removed,`,
    `  COUNT(*) FILTER (WHERE ${qStatus} = 'changed')::BIGINT AS changed,`,
    `  COUNT(*) FILTER (WHERE ${qStatus} = 'unchanged')::BIGINT AS unchanged,`,
    `  COALESCE(BOOL_OR(${qDup}), FALSE) AS has_dup`,
  ].join("\n");

  const summarySql = [cte, summarySelectBody, "FROM __dv_diff"].join("\n");

  const buildPageBody = (
    fromRelation: string,
    pageOpts: {
      onlyChanges: boolean;
      page: number;
      pageSize: number;
    }
  ): string => {
    const safePage = Math.max(0, Math.floor(pageOpts.page));
    const safeSize = Math.max(1, Math.floor(pageOpts.pageSize));
    const offset = safePage * safeSize;
    const whereLine = pageOpts.onlyChanges
      ? `WHERE ${qStatus} != 'unchanged'`
      : "";
    return [
      `SELECT ${pageSelectCols.join(", ")}`,
      `FROM ${fromRelation}`,
      ...(whereLine ? [whereLine] : []),
      `ORDER BY ${qSortPos} ASC, CASE ${qStatus} WHEN 'removed' THEN 0 ELSE 1 END ASC`,
      `LIMIT ${safeSize} OFFSET ${offset}`,
    ].join("\n");
  };

  const buildPageSql = (pageOpts: {
    onlyChanges: boolean;
    page: number;
    pageSize: number;
  }): string => [cte, buildPageBody("__dv_diff", pageOpts)].join("\n");

  const buildMaterializeSql = (
    cacheTableName = DEFAULT_DIFF_CACHE_TABLE_NAME
  ): string =>
    [
      `CREATE OR REPLACE TEMP TABLE ${qualifyDiffCacheTable(cacheTableName)} AS`,
      "WITH",
      cteBody,
      "SELECT",
      `  ${diffSelectCols.join(",\n  ")}`,
      "FROM _l",
      `FULL OUTER JOIN _r ON ${joinCond}`,
    ].join("\n");

  const buildCachedSummarySql = (
    cacheTableName = DEFAULT_DIFF_CACHE_TABLE_NAME
  ): string =>
    [summarySelectBody, `FROM ${qualifyDiffCacheTable(cacheTableName)}`].join(
      "\n"
    );

  const buildCachedPageSql = (pageOpts: {
    onlyChanges: boolean;
    page: number;
    pageSize: number;
    cacheTableName?: string;
  }): string =>
    buildPageBody(qualifyDiffCacheTable(pageOpts.cacheTableName), pageOpts);

  return {
    aligned,
    keyColumns,
    summarySql,
    buildPageSql,
    buildMaterializeSql,
    buildCachedSummarySql,
    buildCachedPageSql,
    colSlots,
  };
}

export async function describeDuckDbRelation(
  runSql: DuckDbSqlRunner,
  relationSql: string
): Promise<ColumnInfo[]> {
  const res = await runSql(`DESCRIBE SELECT * FROM ${relationSql}`, 10_000);
  const cols: ColumnInfo[] = [];
  for (const row of res.rows) {
    const name = typeof row[0] === "string" ? row[0] : String(row[0] ?? "");
    const type = typeof row[1] === "string" ? row[1] : String(row[1] ?? "VARCHAR");
    if (name) {
      cols.push({ name, type });
    }
  }
  return cols;
}

const EXACT_KEY_NAME_RE = /^(?:id|uuid|guid|pk|key|primary_key)$/i;
const SUFFIX_KEY_NAME_RE = /(?:_id|_uuid|_key|_code|Id|Key|Code)$/;

export async function detectDuckDbAutoKey(
  runSql: DuckDbSqlRunner,
  leftRel: string,
  rightRel: string,
  sharedColumns: readonly string[]
): Promise<string[]> {
  if (sharedColumns.length === 0) return [];
  const tier1: string[] = [];
  const tier2: string[] = [];
  for (const name of sharedColumns) {
    if (EXACT_KEY_NAME_RE.test(name)) tier1.push(name);
    else if (SUFFIX_KEY_NAME_RE.test(name)) tier2.push(name);
  }
  const candidates = [...tier1, ...tier2].slice(0, 3);
  if (candidates.length === 0) return [];

  for (const col of candidates) {
    const qCol = quoteDuckIdent(col);
    const checkSide = async (rel: string): Promise<boolean> => {
      try {
        const res = await runSql(
          `SELECT COUNT(*)::BIGINT, COUNT(${qCol})::BIGINT, COUNT(DISTINCT ${qCol})::BIGINT FROM ${rel}`,
          1
        );
        const row = res.rows[0];
        if (!row) return false;
        const total = Number(row[0] ?? 0);
        const nonNull = Number(row[1] ?? 0);
        const distinct = Number(row[2] ?? 0);
        return total > 0 && nonNull === total && distinct === total;
      } catch {
        return false;
      }
    };
    const [okLeft, okRight] = await Promise.all([
      checkSide(leftRel),
      checkSide(rightRel),
    ]);
    if (okLeft && okRight) {
      return [col];
    }
  }

  return [];
}

export function decodeDuckDbDiffPageRows(
  rawRows: readonly unknown[][],
  plan: DuckDbDiffPlan
): DiffRow[] {
  return rawRows.map((raw) => {
    const rowIndexNum = Number(raw[0] ?? 0);
    const rowIndex = Number.isFinite(rowIndexNum) ? rowIndexNum : 0;
    const rawStatus = String(raw[1] ?? "unchanged");
    const status: DiffRowStatus =
      rawStatus === "added" ||
      rawStatus === "removed" ||
      rawStatus === "changed"
        ? rawStatus
        : "unchanged";

    const cells: unknown[] = new Array(plan.colSlots.length);
    const changedCells: DiffChangedCell[] = [];

    for (let ci = 0; ci < plan.colSlots.length; ci++) {
      const slot = plan.colSlots[ci];
      const leftVal = slot.leftSlot >= 0 ? raw[slot.leftSlot] : undefined;
      const rightVal = slot.rightSlot >= 0 ? raw[slot.rightSlot] : undefined;

      if (status === "removed") {
        cells[ci] = leftVal === undefined ? null : truncateDiffCell(leftVal);
      } else if (status === "added") {
        cells[ci] = rightVal === undefined ? null : truncateDiffCell(rightVal);
      } else {
        const chosen = slot.rightSlot >= 0 ? rightVal : leftVal;
        cells[ci] = chosen === undefined ? null : truncateDiffCell(chosen);
        if (
          status === "changed" &&
          slot.leftSlot >= 0 &&
          slot.rightSlot >= 0 &&
          !diffValuesEqual(leftVal, rightVal)
        ) {
          changedCells.push({
            col: ci,
            oldVal: leftVal === undefined ? null : truncateDiffCell(leftVal),
            newVal: rightVal === undefined ? null : truncateDiffCell(rightVal),
          });
        }
      }
    }

    if (status === "changed" && changedCells.length === 0) {
      for (let ci = 0; ci < plan.colSlots.length; ci++) {
        const slot = plan.colSlots[ci];
        if (slot.leftSlot < 0 || slot.rightSlot < 0) continue;
        const leftVal = raw[slot.leftSlot];
        const rightVal = raw[slot.rightSlot];
        if (
          !Object.is(leftVal, rightVal) &&
          (typeof leftVal !== typeof rightVal || leftVal !== rightVal)
        ) {
          changedCells.push({
            col: ci,
            oldVal: leftVal === undefined ? null : truncateDiffCell(leftVal),
            newVal: rightVal === undefined ? null : truncateDiffCell(rightVal),
          });
        }
      }
    }

    return changedCells.length > 0
      ? { rowIndex, status, cells, changedCells }
      : { rowIndex, status, cells };
  });
}

export async function computeSingleSideDuckDbDiffSummary(
  runSql: DuckDbSqlRunner,
  rel: string,
  side: "added" | "removed"
): Promise<DiffSummary> {
  const res = await runSql(`SELECT COUNT(*)::BIGINT FROM ${rel}`, 1);
  const count = Number(res.rows[0]?.[0] ?? 0);
  const safeCount = Number.isFinite(count) && count >= 0 ? count : 0;
  return {
    added: side === "added" ? safeCount : 0,
    removed: side === "removed" ? safeCount : 0,
    changed: 0,
    unchanged: 0,
  };
}

export async function fetchSingleSideDuckDbDiffPage(
  runSql: DuckDbSqlRunner,
  rel: string,
  side: "added" | "removed",
  cols: readonly DiffColumnInfo[],
  page: number,
  pageSize: number
): Promise<DiffRow[]> {
  const safePage = Math.max(0, Math.floor(page));
  const safeSize = Math.max(1, Math.floor(pageSize));
  const offset = safePage * safeSize;
  const colList = cols.map((c) => quoteDuckIdent(c.name)).join(", ");
  const sql = colList
    ? `SELECT (row_number() OVER () - 1)::BIGINT, ${colList} FROM ${rel} LIMIT ${safeSize} OFFSET ${offset}`
    : `SELECT (row_number() OVER () - 1)::BIGINT FROM ${rel} LIMIT ${safeSize} OFFSET ${offset}`;
  const res = await runSql(sql, safeSize);
  return res.rows.map((row) => {
    const rowIdxNum = Number(row[0] ?? 0);
    return {
      rowIndex: Number.isFinite(rowIdxNum) ? rowIdxNum : 0,
      status: side,
      cells: row.slice(1).map((v) => (v === undefined ? null : truncateDiffCell(v))),
    };
  });
}

function logicalBaseTableName(
  table: SchemaTable,
  baseAlias: string
): string | null {
  if (table.catalog === "temp" && table.name === baseAlias) {
    return "data";
  }
  if (table.catalog === baseAlias) {
    if (table.schema && table.schema !== "main" && table.tableName) {
      return `${table.schema}.${table.tableName}`;
    }
    return table.tableName ?? table.name.slice(baseAlias.length + 1);
  }
  return null;
}

export function pairGitDiffTables(
  tables: readonly SchemaTable[],
  baseAlias: string
): PairedDiffTable[] {
  const leftMap = new Map<string, SchemaTable>();
  const rightMap = new Map<string, SchemaTable>();
  const order: string[] = [];

  const registerKey = (key: string) => {
    if (!order.includes(key)) {
      order.push(key);
    }
  };

  for (const t of tables) {
    const baseKey = logicalBaseTableName(t, baseAlias);
    if (baseKey !== null) {
      leftMap.set(baseKey, t);
      registerKey(baseKey);
      continue;
    }
    if (t.catalog && t.catalog !== "memory") {
      continue;
    }
    rightMap.set(t.name, t);
    registerKey(t.name);
  }

  // Fallback for single-table vs named-table mismatch (e.g. Xlsx fallback to "data" vs sheet)
  if (leftMap.size === 1 && rightMap.size === 1) {
    const [leftKey, leftTbl] = [...leftMap.entries()][0];
    const [rightKey, rightTbl] = [...rightMap.entries()][0];
    if (
      leftKey !== rightKey &&
      (leftKey === "data" || rightKey === "data")
    ) {
      const displayName = rightKey !== "data" ? rightKey : leftKey;
      return [
        {
          name: displayName,
          status: "both",
          leftRel: quoteTableRefForDialect(leftTbl.name, tables, "duckdb"),
          rightRel: quoteTableRefForDialect(rightTbl.name, tables, "duckdb"),
        },
      ];
    }
  }

  return order.map((key) => {
    const leftTbl = leftMap.get(key);
    const rightTbl = rightMap.get(key);
    const leftRel = leftTbl
      ? quoteTableRefForDialect(leftTbl.name, tables, "duckdb")
      : undefined;
    const rightRel = rightTbl
      ? quoteTableRefForDialect(rightTbl.name, tables, "duckdb")
      : undefined;
    const status: DiffTableOption["status"] =
      leftRel && rightRel ? "both" : rightRel ? "added" : "removed";
    return {
      name: key,
      status,
      ...(leftRel ? { leftRel } : {}),
      ...(rightRel ? { rightRel } : {}),
    };
  });
}

export async function scanPairedDiffTableChanges(
  runSql: DuckDbSqlRunner,
  paired: readonly PairedDiffTable[],
  opts?: { maxTables?: number; timeBudgetMs?: number }
): Promise<PairedDiffTable[]> {
  if (paired.length <= 1) {
    return paired.map((t) => ({ ...t }));
  }
  const maxTables = opts?.maxTables ?? 40;
  const timeBudgetMs = opts?.timeBudgetMs ?? 800;
  const start = Date.now();
  const out: PairedDiffTable[] = [];

  for (let i = 0; i < paired.length; i++) {
    const item = paired[i];
    if (i >= maxTables || (i > 0 && Date.now() - start >= timeBudgetMs)) {
      out.push({ ...item });
      continue;
    }
    try {
      if (item.status !== "both") {
        const rel = item.rightRel ?? item.leftRel;
        if (!rel) {
          out.push({ ...item });
          continue;
        }
        const res = await runSql(`SELECT COUNT(*)::BIGINT FROM ${rel}`, 1);
        const count = Number(res.rows[0]?.[0] ?? 0);
        out.push({
          ...item,
          changeCount: Number.isFinite(count) && count >= 0 ? count : 0,
        });
        continue;
      }

      if (!item.leftRel || !item.rightRel) {
        out.push({ ...item });
        continue;
      }

      const [leftCols, rightCols] = await Promise.all([
        describeDuckDbRelation(runSql, item.leftRel),
        describeDuckDbRelation(runSql, item.rightRel),
      ]);
      const aligned = alignDiffColumns(leftCols, rightCols);
      const hasSchemaChanges =
        aligned.schemaChanges.added.length > 0 ||
        aligned.schemaChanges.removed.length > 0 ||
        aligned.schemaChanges.typeChanged.length > 0;

      if (!hasSchemaChanges) {
        try {
          const eqRes = await runSql(
            `SELECT ((SELECT COUNT(*) FROM (SELECT * FROM ${item.leftRel} EXCEPT ALL SELECT * FROM ${item.rightRel})) + (SELECT COUNT(*) FROM (SELECT * FROM ${item.rightRel} EXCEPT ALL SELECT * FROM ${item.leftRel})))::BIGINT`,
            1
          );
          const symDiffCount = Number(eqRes.rows[0]?.[0] ?? 0);
          if (Number.isFinite(symDiffCount) && symDiffCount === 0) {
            out.push({
              ...item,
              changeCount: 0,
            });
            continue;
          }
        } catch {
          /* fall back to full diff plan below when EXCEPT ALL hits unsupported types */
        }
      }

      const autoKeys = await detectDuckDbAutoKey(
        runSql,
        item.leftRel,
        item.rightRel,
        aligned.sharedColumns
      );
      const plan = buildDuckDbDiffPlan({
        leftRel: item.leftRel,
        rightRel: item.rightRel,
        leftCols,
        rightCols,
        keyColumns: autoKeys,
      });
      const sumRes = await runSql(plan.summarySql, 1);
      const sRow = sumRes.rows[0] ?? [0, 0, 0, 0];
      const changeCount =
        Number(sRow[0] ?? 0) + Number(sRow[1] ?? 0) + Number(sRow[2] ?? 0);
      out.push({
        ...item,
        changeCount: Number.isFinite(changeCount) ? changeCount : 0,
        ...(hasSchemaChanges ? { hasSchemaChanges: true } : {}),
      });
    } catch {
      out.push({ ...item });
    }
  }

  return out;
}

export function pickInitialDiffTable(
  paired: readonly PairedDiffTable[]
): PairedDiffTable | undefined {
  return (
    paired.find(
      (t) => (t.changeCount ?? 0) > 0 || Boolean(t.hasSchemaChanges)
    ) ??
    paired.find((t) => t.status !== "both") ??
    paired.find((t) => t.status === "both") ??
    paired[0]
  );
}
