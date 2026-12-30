import type { IDataProvider } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormatSpecs";
import {
  SPARKLINE_BINS,
  SPARKLINE_LOW_CARD_MAX,
  SPARKLINE_TOP_VALUES_LIMIT,
  buildWhereClauseSql,
  getColumnTypeFamily,
  isBucketableDateColumnType,
  quoteIdentForDialect,
  type ColumnFilter,
  type ColumnInfo,
  type ColumnSparklineData,
  type ColumnSparklineTopValue,
  type SchemaTable,
  type SparklineScanMode,
} from "./shared/types";

const CHUNK_SIZE = 12;
const SAMPLE_THRESHOLD_EXACT = 100_000;
const SAMPLE_THRESHOLD_ESTIMATED = 50_000;
const EXACT_DISTINCT_THRESHOLD = 200_000;
const SAMPLE_ROWS = 50_000;
const MAX_HIST_COLS_PER_CHUNK = 8;

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toCountInt(val: unknown): number {
  const n = toFiniteNumber(val);
  return n === null ? 0 : Math.max(0, Math.round(n));
}

function toStringOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return String(val);
}

interface Pass1ColMeta {
  col: ColumnInfo;
  qCol: string;
  typeFamily: ReturnType<typeof getColumnTypeFamily>;
  bucketableDate: boolean;
  includeDistinct: boolean;
  nonNullCount: number;
  distinctCount: number | null;
  distinctEstimated: boolean;
  minNum: number | null;
  maxNum: number | null;
  minStr: string | null;
  maxStr: string | null;
  bins?: number[];
  topValues?: ColumnSparklineTopValue[];
}

export async function computeTableColumnSparklines(opts: {
  provider: IDataProvider;
  table: string;
  columns: readonly ColumnInfo[];
  schemaTables?: readonly SchemaTable[];
  filters?: readonly ColumnFilter[];
  totalRows?: number;
  totalRowsEstimated?: boolean;
  mode?: SparklineScanMode;
  isStale?: () => boolean;
  onBatch?: (batch: ColumnSparklineData[]) => void | Promise<void>;
}): Promise<ColumnSparklineData[]> {
  const {
    provider,
    table,
    columns,
    schemaTables,
    filters,
    totalRows: knownTotalRows,
    totalRowsEstimated,
    mode = "auto",
    isStale,
    onBatch,
  } = opts;

  if (columns.length === 0 || isStale?.()) {
    return [];
  }

  const quotedTable = quoteTableRef(table, schemaTables);
  const whereSql = buildWhereClauseSql(filters, { dialect: "duckdb" });
  const wherePart = whereSql ? ` ${whereSql}` : "";
  const hasFilters = Boolean(filters && filters.length > 0);
  const baseScope: ColumnSparklineData["scope"] = hasFilters
    ? "filtered_table"
    : "table";

  let useSampling =
    mode === "full"
      ? false
      : mode === "sampled"
        ? true
        : (knownTotalRows !== undefined && knownTotalRows > SAMPLE_THRESHOLD_EXACT) ||
          (Boolean(totalRowsEstimated) &&
            knownTotalRows !== undefined &&
            knownTotalRows > SAMPLE_THRESHOLD_ESTIMATED);

  let useExactDistinct =
    useSampling ||
    mode === "full" ||
    (knownTotalRows !== undefined &&
      knownTotalRows >= 0 &&
      knownTotalRows <= EXACT_DISTINCT_THRESHOLD);

  let activeFrom = useSampling
    ? `(SELECT * FROM (SELECT * FROM ${quotedTable}${wherePart}) USING SAMPLE reservoir(${SAMPLE_ROWS} ROWS) REPEATABLE (42)) AS _dv_s`
    : `${quotedTable}${wherePart}`;
  let activeScope: ColumnSparklineData["scope"] = useSampling
    ? "sampled"
    : baseScope;

  const allResults: ColumnSparklineData[] = [];

  for (let offset = 0; offset < columns.length; offset += CHUNK_SIZE) {
    if (isStale?.()) break;
    const chunk = columns.slice(offset, offset + CHUNK_SIZE);
    const metas: Pass1ColMeta[] = chunk.map((col) => {
      const typeFamily = getColumnTypeFamily(col.type);
      return {
        col,
        qCol: quoteIdentForDialect(col.name, "duckdb"),
        typeFamily,
        bucketableDate:
          typeFamily === "date" && isBucketableDateColumnType(col.type),
        includeDistinct: typeFamily !== "complex",
        nonNullCount: 0,
        distinctCount: null,
        distinctEstimated: false,
        minNum: null,
        maxNum: null,
        minStr: null,
        maxStr: null,
      };
    });

    const selectCols: string[] = [`COUNT(*)::BIGINT AS _total`];
    const colOffsets: {
      nnIdx: number;
      distIdx: number;
      minIdx: number;
      maxIdx: number;
      minStrIdx: number;
      maxStrIdx: number;
    }[] = [];

    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      const nnIdx = selectCols.length;
      selectCols.push(`COUNT(${m.qCol})::BIGINT AS _nn${i}`);

      let distIdx = -1;
      if (m.includeDistinct) {
        distIdx = selectCols.length;
        selectCols.push(
          useExactDistinct
            ? `COUNT(DISTINCT ${m.qCol})::BIGINT AS _d${i}`
            : `APPROX_COUNT_DISTINCT(${m.qCol})::BIGINT AS _d${i}`
        );
      }

      let minIdx = -1;
      let maxIdx = -1;
      let minStrIdx = -1;
      let maxStrIdx = -1;
      if (m.typeFamily === "number") {
        minIdx = selectCols.length;
        selectCols.push(`MIN(${m.qCol})::DOUBLE AS _min${i}`);
        maxIdx = selectCols.length;
        selectCols.push(`MAX(${m.qCol})::DOUBLE AS _max${i}`);
        minStrIdx = selectCols.length;
        selectCols.push(`CAST(MIN(${m.qCol}) AS VARCHAR) AS _mins${i}`);
        maxStrIdx = selectCols.length;
        selectCols.push(`CAST(MAX(${m.qCol}) AS VARCHAR) AS _maxs${i}`);
      } else if (m.bucketableDate) {
        minIdx = selectCols.length;
        selectCols.push(
          `EPOCH_MS(MIN(${m.qCol})::TIMESTAMP)::DOUBLE AS _min${i}`
        );
        maxIdx = selectCols.length;
        selectCols.push(
          `EPOCH_MS(MAX(${m.qCol})::TIMESTAMP)::DOUBLE AS _max${i}`
        );
        minStrIdx = selectCols.length;
        selectCols.push(`CAST(MIN(${m.qCol}) AS VARCHAR) AS _mins${i}`);
        maxStrIdx = selectCols.length;
        selectCols.push(`CAST(MAX(${m.qCol}) AS VARCHAR) AS _maxs${i}`);
      }

      colOffsets.push({ nnIdx, distIdx, minIdx, maxIdx, minStrIdx, maxStrIdx });
    }

    let sampleTotal = 0;
    let pass1Row: unknown[] | undefined;

    const runPass1 = async (fromSql: string): Promise<unknown[] | undefined> => {
      const res = await provider.runQuery(
        `SELECT ${selectCols.join(", ")} FROM ${fromSql}`,
        1
      );
      return res.rows[0];
    };

    try {
      pass1Row = await runPass1(activeFrom);
    } catch {
      if (isStale?.()) break;
      if (useSampling && offset === 0) {
        useSampling = false;
        useExactDistinct =
          mode === "full" ||
          (knownTotalRows !== undefined &&
            knownTotalRows >= 0 &&
            knownTotalRows <= EXACT_DISTINCT_THRESHOLD);
        activeFrom = `${quotedTable}${wherePart}`;
        activeScope = baseScope;
        try {
          pass1Row = await runPass1(activeFrom);
        } catch {
          if (isStale?.()) break;
          pass1Row = undefined;
        }
      }
      if (!pass1Row) {
        if (isStale?.()) break;
        try {
          const minCols = [
            `COUNT(*)::BIGINT AS _total`,
            ...metas.map((m, i) => `COUNT(${m.qCol})::BIGINT AS _nn${i}`),
          ];
          const fbRes = await provider.runQuery(
            `SELECT ${minCols.join(", ")} FROM ${activeFrom}`,
            1
          );
          const fbRow = fbRes.rows[0];
          if (fbRow) {
            sampleTotal = toCountInt(fbRow[0]);
            for (let i = 0; i < metas.length; i++) {
              metas[i].nonNullCount = toCountInt(fbRow[1 + i]);
            }
          }
        } catch {
          if (isStale?.()) break;
          continue;
        }
      }
    }

    if (isStale?.()) break;

    if (pass1Row) {
      sampleTotal = toCountInt(pass1Row[0]);
      for (let i = 0; i < metas.length; i++) {
        const m = metas[i];
        const off = colOffsets[i];
        m.nonNullCount = toCountInt(pass1Row[off.nnIdx]);
        if (off.distIdx >= 0 && pass1Row[off.distIdx] !== undefined) {
          m.distinctCount = toCountInt(pass1Row[off.distIdx]);
          m.distinctEstimated = !useExactDistinct;
        }
        if (off.minIdx >= 0 && off.maxIdx >= 0) {
          m.minNum = toFiniteNumber(pass1Row[off.minIdx]);
          m.maxNum = toFiniteNumber(pass1Row[off.maxIdx]);
        }
        if (off.minStrIdx >= 0) {
          m.minStr = toStringOrNull(pass1Row[off.minStrIdx]);
        }
        if (off.maxStrIdx >= 0) {
          m.maxStr = toStringOrNull(pass1Row[off.maxStrIdx]);
        }
      }
    }

    // Pass 2: batched histograms in sub-batches of MAX_HIST_COLS_PER_CHUNK.
    const histEligible = metas.filter(
      (m) =>
        (m.typeFamily === "number" || m.bucketableDate) &&
        m.nonNullCount > 0 &&
        m.minNum !== null &&
        m.maxNum !== null &&
        m.minNum < m.maxNum
    );

    for (
      let hOff = 0;
      hOff < histEligible.length && !isStale?.();
      hOff += MAX_HIST_COLS_PER_CHUNK
    ) {
      const hBatch = histEligible.slice(hOff, hOff + MAX_HIST_COLS_PER_CHUNK);
      const binExprs: string[] = [];
      for (let h = 0; h < hBatch.length; h++) {
        const m = hBatch[h];
        const minN = m.minNum!;
        const maxN = m.maxNum!;
        const step = (maxN - minN) / SPARKLINE_BINS;
        const valExpr = m.bucketableDate
          ? `EPOCH_MS(${m.qCol}::TIMESTAMP)::DOUBLE`
          : `${m.qCol}::DOUBLE`;
        for (let b = 0; b < SPARKLINE_BINS; b++) {
          const lo = minN + b * step;
          const hi = b === SPARKLINE_BINS - 1 ? maxN : minN + (b + 1) * step;
          const upperOp = b === SPARKLINE_BINS - 1 ? "<=" : "<";
          binExprs.push(
            `COUNT(*) FILTER (WHERE ${valExpr} >= ${lo} AND ${valExpr} ${upperOp} ${hi})::BIGINT AS _h${h}_${b}`
          );
        }
      }
      try {
        const histRes = await provider.runQuery(
          `SELECT ${binExprs.join(", ")} FROM ${activeFrom}`,
          1
        );
        if (!isStale?.() && histRes.rows[0]) {
          const row = histRes.rows[0];
          for (let h = 0; h < hBatch.length; h++) {
            const bins = new Array<number>(SPARKLINE_BINS);
            const base = h * SPARKLINE_BINS;
            for (let b = 0; b < SPARKLINE_BINS; b++) {
              bins[b] = toCountInt(row[base + b]);
            }
            hBatch[h].bins = bins;
          }
        }
      } catch {
        /* keep core stats even if batched histogram fails */
      }
    }

    // Pass 3: batched UNION ALL top values for bool and low-cardinality text columns.
    const topEligibleIndices: number[] = [];
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      if (m.nonNullCount === 0) continue;
      if (
        m.typeFamily === "bool" ||
        (m.typeFamily === "text" &&
          m.distinctCount !== null &&
          m.distinctCount > 0 &&
          m.distinctCount <= SPARKLINE_LOW_CARD_MAX)
      ) {
        topEligibleIndices.push(i);
      }
    }

    if (topEligibleIndices.length > 0 && !isStale?.()) {
      const unions = topEligibleIndices.map((metaIdx) => {
        const m = metas[metaIdx];
        const nullGuard =
          useSampling || !hasFilters
            ? `WHERE ${m.qCol} IS NOT NULL`
            : `AND ${m.qCol} IS NOT NULL`;
        return `(SELECT ${metaIdx} AS _ci, CAST(${m.qCol} AS VARCHAR) AS _val, COUNT(*)::BIGINT AS _cnt FROM ${activeFrom} ${nullGuard} GROUP BY 1, 2 ORDER BY _cnt DESC, _val ASC LIMIT ${SPARKLINE_TOP_VALUES_LIMIT})`;
      });
      try {
        const topRes = await provider.runQuery(
          unions.join(" UNION ALL "),
          topEligibleIndices.length * SPARKLINE_TOP_VALUES_LIMIT
        );
        if (!isStale?.()) {
          const grouped = new Map<number, ColumnSparklineTopValue[]>();
          for (const row of topRes.rows) {
            const ci = toFiniteNumber(row[0]);
            if (ci === null) continue;
            const idx = Math.round(ci);
            const value =
              row[1] === null || row[1] === undefined ? "" : String(row[1]);
            const count = toCountInt(row[2]);
            let arr = grouped.get(idx);
            if (!arr) {
              arr = [];
              grouped.set(idx, arr);
            }
            arr.push({
              value,
              count,
              pct: sampleTotal > 0 ? (count / sampleTotal) * 100 : 0,
            });
          }
          for (const [idx, arr] of grouped) {
            arr.sort((a, b) => {
              if (b.count !== a.count) return b.count - a.count;
              return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
            });
            metas[idx].topValues = arr.slice(0, SPARKLINE_TOP_VALUES_LIMIT);
          }
        }
      } catch {
        /* keep core stats even if top-values query fails */
      }
    }

    if (isStale?.()) break;

    const batch: ColumnSparklineData[] = metas.map((m) => ({
      column: m.col.name,
      typeFamily: m.typeFamily,
      scope: activeScope,
      totalRows: sampleTotal,
      nonNullCount: m.nonNullCount,
      nullCount: Math.max(0, sampleTotal - m.nonNullCount),
      distinctCount: m.distinctCount,
      ...(m.distinctEstimated ? { distinctEstimated: true } : {}),
      ...(m.minStr !== null ? { min: m.minStr } : {}),
      ...(m.maxStr !== null ? { max: m.maxStr } : {}),
      ...(m.bins ? { bins: m.bins } : {}),
      ...(m.topValues ? { topValues: m.topValues } : {}),
    }));

    allResults.push(...batch);
    if (batch.length > 0 && onBatch) {
      await onBatch(batch);
    }
  }

  return allResults;
}
