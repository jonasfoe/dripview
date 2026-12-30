import type { IDataProvider } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormatSpecs";
import { quoteRemoteTable } from "./remoteDbProvider";
import {
  buildWhereClauseSql,
  formatDateBucketLabel,
  getColumnTypeFamily,
  isBucketableDateColumnType,
  quoteIdentForDialect,
  type ColumnFilter,
  type ColumnHistogramBin,
  type ColumnSummaryStats,
  type ColumnTopValue,
  type SchemaTable,
  type SqlDialect,
} from "./shared/types";

const HISTOGRAM_BINS = 16;
const TOP_VALUES_LIMIT = 10;
const LOW_CARDINALITY_THRESHOLD = 12;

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

export async function computeTableColumnSummary(opts: {
  provider: IDataProvider;
  table: string;
  column: string;
  columnType: string;
  schemaTables?: readonly SchemaTable[];
  filters?: readonly ColumnFilter[];
  isStale?: () => boolean;
}): Promise<ColumnSummaryStats> {
  const { provider, table, column, columnType, schemaTables, filters, isStale } =
    opts;
  const isNative = provider.engineKind === "native";
  const dialect: SqlDialect = isNative ? (provider.dialect ?? "mysql") : "duckdb";
  const quotedTable = isNative
    ? quoteRemoteTable(table, provider.dialect ?? "mysql")
    : quoteTableRef(table, schemaTables);
  const qCol = quoteIdentForDialect(column, dialect);
  const whereSql = buildWhereClauseSql(filters, { dialect });
  const wherePart = whereSql ? ` ${whereSql}` : "";
  const whereWithNonNull = whereSql
    ? `${whereSql} AND ${qCol} IS NOT NULL`
    : `WHERE ${qCol} IS NOT NULL`;
  const typeFamily = getColumnTypeFamily(columnType);
  const hasFilters = Boolean(filters && filters.length > 0);
  const scope: ColumnSummaryStats["scope"] = hasFilters
    ? "filtered_table"
    : "table";

  let totalRows = 0;
  let nonNullCount = 0;
  let distinctCount: number | null = null;
  let minNum: number | null = null;
  let maxNum: number | null = null;
  let minStr: string | null = null;
  let maxStr: string | null = null;
  let mean: number | null = null;
  let stdDev: number | null = null;
  let p25: number | null = null;
  let median: number | null = null;
  let p75: number | null = null;
  let sum: number | null = null;
  let zeroCount: number | undefined;
  let negativeCount: number | undefined;
  let minMs: number | null = null;
  let maxMs: number | null = null;
  let emptyStringCount: number | undefined;
  let minLength: number | null | undefined;
  let avgLength: number | null | undefined;
  let maxLength: number | null | undefined;

  const bucketableDate =
    !isNative &&
    typeFamily === "date" &&
    isBucketableDateColumnType(columnType);

  const selectCols: string[] = isNative
    ? [
        `COUNT(*) AS _total`,
        `COUNT(${qCol}) AS _non_null`,
        `COUNT(DISTINCT ${qCol}) AS _distinct`,
      ]
    : [
        `COUNT(*)::BIGINT AS _total`,
        `COUNT(${qCol})::BIGINT AS _non_null`,
        `COUNT(DISTINCT ${qCol})::BIGINT AS _distinct`,
      ];

  if (typeFamily === "number") {
    if (isNative) {
      selectCols.push(
        `MIN(${qCol}) AS _min_num`,
        `MAX(${qCol}) AS _max_num`,
        `AVG(${qCol}) AS _mean`,
        `SUM(${qCol}) AS _sum`,
        `SUM(CASE WHEN ${qCol} = 0 THEN 1 ELSE 0 END) AS _zeros`,
        `SUM(CASE WHEN ${qCol} < 0 THEN 1 ELSE 0 END) AS _negs`
      );
    } else {
      selectCols.push(
        `MIN(${qCol})::DOUBLE AS _min_num`,
        `MAX(${qCol})::DOUBLE AS _max_num`,
        `CAST(MIN(${qCol}) AS VARCHAR) AS _min_str`,
        `CAST(MAX(${qCol}) AS VARCHAR) AS _max_str`,
        `AVG(${qCol})::DOUBLE AS _mean`,
        `STDDEV_SAMP(${qCol})::DOUBLE AS _stddev`,
        `QUANTILE_CONT(${qCol}::DOUBLE, 0.25) AS _p25`,
        `QUANTILE_CONT(${qCol}::DOUBLE, 0.5) AS _median`,
        `QUANTILE_CONT(${qCol}::DOUBLE, 0.75) AS _p75`,
        `SUM(${qCol})::DOUBLE AS _sum`,
        `COUNT(*) FILTER (WHERE ${qCol} = 0)::BIGINT AS _zeros`,
        `COUNT(*) FILTER (WHERE ${qCol} < 0)::BIGINT AS _negs`
      );
    }
  } else if (typeFamily === "date") {
    if (isNative) {
      selectCols.push(`MIN(${qCol}) AS _min_str`, `MAX(${qCol}) AS _max_str`);
    } else {
      selectCols.push(
        `CAST(MIN(${qCol}) AS VARCHAR) AS _min_str`,
        `CAST(MAX(${qCol}) AS VARCHAR) AS _max_str`
      );
      if (bucketableDate) {
        selectCols.push(
          `EPOCH_MS(MIN(${qCol})::TIMESTAMP)::DOUBLE AS _min_ms`,
          `EPOCH_MS(MAX(${qCol})::TIMESTAMP)::DOUBLE AS _max_ms`
        );
      }
    }
  } else if (typeFamily === "text") {
    if (isNative) {
      selectCols.push(
        `SUM(CASE WHEN ${qCol} = '' THEN 1 ELSE 0 END) AS _empty_cnt`,
        `MIN(CHAR_LENGTH(${qCol})) AS _min_len`,
        `AVG(CHAR_LENGTH(${qCol})) AS _avg_len`,
        `MAX(CHAR_LENGTH(${qCol})) AS _max_len`
      );
    } else {
      selectCols.push(
        `COUNT(*) FILTER (WHERE CAST(${qCol} AS VARCHAR) = '')::BIGINT AS _empty_cnt`,
        `MIN(LENGTH(CAST(${qCol} AS VARCHAR)))::BIGINT AS _min_len`,
        `AVG(LENGTH(CAST(${qCol} AS VARCHAR)))::DOUBLE AS _avg_len`,
        `MAX(LENGTH(CAST(${qCol} AS VARCHAR)))::BIGINT AS _max_len`
      );
    }
  }

  let coreRow: unknown[] | undefined;
  let usedFallback = false;
  try {
    const coreRes = await provider.runQuery(
      `SELECT ${selectCols.join(", ")} FROM ${quotedTable}${wherePart}`,
      1
    );
    coreRow = coreRes.rows[0];
  } catch (err) {
    if (isStale?.()) throw err;
    usedFallback = true;
    try {
      const fbCols = isNative
        ? `COUNT(*) AS _total, COUNT(${qCol}) AS _non_null, COUNT(DISTINCT ${qCol}) AS _distinct`
        : `COUNT(*)::BIGINT AS _total, COUNT(${qCol})::BIGINT AS _non_null, COUNT(DISTINCT ${qCol})::BIGINT AS _distinct`;
      const fbRes = await provider.runQuery(
        `SELECT ${fbCols} FROM ${quotedTable}${wherePart}`,
        1
      );
      coreRow = fbRes.rows[0];
    } catch (fbErr) {
      if (isStale?.()) throw fbErr;
      const minCols = isNative
        ? `COUNT(*) AS _total, COUNT(${qCol}) AS _non_null`
        : `COUNT(*)::BIGINT AS _total, COUNT(${qCol})::BIGINT AS _non_null`;
      const minRes = await provider.runQuery(
        `SELECT ${minCols} FROM ${quotedTable}${wherePart}`,
        1
      );
      coreRow = minRes.rows[0];
      distinctCount = null;
    }
  }

  if (coreRow) {
    totalRows = toCountInt(coreRow[0]);
    nonNullCount = toCountInt(coreRow[1]);
    if (coreRow.length >= 3 && coreRow[2] !== undefined) {
      distinctCount = toCountInt(coreRow[2]);
    }
    if (!usedFallback) {
      if (typeFamily === "number") {
        if (isNative) {
          minNum = toFiniteNumber(coreRow[3]);
          maxNum = toFiniteNumber(coreRow[4]);
          minStr = toStringOrNull(coreRow[3]);
          maxStr = toStringOrNull(coreRow[4]);
          mean = toFiniteNumber(coreRow[5]);
          sum = toFiniteNumber(coreRow[6]);
          zeroCount = toCountInt(coreRow[7]);
          negativeCount = toCountInt(coreRow[8]);
        } else {
          minNum = toFiniteNumber(coreRow[3]);
          maxNum = toFiniteNumber(coreRow[4]);
          minStr = toStringOrNull(coreRow[5]);
          maxStr = toStringOrNull(coreRow[6]);
          mean = toFiniteNumber(coreRow[7]);
          stdDev = toFiniteNumber(coreRow[8]);
          p25 = toFiniteNumber(coreRow[9]);
          median = toFiniteNumber(coreRow[10]);
          p75 = toFiniteNumber(coreRow[11]);
          sum = toFiniteNumber(coreRow[12]);
          zeroCount = toCountInt(coreRow[13]);
          negativeCount = toCountInt(coreRow[14]);
        }
      } else if (typeFamily === "date") {
        minStr = toStringOrNull(coreRow[3]);
        maxStr = toStringOrNull(coreRow[4]);
        if (bucketableDate) {
          minMs = toFiniteNumber(coreRow[5]);
          maxMs = toFiniteNumber(coreRow[6]);
        }
      } else if (typeFamily === "text") {
        emptyStringCount = toCountInt(coreRow[3]);
        minLength = toFiniteNumber(coreRow[4]);
        avgLength = toFiniteNumber(coreRow[5]);
        maxLength = toFiniteNumber(coreRow[6]);
      }
    }
  }

  const nullCount = Math.max(0, totalRows - nonNullCount);
  const summary: ColumnSummaryStats = {
    column,
    columnType,
    typeFamily,
    scope,
    totalRows,
    nonNullCount,
    nullCount,
    distinctCount,
  };

  if (typeFamily === "number") {
    summary.min = minStr;
    summary.max = maxStr;
    summary.mean = mean;
    if (!isNative) {
      summary.stdDev = stdDev;
      summary.p25 = p25;
      summary.median = median;
      summary.p75 = p75;
    }
    summary.sum = sum;
    summary.zeroCount = zeroCount;
    summary.negativeCount = negativeCount;
  } else if (typeFamily === "date") {
    summary.min = minStr;
    summary.max = maxStr;
  } else if (typeFamily === "text") {
    summary.emptyStringCount = emptyStringCount;
    summary.minLength = minLength;
    summary.avgLength = avgLength;
    summary.maxLength = maxLength;
  }

  if (isStale?.() || nonNullCount === 0) {
    if (
      typeFamily === "text" ||
      typeFamily === "bool" ||
      typeFamily === "complex"
    ) {
      summary.topValues = [];
      summary.otherCount = 0;
    }
    return summary;
  }

  try {
    if (
      typeFamily === "number" &&
      minNum !== null &&
      maxNum !== null &&
      minNum < maxNum
    ) {
      const step = (maxNum - minNum) / HISTOGRAM_BINS;
      const histSql = isNative
        ? `SELECT CASE WHEN ${qCol} >= ${maxNum} THEN ${HISTOGRAM_BINS - 1} ELSE FLOOR((${qCol} - ${minNum}) / ${step}) END AS _bin, COUNT(*) AS _cnt FROM ${quotedTable} ${whereWithNonNull} GROUP BY 1 ORDER BY 1`
        : `SELECT LEAST(${HISTOGRAM_BINS - 1}, GREATEST(0, FLOOR((${qCol}::DOUBLE - ${minNum}) / ${step})::INTEGER)) AS _bin, COUNT(*)::BIGINT AS _cnt FROM ${quotedTable} ${whereWithNonNull} GROUP BY 1 ORDER BY 1`;
      const histRes = await provider.runQuery(histSql, HISTOGRAM_BINS + 4);
      if (!isStale?.()) {
        const bins: ColumnHistogramBin[] = Array.from(
          { length: HISTOGRAM_BINS },
          (_, idx) => ({
            low: minNum! + idx * step,
            high:
              idx === HISTOGRAM_BINS - 1
                ? maxNum!
                : minNum! + (idx + 1) * step,
            count: 0,
          })
        );
        for (const row of histRes.rows) {
          const b = toFiniteNumber(row[0]);
          const cnt = toCountInt(row[1]);
          if (b === null) continue;
          const idx = Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(b)));
          bins[idx].count += cnt;
        }
        summary.histogram = bins;
        summary.histogramKind = "numeric";
      }
    } else if (
      bucketableDate &&
      minMs !== null &&
      maxMs !== null &&
      minMs < maxMs
    ) {
      const span = maxMs - minMs;
      const step = span / HISTOGRAM_BINS;
      const includeTime = span < 2 * 86_400_000;
      const histSql = `SELECT LEAST(${HISTOGRAM_BINS - 1}, GREATEST(0, FLOOR((EPOCH_MS(${qCol}::TIMESTAMP)::DOUBLE - ${minMs}) / ${step})::INTEGER)) AS _bin, COUNT(*)::BIGINT AS _cnt FROM ${quotedTable} ${whereWithNonNull} GROUP BY 1 ORDER BY 1`;
      const histRes = await provider.runQuery(histSql, HISTOGRAM_BINS + 4);
      if (!isStale?.()) {
        const bins: ColumnHistogramBin[] = Array.from(
          { length: HISTOGRAM_BINS },
          (_, idx) => {
            const low = minMs! + idx * step;
            const high =
              idx === HISTOGRAM_BINS - 1 ? maxMs! : minMs! + (idx + 1) * step;
            return {
              low,
              high,
              count: 0,
              lowLabel: formatDateBucketLabel(low, includeTime),
              highLabel: formatDateBucketLabel(high, includeTime),
            };
          }
        );
        for (const row of histRes.rows) {
          const b = toFiniteNumber(row[0]);
          const cnt = toCountInt(row[1]);
          if (b === null) continue;
          const idx = Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(b)));
          bins[idx].count += cnt;
        }
        summary.histogram = bins;
        summary.histogramKind = "date";
      }
    }
  } catch {
    /* keep core stats even if histogram query fails */
  }

  if (isStale?.()) return summary;

  const shouldFetchTopValues =
    typeFamily === "text" ||
    typeFamily === "bool" ||
    typeFamily === "complex" ||
    (distinctCount !== null &&
      distinctCount > 0 &&
      distinctCount <= LOW_CARDINALITY_THRESHOLD);

  if (shouldFetchTopValues) {
    try {
      const topSql = isNative
        ? `SELECT ${qCol} AS _val, COUNT(*) AS _cnt FROM ${quotedTable} ${whereWithNonNull} GROUP BY ${qCol} ORDER BY _cnt DESC LIMIT ${TOP_VALUES_LIMIT}`
        : `SELECT CAST(${qCol} AS VARCHAR) AS _val, COUNT(*)::BIGINT AS _cnt FROM ${quotedTable} ${whereWithNonNull} GROUP BY 1 ORDER BY _cnt DESC, _val ASC LIMIT ${TOP_VALUES_LIMIT}`;
      const topRes = await provider.runQuery(topSql, TOP_VALUES_LIMIT);
      if (!isStale?.()) {
        let topSum = 0;
        const topValues: ColumnTopValue[] = topRes.rows.map((row) => {
          const value = row[0] === null || row[0] === undefined ? "" : String(row[0]);
          const count = toCountInt(row[1]);
          topSum += count;
          return {
            value,
            count,
            pct: totalRows > 0 ? (count / totalRows) * 100 : 0,
          };
        });
        summary.topValues = topValues;
        summary.otherCount = Math.max(0, nonNullCount - topSum);
      }
    } catch {
      /* keep core stats even if top-values query fails */
    }
  }

  return summary;
}
