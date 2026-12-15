import { MAX_DIFF_CELL_CHARS, type ColumnInfo } from "./primitives";

export type DiffRowStatus = "added" | "removed" | "changed" | "unchanged";

export type DiffColumnStatus =
  | "unchanged"
  | "added"
  | "removed"
  | "type_changed";

export interface DiffColumnInfo extends ColumnInfo {
  status?: DiffColumnStatus;
  oldType?: string;
}

export interface DiffSchemaChanges {
  added: string[];
  removed: string[];
  typeChanged: { name: string; oldType: string; newType: string }[];
}

export interface AlignedDiffColumn extends DiffColumnInfo {
  leftIdx: number;
  rightIdx: number;
}

export interface AlignedDiffSchema {
  columns: AlignedDiffColumn[];
  schemaChanges: DiffSchemaChanges;
  sharedColumns: string[];
}

export interface DiffTableOption {
  name: string;
  status: "both" | "added" | "removed";
  changeCount?: number;
  hasSchemaChanges?: boolean;
}

export interface TableDiffOptions {
  keyColumns?: readonly string[];
}

export interface DiffChangedCell {
  col: number;
  oldVal: unknown;
  newVal: unknown;
}

export interface DiffRow {
  rowIndex: number;
  status: DiffRowStatus;
  cells: unknown[];
  changedCells?: DiffChangedCell[];
}

export interface DiffSummary {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
}

export interface TableDiffResult {
  columns: DiffColumnInfo[];
  rows: DiffRow[];
  summary: DiffSummary;
  schemaChanges: DiffSchemaChanges;
  sharedColumns: string[];
  keyColumns: string[];
  duplicateKeys?: boolean;
}

export function diffValuesEqual(a: unknown, b: unknown): boolean {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull && bNull;
  if (typeof a === typeof b) return a === b;
  return String(a) === String(b);
}

export function truncateDiffCell(
  value: unknown,
  maxChars = MAX_DIFF_CELL_CHARS
): unknown {
  if (typeof value === "string" && value.length > maxChars) {
    return value.slice(0, maxChars) + "…";
  }
  return value;
}

function normalizeDiffColumnType(type: string): string {
  return type.trim().toUpperCase();
}

export function alignDiffColumns(
  leftCols: readonly ColumnInfo[],
  rightCols: readonly ColumnInfo[]
): AlignedDiffSchema {
  const leftQueues = new Map<string, number[]>();
  leftCols.forEach((col, idx) => {
    const q = leftQueues.get(col.name);
    if (q) q.push(idx);
    else leftQueues.set(col.name, [idx]);
  });

  const usedLeft = new Set<number>();
  const columns: AlignedDiffColumn[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const typeChanged: { name: string; oldType: string; newType: string }[] = [];
  const sharedColumns: string[] = [];

  rightCols.forEach((rCol, rightIdx) => {
    const q = leftQueues.get(rCol.name);
    const leftIdx = q && q.length > 0 ? q.shift()! : -1;
    if (leftIdx === -1) {
      added.push(rCol.name);
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "added",
        leftIdx: -1,
        rightIdx,
      });
      return;
    }
    usedLeft.add(leftIdx);
    const lCol = leftCols[leftIdx];
    sharedColumns.push(rCol.name);
    const sameType =
      normalizeDiffColumnType(lCol.type) === normalizeDiffColumnType(rCol.type);
    if (sameType) {
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "unchanged",
        leftIdx,
        rightIdx,
      });
    } else {
      typeChanged.push({
        name: rCol.name,
        oldType: lCol.type,
        newType: rCol.type,
      });
      columns.push({
        name: rCol.name,
        type: rCol.type,
        status: "type_changed",
        oldType: lCol.type,
        leftIdx,
        rightIdx,
      });
    }
  });

  leftCols.forEach((lCol, leftIdx) => {
    if (usedLeft.has(leftIdx)) return;
    removed.push(lCol.name);
    columns.push({
      name: lCol.name,
      type: lCol.type,
      status: "removed",
      oldType: lCol.type,
      leftIdx,
      rightIdx: -1,
    });
  });

  return {
    columns,
    schemaChanges: { added, removed, typeChanged },
    sharedColumns,
  };
}

function buildDiffRowCells(
  alignedCols: readonly AlignedDiffColumn[],
  leftRow: readonly unknown[] | undefined,
  rightRow: readonly unknown[] | undefined
): unknown[] {
  return alignedCols.map((col) => {
    if (rightRow && col.rightIdx >= 0) {
      const v = rightRow[col.rightIdx];
      return v === undefined ? null : v;
    }
    if (leftRow && col.leftIdx >= 0) {
      const v = leftRow[col.leftIdx];
      return v === undefined ? null : v;
    }
    return null;
  });
}

function encodeDiffKeyTuple(
  row: readonly unknown[],
  colIndices: readonly number[]
): string {
  const parts = colIndices.map((idx) => {
    const v = row[idx];
    return v === null || v === undefined ? "\0NULL" : `V:${String(v)}`;
  });
  return JSON.stringify(parts);
}

function buildMatchedDiffRow(
  rowIndex: number,
  alignedCols: readonly AlignedDiffColumn[],
  snapRow: readonly unknown[],
  currRow: readonly unknown[]
): DiffRow {
  const changedCells: DiffChangedCell[] = [];
  for (let c = 0; c < alignedCols.length; c++) {
    const col = alignedCols[c];
    if (col.leftIdx < 0 || col.rightIdx < 0) continue;
    const oldVal = snapRow[col.leftIdx];
    const newVal = currRow[col.rightIdx];
    if (!diffValuesEqual(oldVal, newVal)) {
      changedCells.push({
        col: c,
        oldVal: oldVal === undefined ? null : oldVal,
        newVal: newVal === undefined ? null : newVal,
      });
    }
  }
  const cells = buildDiffRowCells(alignedCols, snapRow, currRow);
  if (changedCells.length > 0) {
    return {
      rowIndex,
      status: "changed",
      cells,
      changedCells,
    };
  }
  return {
    rowIndex,
    status: "unchanged",
    cells,
  };
}

const IN_MEMORY_EXACT_KEY_RE = /^(?:id|uuid|guid|pk|key|primary_key)$/i;
const IN_MEMORY_SUFFIX_KEY_RE = /(?:_id|_uuid|_key|_code|Id|Key|Code)$/;

export function detectInMemoryAutoKey(
  snapCols: readonly ColumnInfo[],
  snapRows: readonly unknown[][],
  currCols: readonly ColumnInfo[],
  currRows: readonly unknown[][],
  sharedColumns?: readonly string[]
): string[] {
  if (snapRows.length === 0 || currRows.length === 0) return [];
  const shared =
    sharedColumns ?? alignDiffColumns(snapCols, currCols).sharedColumns;
  if (shared.length === 0) return [];

  const tier1: string[] = [];
  const tier2: string[] = [];
  for (const name of shared) {
    if (IN_MEMORY_EXACT_KEY_RE.test(name)) tier1.push(name);
    else if (IN_MEMORY_SUFFIX_KEY_RE.test(name)) tier2.push(name);
  }
  const candidates = [...tier1, ...tier2].slice(0, 3);
  if (candidates.length === 0) return [];

  const isUniqueNonNull = (
    rows: readonly unknown[][],
    colIdx: number
  ): boolean => {
    if (colIdx < 0) return false;
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const val = rows[i]?.[colIdx];
      if (val === null || val === undefined) return false;
      const key = String(val);
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  };

  for (const col of candidates) {
    const leftIdx = snapCols.findIndex((c) => c.name === col);
    const rightIdx = currCols.findIndex((c) => c.name === col);
    if (
      isUniqueNonNull(snapRows, leftIdx) &&
      isUniqueNonNull(currRows, rightIdx)
    ) {
      return [col];
    }
  }
  return [];
}

export function computeTableDiff(
  snapCols: readonly ColumnInfo[],
  snapRows: readonly unknown[][],
  currCols: readonly ColumnInfo[],
  currRows: readonly unknown[][],
  opts?: TableDiffOptions
): TableDiffResult {
  const aligned = alignDiffColumns(snapCols, currCols);
  const columns: DiffColumnInfo[] = aligned.columns.map(
    ({ name, type, status, oldType }) => ({
      name,
      type,
      ...(status ? { status } : {}),
      ...(oldType !== undefined ? { oldType } : {}),
    })
  );

  const sharedSet = new Set(aligned.sharedColumns);
  const keyColumns: string[] = [];
  if (opts?.keyColumns) {
    const seen = new Set<string>();
    for (const k of opts.keyColumns) {
      if (sharedSet.has(k) && !seen.has(k)) {
        seen.add(k);
        keyColumns.push(k);
      }
    }
  }

  let added = 0;
  let removed = 0;
  let changed = 0;
  let unchanged = 0;

  if (keyColumns.length === 0) {
    const rows: DiffRow[] = [];
    const maxRows = Math.max(snapRows.length, currRows.length);
    for (let i = 0; i < maxRows; i++) {
      const snapRow = snapRows[i] as unknown[] | undefined;
      const currRow = currRows[i] as unknown[] | undefined;

      if (!snapRow && currRow) {
        added++;
        rows.push({
          rowIndex: i,
          status: "added",
          cells: buildDiffRowCells(aligned.columns, undefined, currRow),
        });
      } else if (snapRow && !currRow) {
        removed++;
        rows.push({
          rowIndex: i,
          status: "removed",
          cells: buildDiffRowCells(aligned.columns, snapRow, undefined),
        });
      } else if (snapRow && currRow) {
        const dr = buildMatchedDiffRow(i, aligned.columns, snapRow, currRow);
        if (dr.status === "changed") changed++;
        else unchanged++;
        rows.push(dr);
      }
    }

    return {
      columns,
      rows,
      summary: { added, removed, changed, unchanged },
      schemaChanges: aligned.schemaChanges,
      sharedColumns: aligned.sharedColumns,
      keyColumns: [],
    };
  }

  const alignedByName = new Map<string, AlignedDiffColumn>();
  for (const col of aligned.columns) {
    if (col.leftIdx >= 0 && col.rightIdx >= 0 && !alignedByName.has(col.name)) {
      alignedByName.set(col.name, col);
    }
  }
  const leftKeyIndices = keyColumns.map((k) => alignedByName.get(k)!.leftIdx);
  const rightKeyIndices = keyColumns.map((k) => alignedByName.get(k)!.rightIdx);

  let duplicateKeys = false;
  const leftOccCounts = new Map<string, number>();
  const leftMap = new Map<
    string,
    { rowIndex: number; row: readonly unknown[] }
  >();
  for (let i = 0; i < snapRows.length; i++) {
    const row = snapRows[i];
    const baseKey = encodeDiffKeyTuple(row, leftKeyIndices);
    const occ = (leftOccCounts.get(baseKey) ?? 0) + 1;
    leftOccCounts.set(baseKey, occ);
    if (occ > 1) duplicateKeys = true;
    leftMap.set(`${baseKey}#${occ}`, { rowIndex: i, row });
  }

  const rightOccCounts = new Map<string, number>();
  const matchedLeftKeys = new Set<string>();
  const entries: { sortPos: number; order: number; diffRow: DiffRow }[] = [];

  for (let i = 0; i < currRows.length; i++) {
    const currRow = currRows[i];
    const baseKey = encodeDiffKeyTuple(currRow, rightKeyIndices);
    const occ = (rightOccCounts.get(baseKey) ?? 0) + 1;
    rightOccCounts.set(baseKey, occ);
    if (occ > 1) duplicateKeys = true;
    const composite = `${baseKey}#${occ}`;
    const leftEntry = leftMap.get(composite);
    if (leftEntry) {
      matchedLeftKeys.add(composite);
      const dr = buildMatchedDiffRow(
        i,
        aligned.columns,
        leftEntry.row,
        currRow
      );
      if (dr.status === "changed") changed++;
      else unchanged++;
      entries.push({ sortPos: i, order: 1, diffRow: dr });
    } else {
      added++;
      entries.push({
        sortPos: i,
        order: 1,
        diffRow: {
          rowIndex: i,
          status: "added",
          cells: buildDiffRowCells(aligned.columns, undefined, currRow),
        },
      });
    }
  }

  for (const [composite, leftEntry] of leftMap) {
    if (matchedLeftKeys.has(composite)) continue;
    removed++;
    entries.push({
      sortPos: leftEntry.rowIndex,
      order: 0,
      diffRow: {
        rowIndex: leftEntry.rowIndex,
        status: "removed",
        cells: buildDiffRowCells(aligned.columns, leftEntry.row, undefined),
      },
    });
  }

  entries.sort((a, b) =>
    a.sortPos !== b.sortPos ? a.sortPos - b.sortPos : a.order - b.order
  );

  return {
    columns,
    rows: entries.map((e) => e.diffRow),
    summary: { added, removed, changed, unchanged },
    schemaChanges: aligned.schemaChanges,
    sharedColumns: aligned.sharedColumns,
    keyColumns,
    ...(duplicateKeys ? { duplicateKeys: true } : {}),
  };
}
