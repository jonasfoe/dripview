import { computeTableColumnSparklines } from "./columnSparklines";
import type { IDataProvider } from "./dataProvider";
import { quoteTableRef } from "./duckdbFormatSpecs";
import {
  MAX_IMAGE_PREVIEW_BYTES,
  SPARKLINE_DEFAULT_MAX_COLS,
  buildWhereClauseSql,
  computeColumnSparklinesInMemory,
  detectImageInString,
  extractImageFromRawCell,
  toCellImagePreview,
  type CellImagePreview,
  type ColumnFilter,
  type ColumnInfo,
  type ColumnSparklineData,
  type SchemaTable,
  type SortDir,
  type SparklineScanMode,
  type StoredCellImage,
} from "./shared/types";

export async function resolveCellImageForValue(opts: {
  storedImg?: StoredCellImage;
  rawValue: unknown;
  provider: IDataProvider | null;
  tableSource?: {
    table: string;
    filters?: readonly ColumnFilter[];
    sortColumn?: string;
    sortDir?: SortDir;
    offset: number;
  };
  columnName?: string;
  schemaTables?: readonly SchemaTable[];
}): Promise<{ image?: CellImagePreview; imageOmittedReason?: string }> {
  const { storedImg, rawValue, provider, tableSource, columnName, schemaTables } =
    opts;

  if (!storedImg) {
    if (typeof rawValue === "string") {
      const inline = detectImageInString(rawValue);
      return inline ? { image: inline } : {};
    }
    return {};
  }

  if (storedImg.bytes) {
    const image = toCellImagePreview(storedImg) ?? undefined;
    if (!image && storedImg.byteLength > MAX_IMAGE_PREVIEW_BYTES) {
      return {
        imageOmittedReason: "Image exceeds the 10 MB inline preview limit.",
      };
    }
    return image ? { image } : {};
  }

  if (storedImg.byteLength > MAX_IMAGE_PREVIEW_BYTES) {
    return {
      imageOmittedReason: "Image exceeds the 10 MB inline preview limit.",
    };
  }

  if (tableSource && columnName && provider && provider.engineKind === "duckdb") {
    try {
      const ref = quoteTableRef(tableSource.table, schemaTables);
      const whereSql = buildWhereClauseSql(tableSource.filters, {
        dialect: "duckdb",
      });
      const orderSql = tableSource.sortColumn
        ? ` ORDER BY "${tableSource.sortColumn.replace(/"/g, '""')}" ${tableSource.sortDir === "DESC" ? "DESC" : "ASC"}`
        : "";
      const qCol = `"${columnName.replace(/"/g, '""')}"`;
      const singleRes = await provider.runQuery(
        `SELECT ${qCol} FROM ${ref}${whereSql ? ` ${whereSql}` : ""}${orderSql} LIMIT 1 OFFSET ${tableSource.offset}`,
        1
      );
      const fetched = singleRes.cellImages?.get("0:0");
      if (fetched?.bytes) {
        const image = toCellImagePreview(fetched) ?? undefined;
        if (image) return { image };
      } else {
        const fallback = extractImageFromRawCell(singleRes.rows[0]?.[0]);
        if (fallback) {
          const image = toCellImagePreview(fallback) ?? undefined;
          if (image) return { image };
        }
      }
    } catch {
      /* fall through to omitted notice */
    }
  }

  return {
    imageOmittedReason:
      "Image data was not buffered because this result exceeded the 64 MB image cache.",
  };
}

export async function resolveColumnSparklines(opts: {
  sourceKind: "table" | "query";
  table?: string;
  filters?: readonly ColumnFilter[];
  columns: readonly ColumnInfo[];
  rows: readonly unknown[][];
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  requestedColumns?: readonly string[];
  requestedColumnIndices?: readonly number[];
  allowRemoteScan: boolean;
  mode: SparklineScanMode;
  isRemote: boolean;
  provider: IDataProvider | null;
  schemaTables?: readonly SchemaTable[];
  isStale: () => boolean;
  postBatch: (sparklines: ColumnSparklineData[]) => void | Promise<void>;
}): Promise<void> {
  const {
    sourceKind,
    table,
    filters,
    columns,
    rows,
    totalRows,
    totalRowsEstimated,
    hasMore,
    requestedColumns,
    requestedColumnIndices,
    allowRemoteScan,
    mode,
    isRemote,
    provider,
    schemaTables,
    isStale,
    postBatch,
  } = opts;

  const targetIndices: number[] = [];
  if (requestedColumnIndices && requestedColumnIndices.length > 0) {
    const seen = new Set<number>();
    for (const i of requestedColumnIndices) {
      if (Number.isInteger(i) && i >= 0 && i < columns.length && !seen.has(i)) {
        seen.add(i);
        targetIndices.push(i);
      }
    }
  } else if (requestedColumns && requestedColumns.length > 0) {
    const requestedNames = new Set(requestedColumns);
    for (let i = 0; i < columns.length; i++) {
      if (requestedNames.has(columns[i].name)) {
        targetIndices.push(i);
      }
    }
  } else {
    const limit = Math.min(columns.length, SPARKLINE_DEFAULT_MAX_COLS);
    for (let i = 0; i < limit; i++) {
      targetIndices.push(i);
    }
  }
  if (targetIndices.length === 0) return;

  if (sourceKind === "query") {
    const sparklines = computeColumnSparklinesInMemory(rows, columns, {
      scope: "query",
      columnIndices: targetIndices,
    });
    if (!isStale()) {
      await postBatch(sparklines);
    }
    return;
  }

  const allTableRowsLoaded =
    !hasMore && totalRows >= 0 && totalRows <= rows.length;

  if (allTableRowsLoaded) {
    const scope = filters && filters.length > 0 ? "filtered_table" : "table";
    const sparklines = computeColumnSparklinesInMemory(rows, columns, {
      scope,
      columnIndices: targetIndices,
    });
    if (!isStale()) {
      await postBatch(sparklines);
    }
    return;
  }

  if (!provider || provider.engineKind === "native" || !table) {
    return;
  }

  if (isRemote && !allowRemoteScan) {
    return;
  }

  const targetColumns = targetIndices.map((i) => columns[i]);
  const nameToIdx = new Map<string, number>();
  for (const idx of targetIndices) {
    if (!nameToIdx.has(columns[idx].name)) {
      nameToIdx.set(columns[idx].name, idx);
    }
  }

  try {
    await computeTableColumnSparklines({
      provider,
      table,
      columns: targetColumns,
      schemaTables,
      filters,
      totalRows,
      totalRowsEstimated,
      mode,
      isStale,
      onBatch: async (batch) => {
        if (isStale()) return;
        const enriched = batch.map((item) => {
          const idx = nameToIdx.get(item.column);
          return idx !== undefined ? { ...item, colIdx: idx } : item;
        });
        await postBatch(enriched);
      },
    });
  } catch {
    /* sparklines are best-effort; never interrupt browsing */
  }
}
