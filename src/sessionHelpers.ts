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
    allowRemoteScan,
    mode,
    isRemote,
    provider,
    schemaTables,
    isStale,
    postBatch,
  } = opts;

  const requestedNames =
    requestedColumns && requestedColumns.length > 0
      ? new Set(requestedColumns)
      : null;
  const targetColumns = requestedNames
    ? columns.filter((c) => requestedNames.has(c.name))
    : columns.slice(0, SPARKLINE_DEFAULT_MAX_COLS);
  if (targetColumns.length === 0) return;

  if (sourceKind === "query") {
    const sparklines = computeColumnSparklinesInMemory(rows, columns, {
      scope: "query",
      columnNames: targetColumns.map((c) => c.name),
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
      columnNames: targetColumns.map((c) => c.name),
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
        await postBatch(batch);
      },
    });
  } catch {
    /* sparklines are best-effort; never interrupt browsing */
  }
}
