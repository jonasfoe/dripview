import {
  getColumnTypeFamily,
  type ColumnFilterOp,
  type SortDir,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import type { CellPreviewController } from "./cellPreview";
import type { UiChrome, WebviewElements } from "./dom";
import type { EditorController } from "./editor";
import type { SelectionController } from "./selection";
import {
  buildQueryFromClause,
  getActiveFilters,
  getColWidthKey,
  getResultId,
  getSortState,
  isCellTruncated,
  quoteIdentSql,
  type ViewerState,
} from "./state";

export interface GridMenusController {
  showColumnContextMenu(
    pos: { x: number; y: number },
    colName: string,
    colIdx?: number,
    tableName?: string
  ): void;
  showCellContextMenu(e: MouseEvent, ri: number, ci: number): void;
  showRowContextMenu(e: MouseEvent, ri: number): void;
}

export function createGridMenusController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  editor: EditorController;
  ui: UiChrome;
  selection: SelectionController;
  cellPreview: CellPreviewController;
  modKey: string;
  applyColumnSort: (colName: string, nextDir: SortDir | null) => void;
  toggleColumnVisual: (colName: string, mode: "bars" | "pills") => void;
  runValueCountsForColumn: (colName: string) => void;
  onApplyFilter: (filter: {
    column: string;
    op: ColumnFilterOp;
    value?: string;
    columnType?: string;
  }) => void;
  onClearColumnFilters: (column: string) => void;
  onOpenFilterPopover: (opts: {
    anchorRect: { left: number; top: number; bottom: number };
    column: string;
    columnType: string;
  }) => void;
  onInspectColumn: (colName: string, tableName?: string, colIdx?: number) => void;
  onAppendUndoRedoMenu: (menu: HTMLElement) => void;
}): GridMenusController {
  const {
    state,
    els,
    bridge,
    editor,
    ui,
    selection,
    cellPreview,
    modKey,
    applyColumnSort,
    toggleColumnVisual,
    runValueCountsForColumn,
    onApplyFilter,
    onClearColumnFilters,
    onOpenFilterPopover,
    onInspectColumn,
    onAppendUndoRedoMenu,
  } = deps;

  function showColumnContextMenu(
    pos: { x: number; y: number },
    colName: string,
    colIdx?: number,
    tableName?: string
  ): void {
    ui.closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu";
    const dialect = state.engineState.sqlDialect;
    const qCol = quoteIdentSql(colName, dialect);
    const { sortColumn, sortDir } = getSortState(state.source);
    const resultId = getResultId(state.source);

    if (colIdx !== undefined) {
      ui.addContextMenuItem(menu, "Inspect column", () => {
        onInspectColumn(colName, undefined, colIdx);
      });
      ui.addContextMenuSeparator(menu);

      const isSortedCol = sortColumn === colName;
      ui.addContextMenuItem(
        menu,
        `${isSortedCol && sortDir === "ASC" ? "✓ " : ""}Sort ascending`,
        () => applyColumnSort(colName, "ASC")
      );
      ui.addContextMenuItem(
        menu,
        `${isSortedCol && sortDir === "DESC" ? "✓ " : ""}Sort descending`,
        () => applyColumnSort(colName, "DESC")
      );
      if (isSortedCol) {
        ui.addContextMenuItem(menu, "Clear sort", () =>
          applyColumnSort(colName, null)
        );
      }

      const colType = state.columns[colIdx]?.type ?? "";
      const fromClause = buildQueryFromClause(
        state.source,
        state.schemaTables,
        dialect
      );
      ui.addContextMenuSeparator(menu);
      ui.addContextMenuItem(menu, "Filter by value…", () => {
        const th = els.dataGrid.querySelector(
          `thead th[data-col-idx="${colIdx}"]`
        ) as HTMLElement | null;
        const rect = th?.getBoundingClientRect();
        onOpenFilterPopover({
          anchorRect: rect
            ? { left: rect.left, top: rect.top, bottom: rect.bottom }
            : { left: pos.x, top: pos.y, bottom: pos.y },
          column: colName,
          columnType: colType,
        });
      });
      ui.addContextMenuItem(menu, "Filter: Exclude NULLs", () => {
        onApplyFilter({
          column: colName,
          op: "is_not_null",
          columnType: colType,
        });
      });
      ui.addContextMenuItem(menu, "Filter: Only NULLs", () => {
        onApplyFilter({
          column: colName,
          op: "is_null",
          columnType: colType,
        });
      });
      if (getActiveFilters(state.source).some((f) => f.column === colName)) {
        const previewCol =
          colName.length > 20 ? colName.slice(0, 20) + "…" : colName;
        ui.addContextMenuItem(menu, `Clear filter on "${previewCol}"`, () => {
          onClearColumnFilters(colName);
        });
      }
      if (fromClause) {
        ui.addContextMenuSeparator(menu);
        ui.addContextMenuItem(menu, "Value counts (GROUP BY)", () => {
          runValueCountsForColumn(colName);
        });
      }

      ui.addContextMenuSeparator(menu);
      const visKey = getColWidthKey(state.source, colName);
      const currentVisual = state.layout.columnVisuals.get(visKey);
      const colFamily = getColumnTypeFamily(state.columns[colIdx]?.type ?? "");
      if (colFamily === "number") {
        ui.addContextMenuItem(
          menu,
          `${currentVisual === "bars" ? "✓ " : ""}Show data bars`,
          () => toggleColumnVisual(colName, "bars")
        );
      }
      ui.addContextMenuItem(
        menu,
        `${currentVisual === "pills" ? "✓ " : ""}Color by value (pills)`,
        () => toggleColumnVisual(colName, "pills")
      );

      ui.addContextMenuSeparator(menu);
      const hasRows = state.rows.length > 0;
      const colRange = {
        minRow: 0,
        maxRow: Math.max(0, state.rows.length - 1),
        minCol: colIdx,
        maxCol: colIdx,
      };
      ui.addContextMenuItem(
        menu,
        "Select column (page)",
        () => selection.selectColumn(colIdx, false),
        "Select all cells in this column on the current page (Alt+Click header, or Ctrl/Cmd+Space)",
        { disabled: !hasRows, shortcut: "Alt+Click" }
      );
      ui.addContextMenuSubmenu(menu, "Copy", (sub) => {
        ui.addContextMenuItem(sub, "Column name", () => {
          void navigator.clipboard.writeText(colName);
        });
        ui.addContextMenuSeparator(sub);
        ui.addContextMenuItem(
          sub,
          "Values (page)",
          () => {
            bridge.postMessage({
              type: "copyColumn",
              resultId: resultId ?? undefined,
              col: colIdx,
              unique: false,
            });
          },
          undefined,
          { disabled: !hasRows }
        );
        ui.addContextMenuItem(
          sub,
          "Values with header (page)",
          () => {
            bridge.postMessage({
              type: "copyRange",
              resultId: resultId ?? undefined,
              range: colRange,
              includeHeaders: true,
              format: "tsv",
            });
          },
          undefined,
          { disabled: !hasRows }
        );
        ui.addContextMenuItem(
          sub,
          "Unique values (page)",
          () => {
            bridge.postMessage({
              type: "copyColumn",
              resultId: resultId ?? undefined,
              col: colIdx,
              unique: true,
            });
          },
          undefined,
          { disabled: !hasRows }
        );
        ui.addContextMenuSeparator(sub);
        ui.addContextMenuItem(
          sub,
          "As JSON (page)",
          () => {
            bridge.postMessage({
              type: "copyRange",
              resultId: resultId ?? undefined,
              range: colRange,
              includeHeaders: true,
              format: "json",
            });
          },
          undefined,
          { disabled: !hasRows }
        );
        ui.addContextMenuItem(
          sub,
          "As CSV (page)",
          () => {
            bridge.postMessage({
              type: "copyRange",
              resultId: resultId ?? undefined,
              range: colRange,
              includeHeaders: true,
              format: "csv",
            });
          },
          undefined,
          { disabled: !hasRows }
        );
      });
      ui.addContextMenuSeparator(menu);
    } else if (tableName) {
      ui.addContextMenuItem(menu, "Inspect column", () => {
        onInspectColumn(colName, tableName);
      });
      ui.addContextMenuSeparator(menu);
    }

    ui.addContextMenuItem(menu, `Insert ${qCol} in editor`, () => {
      editor.insertAtCursor(qCol);
    });
    if (colIdx === undefined) {
      ui.addContextMenuItem(menu, "Copy column name", () => {
        void navigator.clipboard.writeText(colName);
      });
    }

    if (state.hasDripGrep) {
      ui.addContextMenuSeparator(menu);
      const preview =
        colName.length > 28 ? colName.slice(0, 28) + "…" : colName;
      ui.addContextMenuItem(
        menu,
        `Search column ${preview} in DripGrep`,
        () => {
          bridge.postMessage({
            type: "searchColumnInDripGrep",
            column: colName,
          });
        },
        `Search schema for column "${colName}" across workspace datasets in DripGrep`
      );
    }

    onAppendUndoRedoMenu(menu);
    ui.mountContextMenu(menu, pos, true);
  }

  function showCellContextMenu(e: MouseEvent, ri: number, ci: number): void {
    ui.closeContextMenu();
    const value = state.rows[ri]?.[ci];
    const col = state.columns[ci];
    const isNull = value === null || value === undefined;
    const rawValue = isNull ? "NULL" : String(value);
    const resultId = getResultId(state.source);
    const truncated = isCellTruncated(state, ri, ci) && resultId !== null;

    const menu = document.createElement("div");
    menu.className = "context-menu";

    const range = selection.getSelectionRange();
    const hasMultiSelection = Boolean(
      range &&
        (range.maxRow > range.minRow || range.maxCol > range.minCol) &&
        selection.isCellInSelection(ri, ci)
    );
    if (hasMultiSelection) {
      ui.addContextMenuItem(
        menu,
        "Copy selection",
        () => {
          selection.copySelectedRange(false, "tsv");
        },
        "Copy selected cells as TSV",
        { shortcut: `${modKey}+C` }
      );
      ui.addContextMenuItem(
        menu,
        "Copy selection with headers",
        () => {
          selection.copySelectedRange(true, "tsv");
        },
        "Copy selected cells with column headers as TSV",
        { shortcut: `${modKey}+Shift+C` }
      );
      ui.addContextMenuSubmenu(menu, "Copy selection as", (sub) => {
        ui.addContextMenuItem(sub, "JSON", () => {
          selection.copySelectedRange(true, "json");
        });
        ui.addContextMenuItem(sub, "CSV (with headers)", () => {
          selection.copySelectedRange(true, "csv");
        });
      });
      ui.addContextMenuSeparator(menu);
    }

    ui.addContextMenuItem(menu, "Copy value", () => {
      if (truncated && resultId !== null) {
        cellPreview.requestTruncatedCellAction({
          resultId,
          row: ri,
          col: ci,
          columnName: col?.name ?? "",
          action: "copy",
        });
      } else {
        void navigator.clipboard.writeText(rawValue);
      }
    });

    if (col?.name && !isNull) {
      ui.addContextMenuItem(menu, "Copy column:value", () => {
        if (truncated && resultId !== null) {
          cellPreview.requestTruncatedCellAction({
            resultId,
            row: ri,
            col: ci,
            columnName: col.name,
            action: "copyPair",
          });
        } else {
          void navigator.clipboard.writeText(`${col.name}:${rawValue}`);
        }
      });
    }

    ui.addContextMenuItem(menu, "Inspect value", () => {
      cellPreview.openCellPreview(ri, ci);
    });

    if (col?.name && state.source.kind !== "empty") {
      ui.addContextMenuSeparator(menu);
      if (isNull) {
        ui.addContextMenuItem(menu, `Filter: ${col.name} IS NULL`, () => {
          onApplyFilter({
            column: col.name,
            op: "is_null",
            columnType: col.type,
          });
        });
        ui.addContextMenuItem(menu, `Exclude: ${col.name} IS NOT NULL`, () => {
          onApplyFilter({
            column: col.name,
            op: "is_not_null",
            columnType: col.type,
          });
        });
      } else {
        const valPreview =
          rawValue.length > 24 ? rawValue.slice(0, 24) + "…" : rawValue;
        ui.addContextMenuItem(
          menu,
          `Filter: ${col.name} = ${valPreview}`,
          () => {
            if (truncated && resultId !== null) {
              cellPreview.requestTruncatedCellAction({
                resultId,
                row: ri,
                col: ci,
                columnName: col.name,
                action: "filterEq",
              });
            } else {
              onApplyFilter({
                column: col.name,
                op: "eq",
                value: rawValue,
                columnType: col.type,
              });
            }
          },
          `Filter where ${col.name} = ${rawValue}`
        );
        ui.addContextMenuItem(
          menu,
          `Exclude: ${col.name} != ${valPreview}`,
          () => {
            if (truncated && resultId !== null) {
              cellPreview.requestTruncatedCellAction({
                resultId,
                row: ri,
                col: ci,
                columnName: col.name,
                action: "filterNeq",
              });
            } else {
              onApplyFilter({
                column: col.name,
                op: "neq",
                value: rawValue,
                columnType: col.type,
              });
            }
          },
          `Exclude where ${col.name} = ${rawValue}`
        );
      }
    }

    if (state.hasDripGrep && col?.name) {
      ui.addContextMenuSeparator(menu);

      if (cellPreview.canSearchCell(col, value)) {
        const preview =
          rawValue.length > 24 ? rawValue.slice(0, 24) + "…" : rawValue;
        ui.addContextMenuItem(
          menu,
          `Search ${col.name}:${preview} in DripGrep`,
          () => {
            if (truncated && resultId !== null) {
              cellPreview.requestTruncatedCellAction({
                resultId,
                row: ri,
                col: ci,
                columnName: col.name,
                action: "search",
              });
            } else {
              bridge.postMessage({
                type: "searchInDripGrep",
                column: col.name,
                value: rawValue,
              });
            }
          },
          `Search ${col.name}:${rawValue} across workspace datasets in DripGrep`
        );
      }

      const colPreview =
        col.name.length > 24 ? col.name.slice(0, 24) + "…" : col.name;
      ui.addContextMenuItem(
        menu,
        `Search column ${colPreview} in DripGrep`,
        () => {
          bridge.postMessage({
            type: "searchColumnInDripGrep",
            column: col.name,
          });
        },
        `Search schema for column "${col.name}" across workspace datasets in DripGrep`
      );
    }

    onAppendUndoRedoMenu(menu);
    ui.mountContextMenu(menu, { x: e.clientX, y: e.clientY }, true);
  }

  function showRowContextMenu(e: MouseEvent, _ri: number): void {
    ui.closeContextMenu();
    const range = selection.getSelectionRange();
    const rowCount = range ? range.maxRow - range.minRow + 1 : 1;
    const noun = rowCount === 1 ? "row" : `${rowCount} rows`;

    const menu = document.createElement("div");
    menu.className = "context-menu";

    ui.addContextMenuItem(
      menu,
      `Copy ${noun} with headers`,
      () => {
        selection.copySelectedRange(true, "tsv");
      },
      `Copy ${noun} with column headers as TSV`,
      { shortcut: `${modKey}+Shift+C` }
    );
    ui.addContextMenuItem(
      menu,
      `Copy ${noun}`,
      () => {
        selection.copySelectedRange(false, "tsv");
      },
      `Copy ${noun} as TSV`,
      { shortcut: `${modKey}+C` }
    );
    ui.addContextMenuSubmenu(menu, `Copy ${noun} as`, (sub) => {
      ui.addContextMenuItem(sub, "JSON", () => {
        selection.copySelectedRange(true, "json");
      });
      ui.addContextMenuItem(sub, "CSV (with headers)", () => {
        selection.copySelectedRange(true, "csv");
      });
    });

    ui.mountContextMenu(menu, { x: e.clientX, y: e.clientY }, true);
  }

  return {
    showColumnContextMenu,
    showCellContextMenu,
    showRowContextMenu,
  };
}
