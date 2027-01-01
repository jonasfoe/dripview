import {
  getColumnTypeFamily,
  tryParseFiniteNumber,
  type ColumnInfo,
  type ColumnTypeFamily,
} from "./primitives";

export const SPARKLINE_BINS = 10;
export const SPARKLINE_TOP_VALUES_LIMIT = 5;
export const SPARKLINE_LOW_CARD_MAX = 8;
export const SPARKLINE_DEFAULT_MAX_COLS = 40;

export type SparklineScanMode = "auto" | "sampled" | "full";

export interface ColumnSparklineTopValue {
  value: string;
  count: number;
  pct: number;
}

export interface ColumnSparklineData {
  column: string;
  colIdx?: number;
  typeFamily: ColumnTypeFamily;
  scope: "table" | "filtered_table" | "query" | "page" | "sampled";
  totalRows: number;
  nonNullCount: number;
  nullCount: number;
  distinctCount: number | null;
  distinctEstimated?: boolean;
  min?: string | null;
  max?: string | null;
  bins?: number[];
  topValues?: ColumnSparklineTopValue[];
}

function buildTopValues(
  counts: Map<string, number>,
  totalRows: number,
  limit = SPARKLINE_TOP_VALUES_LIMIT
): ColumnSparklineTopValue[] {
  const entries = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  return entries.slice(0, limit).map(([value, count]) => ({
    value,
    count,
    pct: totalRows > 0 ? (count / totalRows) * 100 : 0,
  }));
}

export function computeColumnSparklinesInMemory(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  opts?: {
    scope?: ColumnSparklineData["scope"];
    columnNames?: readonly string[];
    columnIndices?: readonly number[];
  }
): ColumnSparklineData[] {
  const scope = opts?.scope ?? "query";
  const targetIndices: number[] = [];

  if (opts?.columnIndices && opts.columnIndices.length > 0) {
    const seen = new Set<number>();
    for (const i of opts.columnIndices) {
      if (Number.isInteger(i) && i >= 0 && i < columns.length && !seen.has(i)) {
        seen.add(i);
        targetIndices.push(i);
      }
    }
  } else if (opts?.columnNames && opts.columnNames.length > 0) {
    const wanted = new Set(opts.columnNames);
    for (let i = 0; i < columns.length; i++) {
      if (wanted.has(columns[i].name)) {
        targetIndices.push(i);
      }
    }
  } else {
    const limit = Math.min(columns.length, SPARKLINE_DEFAULT_MAX_COLS);
    for (let i = 0; i < limit; i++) {
      targetIndices.push(i);
    }
  }

  const totalRows = rows.length;
  const results: ColumnSparklineData[] = [];

  for (const colIdx of targetIndices) {
    const col = columns[colIdx];
    const typeFamily = getColumnTypeFamily(col.type);
    let nullCount = 0;
    let nonNullCount = 0;
    const distinctMap = new Map<string, number>();

    const numValues: number[] = [];
    const datePoints: { ms: number; raw: string }[] = [];

    for (let r = 0; r < totalRows; r++) {
      const val = rows[r]?.[colIdx];
      if (val === null || val === undefined) {
        nullCount++;
        continue;
      }
      nonNullCount++;
      const strVal = String(val);
      distinctMap.set(strVal, (distinctMap.get(strVal) ?? 0) + 1);

      if (typeFamily === "number") {
        const n =
          typeof val === "bigint" ? Number(val) : tryParseFiniteNumber(val);
        if (n !== null && Number.isFinite(n)) {
          numValues.push(n);
        }
      } else if (typeFamily === "date") {
        const ms = Date.parse(strVal);
        if (Number.isFinite(ms)) {
          datePoints.push({ ms, raw: strVal });
        }
      }
    }

    const distinctCount = distinctMap.size;
    const item: ColumnSparklineData = {
      column: col.name,
      colIdx,
      typeFamily,
      scope,
      totalRows,
      nonNullCount,
      nullCount,
      distinctCount,
    };

    if (typeFamily === "number" && numValues.length > 0) {
      let minNum = numValues[0];
      let maxNum = numValues[0];
      for (let i = 1; i < numValues.length; i++) {
        const v = numValues[i];
        if (v < minNum) minNum = v;
        if (v > maxNum) maxNum = v;
      }
      item.min = String(minNum);
      item.max = String(maxNum);
      if (minNum < maxNum) {
        const bins = new Array<number>(SPARKLINE_BINS).fill(0);
        const step = (maxNum - minNum) / SPARKLINE_BINS;
        for (const v of numValues) {
          const idx = Math.min(
            SPARKLINE_BINS - 1,
            Math.max(0, Math.floor((v - minNum) / step))
          );
          bins[idx]++;
        }
        item.bins = bins;
      }
      if (distinctCount > 0 && distinctCount <= SPARKLINE_LOW_CARD_MAX) {
        item.topValues = buildTopValues(distinctMap, totalRows);
      }
    } else if (typeFamily === "date" && datePoints.length > 0) {
      let minPt = datePoints[0];
      let maxPt = datePoints[0];
      for (let i = 1; i < datePoints.length; i++) {
        const pt = datePoints[i];
        if (pt.ms < minPt.ms) minPt = pt;
        if (pt.ms > maxPt.ms) maxPt = pt;
      }
      item.min = minPt.raw;
      item.max = maxPt.raw;
      if (minPt.ms < maxPt.ms) {
        const bins = new Array<number>(SPARKLINE_BINS).fill(0);
        const step = (maxPt.ms - minPt.ms) / SPARKLINE_BINS;
        for (const pt of datePoints) {
          const idx = Math.min(
            SPARKLINE_BINS - 1,
            Math.max(0, Math.floor((pt.ms - minPt.ms) / step))
          );
          bins[idx]++;
        }
        item.bins = bins;
      }
    } else if (
      nonNullCount > 0 &&
      (typeFamily === "bool" ||
        (typeFamily === "text" &&
          distinctCount > 0 &&
          distinctCount <= SPARKLINE_LOW_CARD_MAX))
    ) {
      item.topValues = buildTopValues(distinctMap, totalRows);
    }

    results.push(item);
  }

  return results;
}
