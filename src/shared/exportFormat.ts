import type { CellRange, ColumnInfo } from "./types";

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

export function formatRangeAsCsv(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  range: CellRange,
  opts?: { includeHeaders?: boolean }
): string {
  if (rows.length === 0 || columns.length === 0) return "";
  const clamped = clampCopyRange(range, rows.length, columns.length);
  const includeHeaders = Boolean(opts?.includeHeaders);
  const lines: string[] = [];
  if (includeHeaders) {
    const hdr: string[] = [];
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      hdr.push(csvEscCell(columns[c]?.name ?? ""));
    }
    lines.push(hdr.join(","));
  }
  for (let r = clamped.minRow; r <= clamped.maxRow; r++) {
    const row = rows[r] ?? [];
    const cells: string[] = [];
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      const cell = row[c];
      cells.push(
        csvEscCell(cell === null || cell === undefined ? "" : String(cell))
      );
    }
    lines.push(cells.join(","));
  }
  return lines.join("\n");
}

export function formatRangeAsJson(
  rows: readonly unknown[][],
  columns: readonly ColumnInfo[],
  range: CellRange
): string {
  if (rows.length === 0 || columns.length === 0) return "";
  const clamped = clampCopyRange(range, rows.length, columns.length);
  const items: Record<string, unknown>[] = [];
  for (let r = clamped.minRow; r <= clamped.maxRow; r++) {
    const row = rows[r] ?? [];
    const obj: Record<string, unknown> = {};
    for (let c = clamped.minCol; c <= clamped.maxCol; c++) {
      const colName = columns[c]?.name ?? `col_${c}`;
      const cell = row[c];
      obj[colName] = cell === undefined ? null : cell;
    }
    items.push(obj);
  }
  return JSON.stringify(items.length === 1 ? items[0] : items, null, 2);
}
