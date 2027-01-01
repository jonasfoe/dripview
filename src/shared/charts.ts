import {
  buildWhereClauseSql,
  escapeSqlStringLiteral,
  normalizeSqlForCopy,
  quoteIdentForDialect,
  quoteTableRefForDialect,
  type ColumnFilter,
} from "./filters";
import {
  getColumnTypeFamily,
  type ColumnInfo,
  type SchemaTable,
} from "./primitives";
import {
  formatDateBucketLabel,
  isBucketableDateColumnType,
} from "./summary";

export const CHART_DEFAULT_BAR_LIMIT = 25;
export const CHART_MIN_BAR_LIMIT = 5;
export const CHART_MAX_BAR_LIMIT = 100;
export const CHART_MAX_SERIES = 6;
export const CHART_MAX_LINE_POINTS = 500;
export const CHART_SCATTER_MAX_POINTS = 2_000;
export const CHART_DEFAULT_HIST_BINS = 20;
export const CHART_MIN_HIST_BINS = 5;
export const CHART_MAX_HIST_BINS = 50;

export type ChartType = "bar" | "hbar" | "line" | "scatter" | "histogram";
export type ChartAgg =
  | "none"
  | "count"
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "median";
export type ChartSort = "value_desc" | "value_asc" | "label_asc";
const VALID_DATE_GRANULARITIES: ReadonlySet<string> =
  new Set<ChartDateGranularity>([
    "auto",
    "none",
    "year",
    "month",
    "week",
    "day",
    "hour",
  ]);

export type ChartDateGranularity =
  | "auto"
  | "none"
  | "year"
  | "month"
  | "week"
  | "day"
  | "hour";
export type ChartResolvedDateGranularity = Exclude<
  ChartDateGranularity,
  "auto" | "none"
>;

export interface ChartQueryRequest {
  chartType: ChartType;
  xCol: string;
  yCol?: string;
  agg: ChartAgg;
  groupCol?: string;
  sort?: ChartSort;
  dateGranularity?: ChartDateGranularity;
  bins?: number;
  limit?: number;
}

export interface ChartCategorySeries {
  name: string;
  values: (number | null)[];
}

export interface ChartLinePoint {
  x: number;
  xLabel: string;
  y: number;
}

export interface ChartLineSeries {
  name: string;
  points: ChartLinePoint[];
}

export interface ChartScatterPoint {
  x: number;
  y: number;
}

export interface ChartScatterSeries {
  name: string;
  points: ChartScatterPoint[];
}

export interface ChartHistogramBin {
  low: number;
  high: number;
  count: number;
  lowLabel: string;
  highLabel: string;
}

export type ChartPayload =
  | {
      kind: "category";
      horizontal: boolean;
      categories: string[];
      series: ChartCategorySeries[];
      totalCategories: number;
      omittedCategories: number;
    }
  | {
      kind: "line";
      xScale: "numeric" | "date" | "category";
      dateGranularity?: ChartResolvedDateGranularity;
      series: ChartLineSeries[];
      truncatedPoints: boolean;
    }
  | {
      kind: "scatter";
      series: ChartScatterSeries[];
      totalPairs: number;
      sampled: boolean;
    }
  | {
      kind: "histogram";
      axisKind: "numeric" | "date";
      bins: ChartHistogramBin[];
      nonNullCount: number;
      nullCount: number;
      minLabel: string;
      maxLabel: string;
    };

export interface ChartQueryResult {
  request: ChartQueryRequest;
  xLabel: string;
  yLabel: string;
  groupLabel?: string;
  payload: ChartPayload;
  sql: string;
  note?: string;
}

export type ChartSqlRunner = (
  sql: string,
  maxRows?: number
) => Promise<{ columns: ColumnInfo[]; rows: unknown[][] }>;

export interface NiceScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

const INTEGER_TYPE_RE =
  /^\s*(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|INT|INT1|INT2|INT4|INT8)\b/i;

const WRAPPABLE_QUERY_RE = /^(?:SELECT|WITH|FROM|VALUES|TABLE)\b/i;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function cleanZeroAndFloat(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const rounded = Number(n.toPrecision(12));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toCountInt(value: unknown): number {
  const n = toFiniteNumber(value);
  return n === null ? 0 : Math.max(0, Math.round(n));
}

function toLabelString(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  const s = String(value);
  return s === "" ? '""' : s;
}

function niceStep(rawStep: number): number {
  if (!Number.isFinite(rawStep) || rawStep <= 0) return 1;
  const exp = Math.floor(Math.log10(rawStep));
  const base = Math.pow(10, exp);
  const frac = rawStep / base;
  let niceFrac: number;
  if (frac <= 1) niceFrac = 1;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 2.5) niceFrac = 2.5;
  else if (frac <= 5) niceFrac = 5;
  else niceFrac = 10;
  return cleanZeroAndFloat(niceFrac * base);
}

export function computeNiceScale(
  rawMin: number,
  rawMax: number,
  targetTicks = 5,
  includeZero = false
): NiceScale {
  let min = Number.isFinite(rawMin) ? rawMin : 0;
  let max = Number.isFinite(rawMax) ? rawMax : 1;
  if (min > max) {
    const tmp = min;
    min = max;
    max = tmp;
  }
  if (includeZero) {
    if (min > 0) min = 0;
    if (max < 0) max = 0;
  }
  if (min === max) {
    if (min === 0) {
      min = 0;
      max = 1;
    } else if (includeZero && min > 0) {
      min = 0;
    } else if (includeZero && max < 0) {
      max = 0;
    } else {
      const pad = Math.abs(min) * 0.1 || 1;
      min -= pad;
      max += pad;
    }
  }

  const safeTarget = Math.max(2, Math.round(targetTicks));
  const step = niceStep((max - min) / (safeTarget - 1));
  const niceMin = cleanZeroAndFloat(Math.floor(min / step) * step);
  const niceMax = cleanZeroAndFloat(Math.ceil(max / step) * step);
  const ticks: number[] = [];
  const maxIterations = Math.min(40, Math.ceil((niceMax - niceMin) / step) + 2);
  for (let i = 0; i < maxIterations; i++) {
    const v = cleanZeroAndFloat(niceMin + i * step);
    if (v > niceMax + step * 1e-6) break;
    ticks.push(v);
  }
  if (ticks.length === 0) {
    ticks.push(niceMin, niceMax);
  }
  return {
    min: ticks[0],
    max: ticks[ticks.length - 1],
    step,
    ticks,
  };
}

function stripTrailingZeros(s: string): string {
  return s.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

export function formatAxisNumber(n: number, step?: number): string {
  if (!Number.isFinite(n)) return "";
  const val = Object.is(n, -0) ? 0 : n;
  if (val === 0) return "0";
  const abs = Math.abs(val);
  if (abs >= 1e9) {
    return `${stripTrailingZeros((val / 1e9).toFixed(abs >= 1e10 ? 1 : 2))}B`;
  }
  if (abs >= 1e6) {
    return `${stripTrailingZeros((val / 1e6).toFixed(abs >= 1e7 ? 1 : 2))}M`;
  }
  if (abs >= 1e4) {
    return `${stripTrailingZeros((val / 1e3).toFixed(abs >= 1e5 ? 0 : 1))}K`;
  }
  if (abs >= 1e3) {
    return `${stripTrailingZeros((val / 1e3).toFixed(1))}K`;
  }
  if (abs < 1e-4) {
    return val.toExponential(1).replace(/\.0e/, "e");
  }
  if (step !== undefined && step > 0 && step < 1) {
    const decimals = clamp(Math.ceil(-Math.log10(step)) + 1, 1, 6);
    return stripTrailingZeros(val.toFixed(decimals));
  }
  if (Number.isInteger(val)) {
    return String(val);
  }
  if (abs < 1) {
    return stripTrailingZeros(val.toPrecision(3));
  }
  if (abs < 10) {
    return stripTrailingZeros(val.toFixed(2));
  }
  return stripTrailingZeros(val.toFixed(1));
}

export function formatTooltipNumber(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const val = Object.is(n, -0) ? 0 : n;
  if (val === 0) return "0";
  const abs = Math.abs(val);
  if (abs >= 1e12 || (abs > 0 && abs < 1e-5)) {
    return val.toExponential(3);
  }
  if (Number.isInteger(val)) {
    return val.toLocaleString();
  }
  if (abs >= 1000) {
    return val.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }
  if (abs < 0.01) {
    return stripTrailingZeros(val.toPrecision(4));
  }
  return val.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

export function formatDateTick(
  ms: number,
  spanMs: number,
  granularity?: string
): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const iso = d.toISOString();
  if (granularity === "year") return iso.slice(0, 4);
  if (granularity === "month") return iso.slice(0, 7);
  if (granularity === "week" || granularity === "day") return iso.slice(0, 10);
  if (granularity === "hour") return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
  const DAY = 86_400_000;
  if (spanMs >= 365 * 4 * DAY) return iso.slice(0, 4);
  if (spanMs >= 180 * DAY) return iso.slice(0, 7);
  if (spanMs >= 2 * DAY) return iso.slice(0, 10);
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}

export function estimateTextWidth(text: string, fontSize = 10): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ("ilIj.,:;|! ".includes(ch)) units += 0.34;
    else if ("mwMW@%".includes(ch)) units += 0.86;
    else if (ch >= "A" && ch <= "Z") units += 0.68;
    else units += 0.56;
  }
  return units * fontSize;
}

export function serializeChartRequestKey(
  sourceKey: string,
  req: ChartQueryRequest
): string {
  return JSON.stringify([
    sourceKey,
    req.chartType,
    req.xCol,
    req.yCol ?? "",
    req.agg,
    req.groupCol ?? "",
    req.sort ?? "",
    req.dateGranularity ?? "",
    req.bins ?? "",
    req.limit ?? "",
  ]);
}

function isWrappableQuerySql(sql: string): boolean {
  const stripped = sql
    .replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "")
    .trimStart();
  return WRAPPABLE_QUERY_RE.test(stripped);
}

function buildSourceCteSql(
  source:
    | { kind: "table"; table: string; filters?: readonly ColumnFilter[] }
    | { kind: "query"; baseSql?: string; filters?: readonly ColumnFilter[] },
  schemaTables: readonly SchemaTable[] | undefined
): string {
  const whereSql = buildWhereClauseSql(source.filters, { dialect: "duckdb" });
  const whereClause = whereSql ? ` ${whereSql}` : "";
  if (source.kind === "table") {
    const quotedTable = quoteTableRefForDialect(
      source.table,
      schemaTables,
      "duckdb"
    );
    return `SELECT * FROM ${quotedTable}${whereClause}`;
  }
  const cleanBase = normalizeSqlForCopy(source.baseSql ?? "");
  if (!cleanBase || !isWrappableQuerySql(cleanBase)) {
    throw new Error("Charts require a table or SELECT query.");
  }
  return whereSql
    ? `SELECT * FROM (\n${cleanBase}\n) AS _q${whereClause}`
    : cleanBase;
}

function buildAggSpec(
  agg: ChartAgg,
  yCol: string | undefined,
  qY: string | null
): { expr: string; label: string; yRowFilter?: string } {
  if (agg === "count") {
    return { expr: "COUNT(*)::DOUBLE", label: "Count" };
  }
  if (!yCol || !qY) {
    throw new Error("Select a Y axis column.");
  }
  const castY = `TRY_CAST(${qY} AS DOUBLE)`;
  switch (agg) {
    case "sum":
      return { expr: `SUM(${castY})::DOUBLE`, label: `SUM(${yCol})` };
    case "avg":
      return { expr: `AVG(${castY})::DOUBLE`, label: `AVG(${yCol})` };
    case "median":
      return { expr: `MEDIAN(${castY})::DOUBLE`, label: `MEDIAN(${yCol})` };
    case "min":
      return { expr: `MIN(${castY})::DOUBLE`, label: `MIN(${yCol})` };
    case "max":
      return { expr: `MAX(${castY})::DOUBLE`, label: `MAX(${yCol})` };
    case "none":
      return {
        expr: castY,
        label: yCol,
        yRowFilter: `${castY} IS NOT NULL AND isfinite(${castY})`,
      };
  }
}

function orderExprForCategory(sort: ChartSort, xCol = "_x", yCol = "_y"): string {
  switch (sort) {
    case "value_asc":
      return `${yCol} ASC, ${xCol} ASC`;
    case "label_asc":
      return `${xCol} ASC`;
    case "value_desc":
      return `${yCol} DESC, ${xCol} ASC`;
  }
}

function formatDateBucketIso(
  ms: number,
  gran: ChartResolvedDateGranularity | "none"
): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const iso = d.toISOString();
  switch (gran) {
    case "year":
      return iso.slice(0, 4);
    case "month":
      return iso.slice(0, 7);
    case "week":
    case "day":
      return iso.slice(0, 10);
    case "hour":
      return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
    case "none":
      return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
  }
}

function resolveAutoDateGranularity(
  minMs: number,
  maxMs: number,
  distinctCount: number,
  agg: ChartAgg
): ChartResolvedDateGranularity | "none" {
  if (agg === "none" && distinctCount <= 120) {
    return "none";
  }
  const spanDays = Math.max(0, maxMs - minMs) / 86_400_000;
  if (spanDays > 365 * 8) return "year";
  if (spanDays > 180) return "month";
  if (spanDays > 45) return "week";
  if (spanDays > 2) return "day";
  return "hour";
}

function finalizeGroupOrder(names: readonly string[]): string[] {
  const ordered: string[] = [];
  let hasOther = false;
  for (const name of names) {
    if (name === "Other") {
      hasOther = true;
    } else if (!ordered.includes(name)) {
      ordered.push(name);
    }
  }
  if (hasOther) ordered.push("Other");
  return ordered;
}

function buildTopGroupsCteSql(
  groupExpr: string,
  validWhere: string | null
): string {
  const whereClause = validWhere ? `WHERE ${validWhere}` : "";
  return (
    `_top_groups AS (\n` +
    `  SELECT ${groupExpr} AS _g\n` +
    `  FROM _src\n` +
    `  ${whereClause}\n` +
    `  GROUP BY _g\n` +
    `  ORDER BY COUNT(*) DESC, _g ASC\n` +
    `  LIMIT ${CHART_MAX_SERIES}\n` +
    `)`
  );
}

function groupCaseExpr(groupExpr: string): string {
  return `CASE WHEN ${groupExpr} IN (SELECT _g FROM _top_groups) THEN ${groupExpr} ELSE 'Other' END`;
}

export async function runDuckDbChartQuery(opts: {
  runner: ChartSqlRunner;
  source:
    | {
        kind: "table";
        table: string;
        filters?: readonly ColumnFilter[];
      }
    | {
        kind: "query";
        baseSql?: string;
        filters?: readonly ColumnFilter[];
      };
  columns: readonly ColumnInfo[];
  schemaTables?: readonly SchemaTable[];
  request: ChartQueryRequest;
  isStale?: () => boolean;
}): Promise<ChartQueryResult> {
  const { runner, source, columns, schemaTables, request, isStale } = opts;
  const checkStale = () => {
    if (isStale?.()) {
      throw new Error("Chart query cancelled.");
    }
  };

  const xInfo = columns.find((c) => c.name === request.xCol);
  if (!xInfo) {
    throw new Error(`Column "${request.xCol}" is not in the active result.`);
  }
  const qX = quoteIdentForDialect(xInfo.name, "duckdb");

  const needsY =
    request.chartType !== "histogram" &&
    (request.chartType === "scatter" || request.agg !== "count");
  let yInfo: ColumnInfo | undefined;
  let qY: string | null = null;
  if (needsY) {
    if (!request.yCol) {
      throw new Error("Select a Y axis column.");
    }
    yInfo = columns.find((c) => c.name === request.yCol);
    if (!yInfo) {
      throw new Error(`Column "${request.yCol}" is not in the active result.`);
    }
    qY = quoteIdentForDialect(yInfo.name, "duckdb");
  }

  const rawGroupName =
    request.groupCol && request.groupCol !== request.xCol
      ? request.groupCol
      : undefined;
  let groupInfo: ColumnInfo | undefined;
  let qGroup: string | null = null;
  if (rawGroupName) {
    groupInfo = columns.find((c) => c.name === rawGroupName);
    if (!groupInfo) {
      throw new Error(`Column "${rawGroupName}" is not in the active result.`);
    }
    qGroup = quoteIdentForDialect(groupInfo.name, "duckdb");
  }

  const srcCteSql = buildSourceCteSql(source, schemaTables);

  if (request.chartType === "histogram") {
    return runHistogramQuery({
      runner,
      srcCteSql,
      xInfo,
      qX,
      request,
      checkStale,
    });
  }

  if (request.chartType === "scatter") {
    return runScatterQuery({
      runner,
      srcCteSql,
      xInfo,
      qX,
      yInfo: yInfo!,
      qY: qY!,
      groupInfo,
      qGroup,
      request,
      checkStale,
    });
  }

  if (request.chartType === "line") {
    return runLineQuery({
      runner,
      srcCteSql,
      xInfo,
      qX,
      yInfo,
      qY,
      groupInfo,
      qGroup,
      request,
      checkStale,
    });
  }

  return runCategoryChartQuery({
    runner,
    srcCteSql,
    xInfo,
    qX,
    yInfo,
    qY,
    groupInfo,
    qGroup,
    request,
    checkStale,
  });
}

async function runCategoryChartQuery(opts: {
  runner: ChartSqlRunner;
  srcCteSql: string;
  xInfo: ColumnInfo;
  qX: string;
  yInfo: ColumnInfo | undefined;
  qY: string | null;
  groupInfo: ColumnInfo | undefined;
  qGroup: string | null;
  request: ChartQueryRequest;
  checkStale: () => void;
}): Promise<ChartQueryResult> {
  const {
    runner,
    srcCteSql,
    xInfo,
    qX,
    yInfo,
    qY,
    groupInfo,
    qGroup,
    request,
    checkStale,
  } = opts;
  const horizontal = request.chartType === "hbar";
  const sort: ChartSort = request.sort ?? "value_desc";
  const limit = clamp(
    Math.round(request.limit ?? CHART_DEFAULT_BAR_LIMIT),
    CHART_MIN_BAR_LIMIT,
    CHART_MAX_BAR_LIMIT
  );
  const aggSpec = buildAggSpec(request.agg, yInfo?.name, qY);
  const xExpr = `COALESCE(CAST(${qX} AS VARCHAR), 'NULL')`;
  const groupExpr = qGroup ? `COALESCE(CAST(${qGroup} AS VARCHAR), 'NULL')` : null;

  if (request.agg === "none") {
    const validWhere = aggSpec.yRowFilter ?? null;
    const cteParts = [`_src AS (\n${srcCteSql}\n)`];
    if (groupExpr) {
      cteParts.push(buildTopGroupsCteSql(groupExpr, validWhere));
    }
    const seriesSelect = groupExpr
      ? `${groupCaseExpr(groupExpr)} AS _s`
      : `${escapeSqlStringLiteral(aggSpec.label)} AS _s`;
    const whereClause = validWhere ? `WHERE ${validWhere}` : "";
    const sql =
      `WITH ${cteParts.join(",\n")},\n` +
      `_rows AS (\n` +
      `  SELECT ${xExpr} AS _x, ${seriesSelect}, ${aggSpec.expr} AS _y\n` +
      `  FROM _src\n` +
      `  ${whereClause}\n` +
      `)\n` +
      `SELECT _x, _s, _y, (SELECT COUNT(*)::BIGINT FROM _rows) AS _total_cats\n` +
      `FROM _rows\n` +
      `LIMIT ${limit}`;

    checkStale();
    const res = await runner(sql, limit + 5);
    checkStale();

    const categories: string[] = [];
    const rawSeriesNames: string[] = [];
    const rowSeries: string[] = [];
    const rowValues: number[] = [];
    let totalCategories = 0;

    for (const row of res.rows) {
      const y = toFiniteNumber(row[2]);
      if (y === null) continue;
      categories.push(toLabelString(row[0]));
      const sName = toLabelString(row[1]);
      rowSeries.push(sName);
      if (!rawSeriesNames.includes(sName)) rawSeriesNames.push(sName);
      rowValues.push(y);
      totalCategories = Math.max(totalCategories, toCountInt(row[3]));
    }

    const orderedSeriesNames = groupInfo
      ? finalizeGroupOrder(rawSeriesNames)
      : [aggSpec.label];
    const series: ChartCategorySeries[] = orderedSeriesNames.map((name) => ({
      name,
      values: categories.map((_, i) =>
        rowSeries[i] === name ? rowValues[i] : null
      ),
    }));
    if (totalCategories === 0) totalCategories = categories.length;
    const omittedCategories = Math.max(0, totalCategories - categories.length);
    const note =
      omittedCategories > 0
        ? `Showing first ${categories.length.toLocaleString()} of ${totalCategories.toLocaleString()} rows`
        : undefined;

    return {
      request: { ...request, limit, sort },
      xLabel: xInfo.name,
      yLabel: aggSpec.label,
      groupLabel: groupInfo?.name,
      payload: {
        kind: "category",
        horizontal,
        categories,
        series,
        totalCategories,
        omittedCategories,
      },
      sql,
      note,
    };
  }

  if (!groupExpr) {
    const orderSql = orderExprForCategory(sort);
    const sql =
      `WITH _src AS (\n${srcCteSql}\n),\n` +
      `_agg AS (\n` +
      `  SELECT ${xExpr} AS _x, ${aggSpec.expr} AS _y\n` +
      `  FROM _src\n` +
      `  GROUP BY _x\n` +
      `  HAVING ${aggSpec.expr} IS NOT NULL AND isfinite(${aggSpec.expr})\n` +
      `)\n` +
      `SELECT _x, _y, (SELECT COUNT(*)::BIGINT FROM _agg) AS _total_cats\n` +
      `FROM _agg\n` +
      `ORDER BY ${orderSql}\n` +
      `LIMIT ${limit}`;

    checkStale();
    const res = await runner(sql, limit + 5);
    checkStale();

    const categories: string[] = [];
    const values: (number | null)[] = [];
    let totalCategories = 0;

    for (const row of res.rows) {
      const y = toFiniteNumber(row[1]);
      if (y === null) continue;
      categories.push(toLabelString(row[0]));
      values.push(y);
      totalCategories = Math.max(totalCategories, toCountInt(row[2]));
    }
    if (totalCategories === 0) totalCategories = categories.length;
    const omittedCategories = Math.max(0, totalCategories - categories.length);
    const note =
      omittedCategories > 0
        ? `Showing top ${categories.length.toLocaleString()} of ${totalCategories.toLocaleString()} categories`
        : undefined;

    return {
      request: { ...request, limit, sort },
      xLabel: xInfo.name,
      yLabel: aggSpec.label,
      payload: {
        kind: "category",
        horizontal,
        categories,
        series: categories.length > 0 ? [{ name: aggSpec.label, values }] : [],
        totalCategories,
        omittedCategories,
      },
      sql,
      note,
    };
  }

  // Grouped category chart (top 6 series + "Other", top `limit` categories)
  const orderSql = orderExprForCategory(sort, "__dv_x", "__dv_y");
  const topSeriesCte = buildTopGroupsCteSql(groupExpr, null);
  const sXExpr = `COALESCE(CAST(s.${qX} AS VARCHAR), 'NULL')`;
  const sGroupExpr = `COALESCE(CAST(s.${qGroup} AS VARCHAR), 'NULL')`;
  const sAggSpec = buildAggSpec(request.agg, yInfo?.name, qY ? `s.${qY}` : null);
  const sSeriesExpr = groupCaseExpr(sGroupExpr);
  const maxFetch = limit * (CHART_MAX_SERIES + 1) + 10;
  const sql =
    `WITH _src AS (\n${srcCteSql}\n),\n` +
    `${topSeriesCte},\n` +
    `_totals AS (\n` +
    `  SELECT ${xExpr} AS __dv_x, ${aggSpec.expr} AS __dv_y\n` +
    `  FROM _src\n` +
    `  GROUP BY __dv_x\n` +
    `  HAVING ${aggSpec.expr} IS NOT NULL AND isfinite(${aggSpec.expr})\n` +
    `),\n` +
    `_top_x AS (\n` +
    `  SELECT __dv_x, __dv_y AS __dv_sort_y, ROW_NUMBER() OVER (ORDER BY ${orderSql}) AS __dv_ord\n` +
    `  FROM _totals\n` +
    `  ORDER BY __dv_ord\n` +
    `  LIMIT ${limit}\n` +
    `)\n` +
    `SELECT t.__dv_x, ${sSeriesExpr} AS __dv_s, ${sAggSpec.expr} AS __dv_y, ` +
    `(SELECT COUNT(*)::BIGINT FROM _totals) AS __dv_total_cats, t.__dv_ord\n` +
    `FROM _src s\n` +
    `JOIN _top_x t ON ${sXExpr} = t.__dv_x\n` +
    `GROUP BY t.__dv_x, __dv_s, t.__dv_ord\n` +
    `HAVING ${sAggSpec.expr} IS NOT NULL AND isfinite(${sAggSpec.expr})\n` +
    `ORDER BY t.__dv_ord ASC, __dv_s ASC`;

  checkStale();
  const res = await runner(sql, maxFetch);
  checkStale();

  const catOrder = new Map<string, number>();
  const seriesTotals = new Map<string, number>();
  const cellMap = new Map<string, number>();
  let totalCategories = 0;

  for (const row of res.rows) {
    const y = toFiniteNumber(row[2]);
    if (y === null) continue;
    const cat = toLabelString(row[0]);
    const sName = toLabelString(row[1]);
    const ord = toCountInt(row[4]);
    if (!catOrder.has(cat) || ord < catOrder.get(cat)!) {
      catOrder.set(cat, ord);
    }
    seriesTotals.set(sName, (seriesTotals.get(sName) ?? 0) + Math.abs(y));
    cellMap.set(`${cat}\0${sName}`, y);
    totalCategories = Math.max(totalCategories, toCountInt(row[3]));
  }

  const categories = [...catOrder.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([cat]) => cat);
  const rawSeriesOrder = [...seriesTotals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([s]) => s);
  const seriesNames = finalizeGroupOrder(rawSeriesOrder);
  const series: ChartCategorySeries[] = seriesNames.map((name) => ({
    name,
    values: categories.map((cat) => cellMap.get(`${cat}\0${name}`) ?? null),
  }));

  if (totalCategories === 0) totalCategories = categories.length;
  const omittedCategories = Math.max(0, totalCategories - categories.length);
  const noteParts: string[] = [];
  if (omittedCategories > 0) {
    noteParts.push(
      `Showing top ${categories.length.toLocaleString()} of ${totalCategories.toLocaleString()} categories`
    );
  }
  if (seriesNames.includes("Other")) {
    noteParts.push(`Top ${CHART_MAX_SERIES} series shown + Other`);
  }

  return {
    request: { ...request, limit, sort },
    xLabel: xInfo.name,
    yLabel: aggSpec.label,
    groupLabel: groupInfo?.name,
    payload: {
      kind: "category",
      horizontal,
      categories,
      series,
      totalCategories,
      omittedCategories,
    },
    sql,
    note: noteParts.length > 0 ? noteParts.join(" · ") : undefined,
  };
}

async function runLineQuery(opts: {
  runner: ChartSqlRunner;
  srcCteSql: string;
  xInfo: ColumnInfo;
  qX: string;
  yInfo: ColumnInfo | undefined;
  qY: string | null;
  groupInfo: ColumnInfo | undefined;
  qGroup: string | null;
  request: ChartQueryRequest;
  checkStale: () => void;
}): Promise<ChartQueryResult> {
  const {
    runner,
    srcCteSql,
    xInfo,
    qX,
    yInfo,
    qY,
    groupInfo,
    qGroup,
    request,
    checkStale,
  } = opts;
  const aggSpec = buildAggSpec(request.agg, yInfo?.name, qY);
  const isDate = isBucketableDateColumnType(xInfo.type);
  const isNumeric = !isDate && getColumnTypeFamily(xInfo.type) === "number";
  const xScale: "numeric" | "date" | "category" = isDate
    ? "date"
    : isNumeric
      ? "numeric"
      : "category";

  let resolvedGran: ChartResolvedDateGranularity | "none" | undefined;
  let xNumExpr: string;
  let xLabelExpr: string;
  let xValidFilter: string | null = null;
  let xGroupExpr: string;

  if (isDate) {
    const requestedGran = request.dateGranularity ?? "auto";
    if (!VALID_DATE_GRANULARITIES.has(requestedGran)) {
      throw new Error(
        `Invalid dateGranularity '${String(requestedGran)}'. Expected one of: auto, none, year, month, week, day, hour.`
      );
    }
    if (requestedGran === "auto") {
      const rangeSql =
        `WITH _src AS (\n${srcCteSql}\n)\n` +
        `SELECT MIN(EPOCH_MS(CAST(${qX} AS TIMESTAMP)))::DOUBLE AS _min_ms, ` +
        `MAX(EPOCH_MS(CAST(${qX} AS TIMESTAMP)))::DOUBLE AS _max_ms, ` +
        `COUNT(DISTINCT ${qX})::BIGINT AS _distinct\n` +
        `FROM _src WHERE ${qX} IS NOT NULL`;
      checkStale();
      const rangeRes = await runner(rangeSql, 1);
      checkStale();
      const minMs = toFiniteNumber(rangeRes.rows[0]?.[0]);
      const maxMs = toFiniteNumber(rangeRes.rows[0]?.[1]);
      const distinct = toCountInt(rangeRes.rows[0]?.[2]);
      if (minMs !== null && maxMs !== null) {
        resolvedGran = resolveAutoDateGranularity(
          minMs,
          maxMs,
          distinct,
          request.agg
        );
      } else {
        resolvedGran = "day";
      }
    } else {
      resolvedGran = requestedGran;
    }
    const tsExpr = `CAST(${qX} AS TIMESTAMP)`;
    const bucketExpr =
      resolvedGran === "none" ? tsExpr : `DATE_TRUNC('${resolvedGran}', ${tsExpr})`;
    xNumExpr = `EPOCH_MS(${bucketExpr})::DOUBLE`;
    xLabelExpr = `CAST(${bucketExpr} AS VARCHAR)`;
    xGroupExpr = bucketExpr;
    xValidFilter = `${qX} IS NOT NULL AND isfinite(EPOCH_MS(${tsExpr})::DOUBLE)`;
  } else if (isNumeric) {
    const castX = `TRY_CAST(${qX} AS DOUBLE)`;
    xNumExpr = castX;
    xLabelExpr = `CAST(${castX} AS VARCHAR)`;
    xGroupExpr = castX;
    xValidFilter = `${castX} IS NOT NULL AND isfinite(${castX})`;
  } else {
    const catX = `COALESCE(CAST(${qX} AS VARCHAR), 'NULL')`;
    xNumExpr = "NULL";
    xLabelExpr = catX;
    xGroupExpr = catX;
    xValidFilter = null;
  }

  const groupExpr = qGroup ? `COALESCE(CAST(${qGroup} AS VARCHAR), 'NULL')` : null;
  const filters: string[] = [];
  if (xValidFilter) filters.push(xValidFilter);
  if (aggSpec.yRowFilter) filters.push(aggSpec.yRowFilter);
  const validWhere = filters.length > 0 ? filters.join(" AND ") : null;
  const whereClause = validWhere ? `WHERE ${validWhere}` : "";
  const fetchLimit = CHART_MAX_LINE_POINTS + 1;

  const cteParts = [`_src AS (\n${srcCteSql}\n)`];
  if (groupExpr) {
    cteParts.push(buildTopGroupsCteSql(groupExpr, validWhere));
  }

  let sql: string;
  if (request.agg === "none") {
    const seriesSelect = groupExpr
      ? `${groupCaseExpr(groupExpr)} AS _s`
      : `${escapeSqlStringLiteral(aggSpec.label)} AS _s`;
    const orderBy = isDate || isNumeric ? "_x_num ASC" : "_rn ASC";
    if (!groupExpr || isDate || isNumeric) {
      sql =
        `WITH ${cteParts.join(",\n")},\n` +
        `_base AS (\n` +
        `  SELECT ${xNumExpr} AS _x_num, ${xLabelExpr} AS _x_label, ${seriesSelect}, ${aggSpec.expr} AS _y, ROW_NUMBER() OVER () AS _rn\n` +
        `  FROM _src\n` +
        `  ${whereClause}\n` +
        `)\n` +
        `SELECT _x_num, _x_label, _s, _y FROM _base\n` +
        `ORDER BY ${orderBy}\n` +
        `LIMIT ${groupExpr ? fetchLimit * (CHART_MAX_SERIES + 1) : fetchLimit}`;
    } else {
      sql =
        `WITH ${cteParts.join(",\n")},\n` +
        `_base AS (\n` +
        `  SELECT ${xLabelExpr} AS _x_label, ${seriesSelect}, ${aggSpec.expr} AS _y, ROW_NUMBER() OVER () AS _rn\n` +
        `  FROM _src\n` +
        `  ${whereClause}\n` +
        `)\n` +
        `SELECT NULL AS _x_num, _x_label, _s, _y FROM _base\n` +
        `ORDER BY _rn ASC\n` +
        `LIMIT ${fetchLimit * (CHART_MAX_SERIES + 1)}`;
    }
  } else if (!groupExpr) {
    sql =
      `WITH ${cteParts.join(",\n")},\n` +
      `_agg AS (\n` +
      `  SELECT ${xNumExpr} AS _x_num, ${xLabelExpr} AS _x_label, ${aggSpec.expr} AS _y\n` +
      `  FROM _src\n` +
      `  ${whereClause}\n` +
      `  GROUP BY ${xGroupExpr}\n` +
      `  HAVING ${aggSpec.expr} IS NOT NULL AND isfinite(${aggSpec.expr})\n` +
      `)\n` +
      `SELECT _x_num, _x_label, ${escapeSqlStringLiteral(aggSpec.label)} AS _s, _y\n` +
      `FROM _agg\n` +
      `ORDER BY ${xScale === "category" ? "_x_label ASC" : "_x_num ASC"}\n` +
      `LIMIT ${fetchLimit}`;
  } else {
    const seriesExpr = groupCaseExpr(groupExpr);
    sql =
      `WITH ${cteParts.join(",\n")},\n` +
      `_top_x AS (\n` +
      `  SELECT ${xGroupExpr} AS _xg, ${xNumExpr} AS _x_num, ${xLabelExpr} AS _x_label\n` +
      `  FROM _src\n` +
      `  ${whereClause}\n` +
      `  GROUP BY ${xGroupExpr}\n` +
      `  ORDER BY ${xScale === "category" ? "_x_label ASC" : "_x_num ASC"}\n` +
      `  LIMIT ${fetchLimit}\n` +
      `)\n` +
      `SELECT ${xNumExpr} AS _x_num, ${xLabelExpr} AS _x_label, ${seriesExpr} AS _s, ${aggSpec.expr} AS _y\n` +
      `FROM _src\n` +
      `${whereClause ? `${whereClause} AND ` : "WHERE "}${xGroupExpr} IN (SELECT _xg FROM _top_x)\n` +
      `GROUP BY ${xGroupExpr}, _s\n` +
      `HAVING ${aggSpec.expr} IS NOT NULL AND isfinite(${aggSpec.expr})\n` +
      `ORDER BY ${xScale === "category" ? "_x_label ASC" : "_x_num ASC"}, _s ASC`;
  }

  checkStale();
  const maxRows = groupExpr
    ? fetchLimit * (CHART_MAX_SERIES + 1) + 10
    : fetchLimit + 5;
  const res = await runner(sql, maxRows);
  checkStale();

  const distinctXKeys: string[] = [];
  const xKeySet = new Set<string>();
  const xKeyToPos = new Map<string, number>();
  const seriesMap = new Map<string, ChartLinePoint[]>();
  const seriesOrder: string[] = [];

  for (const row of res.rows) {
    const y = toFiniteNumber(row[3]);
    if (y === null) continue;
    const xRawNum = toFiniteNumber(row[0]);
    const rawLabel = toLabelString(row[1]);
    const xLabel =
      xScale === "date" && xRawNum !== null
        ? formatDateBucketIso(xRawNum, resolvedGran ?? "day")
        : rawLabel;
    const xKey = xScale === "category" ? xLabel : String(xRawNum ?? xLabel);

    if (!xKeySet.has(xKey)) {
      if (distinctXKeys.length >= CHART_MAX_LINE_POINTS) {
        continue;
      }
      xKeySet.add(xKey);
      xKeyToPos.set(xKey, distinctXKeys.length);
      distinctXKeys.push(xKey);
    }

    const xVal =
      xScale === "category" ? (xKeyToPos.get(xKey) ?? 0) : (xRawNum ?? 0);
    const sName = toLabelString(row[2]);
    let pts = seriesMap.get(sName);
    if (!pts) {
      pts = [];
      seriesMap.set(sName, pts);
      seriesOrder.push(sName);
    }
    pts.push({ x: xVal, xLabel, y });
  }

  const sawExtraX = (() => {
    const allX = new Set<string>();
    for (const row of res.rows) {
      const y = toFiniteNumber(row[3]);
      if (y === null) continue;
      const xRawNum = toFiniteNumber(row[0]);
      const rawLabel = toLabelString(row[1]);
      const xLabel =
        xScale === "date" && xRawNum !== null
          ? formatDateBucketIso(xRawNum, resolvedGran ?? "day")
          : rawLabel;
      const xKey = xScale === "category" ? xLabel : String(xRawNum ?? xLabel);
      allX.add(xKey);
      if (allX.size > CHART_MAX_LINE_POINTS) return true;
    }
    return false;
  })();

  const orderedSeries = groupInfo
    ? finalizeGroupOrder(seriesOrder)
    : seriesOrder;
  const series: ChartLineSeries[] = orderedSeries.map((name) => ({
    name,
    points: seriesMap.get(name) ?? [],
  }));

  const noteParts: string[] = [];
  if (sawExtraX) {
    noteParts.push(
      `Showing first ${CHART_MAX_LINE_POINTS.toLocaleString()} X points`
    );
  }
  if (orderedSeries.includes("Other")) {
    noteParts.push(`Top ${CHART_MAX_SERIES} series shown + Other`);
  }

  return {
    request: {
      ...request,
      dateGranularity: isDate ? (request.dateGranularity ?? "auto") : undefined,
    },
    xLabel: xInfo.name,
    yLabel: aggSpec.label,
    groupLabel: groupInfo?.name,
    payload: {
      kind: "line",
      xScale,
      dateGranularity:
        isDate && resolvedGran && resolvedGran !== "none"
          ? resolvedGran
          : undefined,
      series,
      truncatedPoints: sawExtraX,
    },
    sql,
    note: noteParts.length > 0 ? noteParts.join(" · ") : undefined,
  };
}

async function runHistogramQuery(opts: {
  runner: ChartSqlRunner;
  srcCteSql: string;
  xInfo: ColumnInfo;
  qX: string;
  request: ChartQueryRequest;
  checkStale: () => void;
}): Promise<ChartQueryResult> {
  const { runner, srcCteSql, xInfo, qX, request, checkStale } = opts;
  const isDate = isBucketableDateColumnType(xInfo.type);
  const isNumeric = !isDate && getColumnTypeFamily(xInfo.type) === "number";
  if (!isNumeric && !isDate) {
    throw new Error(
      "Histogram requires a numeric or date/timestamp column — try Bar with Count for text/categorical columns."
    );
  }

  const valExpr = isDate
    ? `EPOCH_MS(CAST(${qX} AS TIMESTAMP))::DOUBLE`
    : `TRY_CAST(${qX} AS DOUBLE)`;
  const validExpr = `${valExpr} IS NOT NULL AND isfinite(${valExpr})`;

  const statsSql =
    `WITH _src AS (\n${srcCteSql}\n)\n` +
    `SELECT COUNT(*)::BIGINT AS _total, ` +
    `COUNT(*) FILTER (WHERE ${validExpr})::BIGINT AS _non_null, ` +
    `MIN(${valExpr}) FILTER (WHERE ${validExpr})::DOUBLE AS _min, ` +
    `MAX(${valExpr}) FILTER (WHERE ${validExpr})::DOUBLE AS _max\n` +
    `FROM _src`;

  checkStale();
  const statsRes = await runner(statsSql, 1);
  checkStale();
  const statsRow = statsRes.rows[0] ?? [];
  const totalRows = toCountInt(statsRow[0]);
  const nonNullCount = toCountInt(statsRow[1]);
  const nullCount = Math.max(0, totalRows - nonNullCount);
  const minVal = toFiniteNumber(statsRow[2]);
  const maxVal = toFiniteNumber(statsRow[3]);

  if (nonNullCount === 0 || minVal === null || maxVal === null) {
    return {
      request,
      xLabel: xInfo.name,
      yLabel: "Count",
      payload: {
        kind: "histogram",
        axisKind: isDate ? "date" : "numeric",
        bins: [],
        nonNullCount: 0,
        nullCount,
        minLabel: "—",
        maxLabel: "—",
      },
      sql: statsSql,
      note:
        nullCount > 0
          ? `All ${nullCount.toLocaleString()} rows are NULL/non-numeric`
          : "No rows to visualize",
    };
  }

  const includeTime = isDate && maxVal - minVal < 86_400_000 * 3;
  const formatBound = (v: number) =>
    isDate ? formatDateBucketLabel(v, includeTime) : formatAxisNumber(v);

  if (minVal === maxVal) {
    const label = formatBound(minVal);
    return {
      request,
      xLabel: xInfo.name,
      yLabel: "Count",
      payload: {
        kind: "histogram",
        axisKind: isDate ? "date" : "numeric",
        bins: [
          {
            low: minVal,
            high: maxVal,
            count: nonNullCount,
            lowLabel: label,
            highLabel: label,
          },
        ],
        nonNullCount,
        nullCount,
        minLabel: label,
        maxLabel: label,
      },
      sql: statsSql,
      note:
        nullCount > 0
          ? `All non-null values equal ${label} · ${nullCount.toLocaleString()} NULL/non-numeric skipped`
          : `All values equal ${label}`,
    };
  }

  let binCount = clamp(
    Math.round(request.bins ?? CHART_DEFAULT_HIST_BINS),
    CHART_MIN_HIST_BINS,
    CHART_MAX_HIST_BINS
  );
  if (!isDate && INTEGER_TYPE_RE.test(xInfo.type)) {
    const intSpan = Math.round(maxVal - minVal) + 1;
    if (intSpan >= 1 && intSpan < binCount) {
      binCount = intSpan;
    }
  }

  const step = (maxVal - minVal) / binCount;
  const histSql =
    `WITH _src AS (\n${srcCteSql}\n),\n` +
    `_vals AS (\n` +
    `  SELECT ${valExpr} AS _v FROM _src WHERE ${validExpr}\n` +
    `)\n` +
    `SELECT LEAST(${binCount - 1}, GREATEST(0, FLOOR((_v - (${minVal})) / (${step}))::INTEGER)) AS _bin, ` +
    `COUNT(*)::BIGINT AS _cnt\n` +
    `FROM _vals\n` +
    `GROUP BY _bin\n` +
    `ORDER BY _bin ASC`;

  checkStale();
  const histRes = await runner(histSql, binCount + 5);
  checkStale();

  const counts = new Array<number>(binCount).fill(0);
  for (const row of histRes.rows) {
    const idx = toCountInt(row[0]);
    if (idx >= 0 && idx < binCount) {
      counts[idx] = toCountInt(row[1]);
    }
  }

  const bins: ChartHistogramBin[] = counts.map((count, i) => {
    const low = cleanZeroAndFloat(minVal + i * step);
    const high =
      i === binCount - 1
        ? cleanZeroAndFloat(maxVal)
        : cleanZeroAndFloat(minVal + (i + 1) * step);
    return {
      low,
      high,
      count,
      lowLabel: isDate
        ? formatDateBucketLabel(low, includeTime)
        : formatAxisNumber(low, step),
      highLabel: isDate
        ? formatDateBucketLabel(high, includeTime)
        : formatAxisNumber(high, step),
    };
  });

  const noteParts: string[] = [
    `${nonNullCount.toLocaleString()} values across ${binCount} bin${binCount === 1 ? "" : "s"}`,
  ];
  if (nullCount > 0) {
    noteParts.push(`${nullCount.toLocaleString()} NULL/non-numeric skipped`);
  }

  return {
    request: { ...request, bins: binCount },
    xLabel: xInfo.name,
    yLabel: "Count",
    payload: {
      kind: "histogram",
      axisKind: isDate ? "date" : "numeric",
      bins,
      nonNullCount,
      nullCount,
      minLabel: formatBound(minVal),
      maxLabel: formatBound(maxVal),
    },
    sql: histSql,
    note: noteParts.join(" · "),
  };
}

async function runScatterQuery(opts: {
  runner: ChartSqlRunner;
  srcCteSql: string;
  xInfo: ColumnInfo;
  qX: string;
  yInfo: ColumnInfo;
  qY: string;
  groupInfo: ColumnInfo | undefined;
  qGroup: string | null;
  request: ChartQueryRequest;
  checkStale: () => void;
}): Promise<ChartQueryResult> {
  const {
    runner,
    srcCteSql,
    xInfo,
    qX,
    yInfo,
    qY,
    groupInfo,
    qGroup,
    request,
    checkStale,
  } = opts;
  const xExpr = `TRY_CAST(${qX} AS DOUBLE)`;
  const yExpr = `TRY_CAST(${qY} AS DOUBLE)`;
  const validWhere =
    `${xExpr} IS NOT NULL AND isfinite(${xExpr}) AND ${yExpr} IS NOT NULL AND isfinite(${yExpr})`;
  const groupExpr = qGroup ? `COALESCE(CAST(${qGroup} AS VARCHAR), 'NULL')` : null;

  const countSql =
    `WITH _src AS (\n${srcCteSql}\n)\n` +
    `SELECT COUNT(*)::BIGINT AS _cnt FROM _src WHERE ${validWhere}`;
  checkStale();
  const countRes = await runner(countSql, 1);
  checkStale();
  const totalPairs = toCountInt(countRes.rows[0]?.[0]);

  if (totalPairs === 0) {
    return {
      request,
      xLabel: xInfo.name,
      yLabel: yInfo.name,
      groupLabel: groupInfo?.name,
      payload: {
        kind: "scatter",
        series: [],
        totalPairs: 0,
        sampled: false,
      },
      sql: countSql,
      note: `No numeric (X, Y) pairs in "${xInfo.name}" & "${yInfo.name}"`,
    };
  }

  const sampled = totalPairs > CHART_SCATTER_MAX_POINTS;
  const cteParts = [`_src AS (\n${srcCteSql}\n)`];
  if (groupExpr) {
    cteParts.push(buildTopGroupsCteSql(groupExpr, validWhere));
  }
  const seriesSelect = groupExpr
    ? `${groupCaseExpr(groupExpr)} AS _s`
    : `${escapeSqlStringLiteral(yInfo.name)} AS _s`;
  cteParts.push(
    `_valid AS (\n` +
      `  SELECT ${xExpr} AS _x, ${yExpr} AS _y, ${seriesSelect}\n` +
      `  FROM _src\n` +
      `  WHERE ${validWhere}\n` +
      `)`
  );
  const sampleClause = sampled
    ? `\nUSING SAMPLE reservoir(${CHART_SCATTER_MAX_POINTS} ROWS) REPEATABLE (42)`
    : "";
  const sql =
    `WITH ${cteParts.join(",\n")}\n` +
    `SELECT _x, _y, _s FROM _valid${sampleClause}`;

  checkStale();
  const res = await runner(sql, CHART_SCATTER_MAX_POINTS + 10);
  checkStale();

  const seriesMap = new Map<string, ChartScatterPoint[]>();
  const seriesOrder: string[] = [];
  let returned = 0;

  for (const row of res.rows) {
    const x = toFiniteNumber(row[0]);
    const y = toFiniteNumber(row[1]);
    if (x === null || y === null) continue;
    returned++;
    const sName = toLabelString(row[2]);
    let pts = seriesMap.get(sName);
    if (!pts) {
      pts = [];
      seriesMap.set(sName, pts);
      seriesOrder.push(sName);
    }
    pts.push({ x, y });
  }

  const orderedSeries = groupInfo
    ? finalizeGroupOrder(seriesOrder)
    : seriesOrder;
  const series: ChartScatterSeries[] = orderedSeries.map((name) => ({
    name,
    points: seriesMap.get(name) ?? [],
  }));

  const noteParts: string[] = [];
  if (sampled) {
    noteParts.push(
      `Sampled ${returned.toLocaleString()} of ${totalPairs.toLocaleString()} points`
    );
  }
  if (orderedSeries.includes("Other")) {
    noteParts.push(`Top ${CHART_MAX_SERIES} series shown + Other`);
  }

  return {
    request,
    xLabel: xInfo.name,
    yLabel: yInfo.name,
    groupLabel: groupInfo?.name,
    payload: {
      kind: "scatter",
      series,
      totalPairs,
      sampled,
    },
    sql,
    note: noteParts.length > 0 ? noteParts.join(" · ") : undefined,
  };
}
