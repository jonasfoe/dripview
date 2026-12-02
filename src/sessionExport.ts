import * as vscode from "vscode";
import type { IDataProvider } from "./dataProvider";
import { stripDataExtension } from "./duckdbFormats";
import {
  normalizeSqlForCopy,
  type CellRange,
  type ColumnInfo,
} from "./shared/types";

export function csvEscCell(str: string): string {
  if (
    str.includes(",") ||
    str.includes('"') ||
    str.includes("\n") ||
    str.includes("\r")
  ) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export function truncateAiPreviewRows(
  rows: unknown[][],
  maxChars = 200
): unknown[][] {
  return rows.map((row) =>
    row.map((cell) =>
      typeof cell === "string" && cell.length > maxChars
        ? cell.slice(0, maxChars) + "…"
        : cell
    )
  );
}

export function formatPageAsCsv(
  columns: readonly ColumnInfo[],
  pageRows: readonly unknown[][]
): string {
  const header = columns.map((c) => csvEscCell(c.name)).join(",");
  const lines = pageRows.map((row) =>
    row
      .map((cell) =>
        csvEscCell(cell === null || cell === undefined ? "" : String(cell))
      )
      .join(",")
  );
  return [header, ...lines].join("\n");
}

export function formatPageAsJson(
  columns: readonly ColumnInfo[],
  pageRows: readonly unknown[][]
): string {
  const data = pageRows.map((row) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      obj[col.name] = row[i];
    });
    return obj;
  });
  return JSON.stringify(data, null, 2);
}

export function formatColumnLines(
  pageRows: readonly unknown[][],
  colIdx: number,
  unique: boolean
): string[] {
  if (unique) {
    return Array.from(
      new Set(
        pageRows
          .map((row) => row[colIdx])
          .filter((v) => v !== null && v !== undefined)
          .map((v) => String(v))
      )
    );
  }
  return pageRows.map((row) => {
    const v = row[colIdx];
    return v === null || v === undefined ? "" : String(v);
  });
}

export function clampCopyRange(
  range: CellRange,
  rowCount: number,
  colCount: number
): CellRange {
  const minRow = Math.max(
    0,
    Math.min(range.minRow, range.maxRow, rowCount - 1)
  );
  const maxRow = Math.max(
    0,
    Math.min(Math.max(range.minRow, range.maxRow), rowCount - 1)
  );
  const minCol = Math.max(
    0,
    Math.min(range.minCol, range.maxCol, colCount - 1)
  );
  const maxCol = Math.max(
    0,
    Math.min(Math.max(range.minCol, range.maxCol), colCount - 1)
  );
  return { minRow, maxRow, minCol, maxCol };
}

export async function exportSqlToFile(opts: {
  provider: IDataProvider;
  sourceUri: vscode.Uri;
  rawSql: string;
  format: "csv" | "parquet" | "json";
}): Promise<{ cancelled: true } | { cancelled: false; path: string }> {
  if (opts.provider.engineKind === "native") {
    throw new Error("Exporting query results requires DuckDB engine mode.");
  }
  const cleanSql = normalizeSqlForCopy(opts.rawSql);
  if (!cleanSql) {
    throw new Error("No exportable query is currently active.");
  }
  const filterMap: Record<"csv" | "parquet" | "json", Record<string, string[]>> =
    {
      csv: { "CSV Files": ["csv"] },
      parquet: { "Parquet Files": ["parquet"] },
      json: { "JSON Files": ["json"] },
    };
  const baseName =
    opts.sourceUri.scheme === "file"
      ? stripDataExtension(opts.sourceUri.fsPath)
      : stripDataExtension(opts.provider.sourceLabel);
  const saveUri = await vscode.window.showSaveDialog({
    filters: filterMap[opts.format],
    defaultUri: vscode.Uri.file(`${baseName}_export.${opts.format}`),
  });
  if (!saveUri) {
    return { cancelled: true };
  }
  const escaped = saveUri.fsPath.replace(/'/g, "''");
  await opts.provider.runQuery(
    `COPY (\n${cleanSql}\n) TO '${escaped}' (FORMAT '${opts.format}')`
  );
  return { cancelled: false, path: saveUri.fsPath };
}
