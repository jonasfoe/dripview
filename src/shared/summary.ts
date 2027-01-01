import {
  getColumnTypeFamily,
  tryParseFiniteNumber,
  type ColumnInfo,
  type ColumnTypeFamily,
} from "./primitives";

export interface ColumnHistogramBin {
  low: number;
  high: number;
  count: number;
  lowLabel?: string;
  highLabel?: string;
}

export interface ColumnTopValue {
  value: string;
  count: number;
  pct: number;
}

export interface ColumnSummaryStats {
  column: string;
  columnType: string;
  typeFamily: ColumnTypeFamily;
  scope: "table" | "filtered_table" | "query" | "memory";
  totalRows: number;
  nonNullCount: number;
  nullCount: number;
  emptyStringCount?: number;
  distinctCount: number | null;
  distinctEstimated?: boolean;
  min?: string | null;
  max?: string | null;
  mean?: number | null;
  stdDev?: number | null;
  p25?: number | null;
  median?: number | null;
  p75?: number | null;
  sum?: number | null;
  zeroCount?: number;
  negativeCount?: number;
  histogram?: ColumnHistogramBin[];
  histogramKind?: "numeric" | "date";
  minLength?: number | null;
  avgLength?: number | null;
  maxLength?: number | null;
  topValues?: ColumnTopValue[];
  otherCount?: number;
  truncated?: boolean;
}

export function isBucketableDateColumnType(type: string): boolean {
  return (
    /\b(?:DATE|TIMESTAMP|TIMESTAMPTZ)\b/i.test(type) &&
    !/\bINTERVAL\b/i.test(type)
  );
}

export function formatDateBucketLabel(
  ms: number,
  includeTime: boolean
): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const iso = d.toISOString();
  return includeTime
    ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
    : iso.slice(0, 10);
}

function computeQuantileSorted(
  sorted: readonly number[],
  q: number
): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function buildTopValuesFromMap(
  counts: Map<string, number>,
  totalRows: number,
  nonNullCount: number,
  limit = 10
): { topValues: ColumnTopValue[]; otherCount: number } {
  const entries = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const top = entries.slice(0, limit).map(([value, count]) => ({
    value,
    count,
    pct: totalRows > 0 ? (count / totalRows) * 100 : 0,
  }));
  const topSum = top.reduce((acc, item) => acc + item.count, 0);
  return {
    topValues: top,
    otherCount: Math.max(0, nonNullCount - topSum),
  };
}

export function computeColumnSummaryInMemory(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  columnName: string,
  opts?: {
    scope?: ColumnSummaryStats["scope"];
    truncated?: boolean;
    colIdx?: number;
  }
): ColumnSummaryStats | null {
  const colIdx =
    typeof opts?.colIdx === "number" &&
    Number.isInteger(opts.colIdx) &&
    opts.colIdx >= 0 &&
    opts.colIdx < columns.length &&
    columns[opts.colIdx].name === columnName
      ? opts.colIdx
      : columns.findIndex((c) => c.name === columnName);
  if (colIdx === -1) return null;
  const col = columns[colIdx];
  const typeFamily = getColumnTypeFamily(col.type);
  const totalRows = rows.length;
  let nullCount = 0;
  let nonNullCount = 0;
  let emptyStringCount = 0;
  const distinctMap = new Map<string, number>();

  const numValues: number[] = [];
  let sum = 0;
  let zeroCount = 0;
  let negativeCount = 0;

  let minLength: number | null = null;
  let maxLength: number | null = null;
  let totalLength = 0;

  const datePoints: { ms: number; raw: string }[] = [];

  for (let i = 0; i < totalRows; i++) {
    const val = rows[i]?.[colIdx];
    if (val === null || val === undefined) {
      nullCount++;
      continue;
    }
    nonNullCount++;
    const strVal = String(val);
    distinctMap.set(strVal, (distinctMap.get(strVal) ?? 0) + 1);

    if (typeFamily === "number") {
      const n =
        typeof val === "bigint"
          ? Number(val)
          : tryParseFiniteNumber(val);
      if (n !== null && Number.isFinite(n)) {
        numValues.push(n);
        sum += n;
        if (n === 0) zeroCount++;
        if (n < 0) negativeCount++;
      }
    } else if (typeFamily === "text") {
      if (strVal === "") emptyStringCount++;
      const len = strVal.length;
      totalLength += len;
      if (minLength === null || len < minLength) minLength = len;
      if (maxLength === null || len > maxLength) maxLength = len;
    } else if (typeFamily === "date") {
      const ms = Date.parse(strVal);
      if (Number.isFinite(ms)) {
        datePoints.push({ ms, raw: strVal });
      }
    }
  }

  const distinctCount = distinctMap.size;
  const base: ColumnSummaryStats = {
    column: col.name,
    columnType: col.type,
    typeFamily,
    scope: opts?.scope ?? "memory",
    totalRows,
    nonNullCount,
    nullCount,
    distinctCount,
    truncated: opts?.truncated || undefined,
  };

  if (typeFamily === "number") {
    if (numValues.length > 0) {
      const sorted = [...numValues].sort((a, b) => a - b);
      const minNum = sorted[0];
      const maxNum = sorted[sorted.length - 1];
      const mean = sum / sorted.length;
      let stdDev: number | null = null;
      if (sorted.length >= 2) {
        let sq = 0;
        for (const v of sorted) {
          const d = v - mean;
          sq += d * d;
        }
        stdDev = Math.sqrt(sq / (sorted.length - 1));
      }
      base.min = String(minNum);
      base.max = String(maxNum);
      base.mean = mean;
      base.stdDev = stdDev;
      base.p25 = computeQuantileSorted(sorted, 0.25);
      base.median = computeQuantileSorted(sorted, 0.5);
      base.p75 = computeQuantileSorted(sorted, 0.75);
      base.sum = sum;
      base.zeroCount = zeroCount;
      base.negativeCount = negativeCount;

      if (minNum < maxNum) {
        const binCount = 16;
        const step = (maxNum - minNum) / binCount;
        const bins: ColumnHistogramBin[] = Array.from(
          { length: binCount },
          (_, idx) => ({
            low: minNum + idx * step,
            high: idx === binCount - 1 ? maxNum : minNum + (idx + 1) * step,
            count: 0,
          })
        );
        for (const v of sorted) {
          const idx = Math.min(
            binCount - 1,
            Math.max(0, Math.floor((v - minNum) / step))
          );
          bins[idx].count++;
        }
        base.histogram = bins;
        base.histogramKind = "numeric";
      }
    } else {
      base.min = null;
      base.max = null;
      base.mean = null;
      base.stdDev = null;
      base.p25 = null;
      base.median = null;
      base.p75 = null;
      base.sum = null;
      base.zeroCount = 0;
      base.negativeCount = 0;
    }
    if (distinctCount > 0 && distinctCount <= 12) {
      const { topValues, otherCount } = buildTopValuesFromMap(
        distinctMap,
        totalRows,
        nonNullCount
      );
      base.topValues = topValues;
      base.otherCount = otherCount;
    }
    return base;
  }

  if (typeFamily === "date") {
    if (datePoints.length > 0) {
      let minPt = datePoints[0];
      let maxPt = datePoints[0];
      for (const pt of datePoints) {
        if (pt.ms < minPt.ms) minPt = pt;
        if (pt.ms > maxPt.ms) maxPt = pt;
      }
      base.min = minPt.raw;
      base.max = maxPt.raw;
      if (minPt.ms < maxPt.ms) {
        const binCount = 16;
        const span = maxPt.ms - minPt.ms;
        const step = span / binCount;
        const includeTime = span < 2 * 86_400_000;
        const bins: ColumnHistogramBin[] = Array.from(
          { length: binCount },
          (_, idx) => {
            const low = minPt.ms + idx * step;
            const high =
              idx === binCount - 1 ? maxPt.ms : minPt.ms + (idx + 1) * step;
            return {
              low,
              high,
              count: 0,
              lowLabel: formatDateBucketLabel(low, includeTime),
              highLabel: formatDateBucketLabel(high, includeTime),
            };
          }
        );
        for (const pt of datePoints) {
          const idx = Math.min(
            binCount - 1,
            Math.max(0, Math.floor((pt.ms - minPt.ms) / step))
          );
          bins[idx].count++;
        }
        base.histogram = bins;
        base.histogramKind = "date";
      }
    } else if (nonNullCount > 0) {
      const sortedStr = [...distinctMap.keys()].sort();
      base.min = sortedStr[0] ?? null;
      base.max = sortedStr[sortedStr.length - 1] ?? null;
    } else {
      base.min = null;
      base.max = null;
    }
    if (distinctCount > 0 && distinctCount <= 12) {
      const { topValues, otherCount } = buildTopValuesFromMap(
        distinctMap,
        totalRows,
        nonNullCount
      );
      base.topValues = topValues;
      base.otherCount = otherCount;
    }
    return base;
  }

  if (typeFamily === "text") {
    base.emptyStringCount = emptyStringCount;
    base.minLength = minLength;
    base.avgLength = nonNullCount > 0 ? totalLength / nonNullCount : null;
    base.maxLength = maxLength;
  }

  if (nonNullCount > 0) {
    const { topValues, otherCount } = buildTopValuesFromMap(
      distinctMap,
      totalRows,
      nonNullCount
    );
    base.topValues = topValues;
    base.otherCount = otherCount;
  } else {
    base.topValues = [];
    base.otherCount = 0;
  }

  return base;
}
