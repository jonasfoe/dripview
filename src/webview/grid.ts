import {
  PAGE_SIZE_OPTIONS,
  formatByteSize,
  getColumnTypeFamily,
  type ColumnFilterOp,
  type ColumnInfo,
  type SortDir,
  type TableCountUpdatedMsg,
  type ViewerSettings,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import type { CellPreviewController } from "./cellPreview";
import { esc, formatTime, type UiChrome, type WebviewElements } from "./dom";
import type { EditorController } from "./editor";
import type { SelectionController } from "./selection";
import type { SparklinesController } from "./sparklines";
import {
  VIRTUAL_ROW_HEIGHT,
  VIRTUAL_THRESHOLD,
  buildQueryFromClause,
  canExportSource,
  canSortSource,
  clearHighlightTarget,
  computeCellBarGeometry,
  computeColWidth,
  computeColumnBarScale,
  computeColumnCenterScrollLeft,
  computeRowCenterScrollTop,
  computeVirtualWindow,
  getActiveFilters,
  getActiveTable,
  getCategoryColorIndex,
  getCellClass,
  getColWidthKey,
  getContextTable,
  getResultId,
  getSortState,
  isCellTruncated,
  isHighlightedCell,
  isTruncatedSource,
  quoteIdentSql,
  type ColumnBarScale,
  type ColumnTextMeasurer,
  type ColumnVisualMode,
  type ViewerState,
  type VirtualWindow,
} from "./state";

export interface GridController {
  applySettings(settings: ViewerSettings): void;
  renderGrid(): void;
  rerenderPreservingScroll(): void;
  renderStatusBar(): void;
  renderPagination(): void;
  shouldShowPagination(): boolean;
  handleTableCountUpdated(msg: TableCountUpdatedMsg): void;
  focusColumn(colName: string): boolean;
  clearHighlight(): void;
  applyColumnSort(colName: string, nextDir: SortDir | null): void;
  toggleColumnVisual(colName: string, mode: "bars" | "pills"): void;
  runValueCountsForColumn(colName: string): void;
  syncInspectedColumnHeader(): void;
  showColumnContextMenu(
    pos: { x: number; y: number },
    colName: string,
    colIdx?: number,
    tableName?: string
  ): void;
  showCellContextMenu(e: MouseEvent, ri: number, ci: number): void;
  showRowContextMenu(e: MouseEvent, ri: number): void;
}

export function createGridController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  editor: EditorController;
  ui: UiChrome;
  selection: SelectionController;
  cellPreview: CellPreviewController;
  sparklines: SparklinesController;
  modKey: string;
  onSelectTable: (table: string) => void;
  onRunQuery: () => void;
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
  onBeforeSort: (colName: string, nextDir: SortDir | null) => void;
  onInspectColumn: (colName: string, tableName?: string) => void;
  onAppendUndoRedoMenu: (menu: HTMLElement) => void;
}): GridController {
  const {
    state,
    els,
    bridge,
    editor,
    ui,
    selection,
    cellPreview,
    sparklines,
    modKey,
    onSelectTable,
    onRunQuery,
    onApplyFilter,
    onClearColumnFilters,
    onOpenFilterPopover,
    onBeforeSort,
    onInspectColumn,
    onAppendUndoRedoMenu,
  } = deps;

  let measureCtx: CanvasRenderingContext2D | null | undefined;
  let hoveredColIdx: number | null = null;
  let renderedWindow: VirtualWindow = {
    start: 0,
    end: 0,
    topSpacerPx: 0,
    bottomSpacerPx: 0,
    virtualized: false,
  };
  let cachedColVisuals: (ColumnVisualMode | undefined)[] = [];
  let cachedColBarScales: (ColumnBarScale | null)[] = [];
  let cachedRowOffset = 0;
  let scrollRafId: number | null = null;
  let pendingHighlightScroll = false;

  function rerenderPreservingScroll(): void {
    if (state.columns.length > 0 && state.activeView === "table") {
      const prevTop = els.gridContainer.scrollTop;
      const prevLeft = els.gridContainer.scrollLeft;
      renderGrid();
      els.gridContainer.scrollTop = prevTop;
      els.gridContainer.scrollLeft = prevLeft;
    }
  }

  function setHoveredColumn(nextIdx: number | null): void {
    if (nextIdx === hoveredColIdx) return;
    if (hoveredColIdx !== null) {
      els.dataGrid
        .querySelector(`thead th[data-col-idx="${hoveredColIdx}"]`)
        ?.classList.remove("col-hover");
    }
    hoveredColIdx = nextIdx;
    if (nextIdx !== null) {
      els.dataGrid
        .querySelector(`thead th[data-col-idx="${nextIdx}"]`)
        ?.classList.add("col-hover");
    }
  }

  els.dataGrid.addEventListener("mouseover", (e: MouseEvent) => {
    if (!state.settings.columnHoverHighlight) {
      setHoveredColumn(null);
      return;
    }
    const target = (e.target as HTMLElement | null)?.closest(
      "td[data-col], th[data-col-idx]"
    ) as HTMLElement | null;
    if (!target) {
      setHoveredColumn(null);
      return;
    }
    const raw =
      target.getAttribute("data-col") ?? target.getAttribute("data-col-idx");
    const idx = raw !== null ? parseInt(raw, 10) : NaN;
    setHoveredColumn(Number.isFinite(idx) && idx >= 0 ? idx : null);
  });

  els.dataGrid.addEventListener("mouseleave", () => {
    setHoveredColumn(null);
  });

  function createGridTextMeasurer(): ColumnTextMeasurer | undefined {
    if (measureCtx === undefined) {
      const canvas = document.createElement("canvas");
      measureCtx = canvas.getContext("2d");
    }
    const ctx = measureCtx;
    if (!ctx) return undefined;
    const fontFamily = getComputedStyle(els.dataGrid).fontFamily || "sans-serif";
    const headerFont = `600 12px ${fontFamily}`;
    const typeFont = `400 10px ${fontFamily}`;
    const cellFont = `400 12px ${fontFamily}`;
    let lastRole: "header" | "type" | "cell" | null = null;
    return (text, role) => {
      if (role !== lastRole) {
        ctx.font =
          role === "header"
            ? headerFont
            : role === "type"
              ? typeFont
              : cellFont;
        lastRole = role;
      }
      return ctx.measureText(text).width;
    };
  }

  function updateGridTotalWidth(): void {
    let total = state.layout.currentRowNumWidth;
    for (const w of state.layout.currentColWidths) {
      total += w;
    }
    els.dataGrid.style.setProperty("--grid-cols-w", `${total}px`);
  }

  function calcColWidth(
    col: ColumnInfo,
    colIdx: number,
    measurer?: ColumnTextMeasurer
  ): number {
    return computeColWidth(
      col,
      colIdx,
      state.rows,
      state.settings.maxAutoColumnWidth,
      measurer
    );
  }

  function applySettings(settings: ViewerSettings): void {
    const widthChanged =
      state.settings.maxAutoColumnWidth !== settings.maxAutoColumnWidth;
    const sparklinesChanged =
      !state.sparklines.userOverridden &&
      state.sparklines.visible !== settings.columnSparklines;
    state.settings = { ...settings };
    if (!state.sparklines.userOverridden) {
      state.sparklines.visible = settings.columnSparklines;
      sparklines.syncButton();
    }
    els.dataGrid.classList.toggle(
      "no-type-coloring",
      !settings.semanticTypeColoring
    );
    els.tableList.classList.toggle(
      "no-type-coloring",
      !settings.semanticTypeColoring
    );
    if (!settings.columnHoverHighlight) {
      setHoveredColumn(null);
    }
    if (
      (widthChanged || sparklinesChanged) &&
      state.columns.length > 0 &&
      state.activeView === "table"
    ) {
      rerenderPreservingScroll();
      if (sparklinesChanged && sparklines.isEffectiveVisible()) {
        sparklines.requestForCurrentResult();
      }
    }
  }

  function fitColWidth(col: ColumnInfo, colIdx: number): number {
    return computeColWidth(
      col,
      colIdx,
      state.rows,
      720,
      createGridTextMeasurer(),
      500
    );
  }

  function applyColumnSort(colName: string, nextDir: SortDir | null): void {
    if (!canSortSource(state.source)) return;
    if (state.source.kind === "empty") return;

    onBeforeSort(colName, nextDir);
    const sortColumn = nextDir ? colName : null;
    const sortDir: SortDir = nextDir ?? "ASC";
    clearHighlightTarget(state);
    ui.showLoading();

    if (state.source.kind === "table") {
      state.isLoadingResult = true;
      bridge.postMessage({
        type: "selectTable",
        table: state.source.table,
        page: 0,
        pageSize: state.pageSize,
        sortColumn,
        sortDir,
        filters: state.source.filters,
      });
    } else if (state.source.resultId !== null) {
      bridge.postMessage({
        type: "sortQueryResult",
        resultId: state.source.resultId,
        sortColumn,
        sortDir,
      });
    }
  }

  function initSortHeaders(): void {
    if (!canSortSource(state.source)) return;
    els.dataGrid.querySelectorAll("th.col-sortable").forEach((th) => {
      th.addEventListener("click", (e) => {
        if (state.layout.justResizedColumn) return;
        if ((e as MouseEvent).altKey) return;
        const target = e.target as HTMLElement;
        if (target.closest(".col-resizer, .col-inspect-btn")) {
          return;
        }

        const idx = parseInt(th.getAttribute("data-col-idx") ?? "0", 10);
        const colName = state.columns[idx]?.name;
        if (!colName) return;

        const { sortColumn, sortDir } = getSortState(state.source);
        let nextDir: SortDir | null;
        if (sortColumn === colName) {
          nextDir = sortDir === "ASC" ? "DESC" : null;
        } else {
          nextDir = "ASC";
        }
        applyColumnSort(colName, nextDir);
      });
    });
  }

  function initColumnResize(): void {
    els.dataGrid.querySelectorAll(".col-resizer").forEach((resizer) => {
      resizer.addEventListener("mousedown", (e: Event) => {
        const me = e as MouseEvent;
        me.preventDefault();
        me.stopPropagation();
        const th = (resizer as HTMLElement).parentElement!;
        const colIdx = th.getAttribute("data-col-idx");
        const parsedIdx = colIdx !== null ? parseInt(colIdx, 10) : -1;
        const colName =
          parsedIdx >= 0 ? state.columns[parsedIdx]?.name : undefined;
        const startX = me.pageX;
        const startWidth = th.offsetWidth;
        state.layout.justResizedColumn = true;
        (resizer as HTMLElement).classList.add("active");

        function onMove(ev: MouseEvent): void {
          const newWidth = Math.max(50, startWidth + (ev.pageX - startX));
          if (colIdx !== null && parsedIdx >= 0) {
            els.dataGrid.style.setProperty(
              `--col-w-${colIdx}`,
              `${newWidth}px`
            );
            state.layout.currentColWidths[parsedIdx] = newWidth;
            updateGridTotalWidth();
            sparklines.updateNarrowClass(th, newWidth);
            if (colName) {
              state.layout.manualColWidths.set(
                getColWidthKey(state.source, colName),
                newWidth
              );
            }
          } else {
            th.style.width = newWidth + "px";
            th.style.minWidth = newWidth + "px";
            th.style.maxWidth = newWidth + "px";
          }
        }
        function onUp(): void {
          (resizer as HTMLElement).classList.remove("active");
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          setTimeout(() => {
            state.layout.justResizedColumn = false;
          }, 0);
        }
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });

      resizer.addEventListener("dblclick", (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        const th = (resizer as HTMLElement).parentElement!;
        const colIdxAttr = th.getAttribute("data-col-idx");
        const idx = colIdxAttr !== null ? parseInt(colIdxAttr, 10) : -1;
        const col = idx >= 0 ? state.columns[idx] : undefined;
        if (!col || colIdxAttr === null) return;
        const fitted = fitColWidth(col, idx);
        els.dataGrid.style.setProperty(`--col-w-${colIdxAttr}`, `${fitted}px`);
        state.layout.currentColWidths[idx] = fitted;
        updateGridTotalWidth();
        sparklines.updateNarrowClass(th, fitted);
        state.layout.manualColWidths.set(
          getColWidthKey(state.source, col.name),
          fitted
        );
      });
    });
  }

  function toggleColumnVisual(colName: string, mode: "bars" | "pills"): void {
    const visKey = getColWidthKey(state.source, colName);
    const currentVisual = state.layout.columnVisuals.get(visKey);
    if (currentVisual === mode) {
      state.layout.columnVisuals.delete(visKey);
    } else {
      state.layout.columnVisuals.set(visKey, mode);
    }
    renderGrid();
  }

  function runValueCountsForColumn(colName: string): void {
    const dialect = state.engineState.sqlDialect;
    const fromClause = buildQueryFromClause(
      state.source,
      state.schemaTables,
      dialect
    );
    if (!fromClause) return;
    const qCol = quoteIdentSql(colName, dialect);
    editor.setValue(
      `SELECT ${qCol}, COUNT(*) AS count\nFROM ${fromClause}\nGROUP BY ${qCol}\nORDER BY count DESC`
    );
    state.editorDirty = true;
    onRunQuery();
  }

  function syncInspectedColumnHeader(): void {
    els.dataGrid
      .querySelectorAll<HTMLButtonElement>(".col-inspect-btn")
      .forEach((btn) => {
        const idx = parseInt(btn.getAttribute("data-col-idx") ?? "-1", 10);
        const colName = idx >= 0 ? state.columns[idx]?.name : undefined;
        const active = Boolean(
          state.inspector.open && colName && state.inspector.column === colName
        );
        btn.classList.toggle("active", active);
      });
  }

  function initColumnInspectButtons(): void {
    els.dataGrid
      .querySelectorAll<HTMLButtonElement>(".col-inspect-btn")
      .forEach((btn) => {
        btn.addEventListener("click", (e) => {
          if (e.altKey) return;
          e.preventDefault();
          e.stopPropagation();
          const idx = parseInt(btn.getAttribute("data-col-idx") ?? "-1", 10);
          const colName = idx >= 0 ? state.columns[idx]?.name : undefined;
          if (colName) {
            onInspectColumn(colName);
          }
        });
      });
  }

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
        onInspectColumn(colName);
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

  function initColumnHeaderContextMenu(): void {
    els.dataGrid.querySelectorAll("th[data-col-idx]").forEach((th) => {
      th.addEventListener("contextmenu", (e) => {
        const target = e.target as HTMLElement;
        if (target.classList.contains("col-resizer")) return;
        const me = e as MouseEvent;
        me.preventDefault();
        me.stopPropagation();
        const idx = parseInt(th.getAttribute("data-col-idx") ?? "-1", 10);
        const colName = state.columns[idx]?.name;
        if (!colName) return;
        showColumnContextMenu({ x: me.clientX, y: me.clientY }, colName, idx);
      });
    });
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

  function renderRowsRangeHtml(
    start: number,
    end: number,
    topSpacerPx: number,
    bottomSpacerPx: number
  ): string {
    const totalColSpan = state.columns.length + 2;
    const highlightRow = state.highlight?.row ?? null;
    let html = "";
    if (topSpacerPx > 0) {
      html += `<tr class="virtual-spacer" aria-hidden="true"><td colspan="${totalColSpan}" style="height:${topSpacerPx}px"></td></tr>`;
    }
    for (let ri = start; ri < end; ri++) {
      const row = state.rows[ri] as unknown[];
      const isHighlightedRow = highlightRow !== null && ri === highlightRow;
      const classes: string[] = [];
      if (ri % 2 === 1) classes.push("row-even");
      if (isHighlightedRow) classes.push("row-highlight");
      const classAttr = classes.length > 0 ? ` class="${classes.join(" ")}"` : "";

      html += `<tr data-row="${ri}"${classAttr}>`;
      html += `<td class="row-num" data-row="${ri}">${cachedRowOffset + ri + 1}</td>`;
      for (let ci = 0; ci < row.length; ci++) {
        const cell = row[ci];
        const dataAttrs = `data-row="${ri}" data-col="${ci}"`;
        const isHighlightedCol = isHighlightedCell(state, ri, ci);
        const hiClass = isHighlightedCol ? " cell-highlight" : "";
        const truncated = isCellTruncated(state, ri, ci);
        const truncClass = truncated ? " cell-truncated" : "";
        const truncTitle = truncated
          ? ' title="Truncated — double-click to inspect full value"'
          : "";
        if (cell === null || cell === undefined) {
          html += `<td class="cell-null cell-clickable${hiClass}" ${dataAttrs}><span class="null-pill">NULL</span></td>`;
        } else {
          const cls = getCellClass(cell, state.columns[ci]);
          const imageBadge = state.imageCellMap.get(`${ri}:${ci}`);
          if (imageBadge) {
            const shortPath = imageBadge.path
              ? imageBadge.path.replace(/\\/g, "/").split("/").pop() || imageBadge.path
              : "";
            const dims =
              imageBadge.width && imageBadge.height
                ? ` · ${imageBadge.width}×${imageBadge.height}`
                : "";
            const sizeLabel = formatByteSize(imageBadge.byteLength);
            const pillText = `${imageBadge.formatLabel} · ${sizeLabel}${shortPath ? ` · ${shortPath}` : ""}`;
            const tip = `Click to preview image (${imageBadge.formatLabel}${dims}, ${sizeLabel}${imageBadge.path ? `, ${imageBadge.path}` : ""})`;
            html += `<td class="${cls} cell-has-image cell-clickable${hiClass}${truncClass}" ${dataAttrs} title="${esc(tip)}"><span class="cell-image-pill"><svg class="cell-image-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg><span>${esc(pillText)}</span></span></td>`;
            continue;
          }
          const text = String(cell);
          const visual = cachedColVisuals[ci];
          const barScale = cachedColBarScales[ci];
          if (visual === "bars" && barScale) {
            const geom = computeCellBarGeometry(cell, barScale);
            if (geom) {
              const barCls = geom.negative ? "cell-bar-neg" : "cell-bar-pos";
              const zeroLine = barScale.diverging
                ? `<span class="cell-bar-zero" style="left:${barScale.zeroPct.toFixed(2)}%" aria-hidden="true"></span>`
                : "";
              html += `<td class="${cls} cell-has-bar cell-clickable${hiClass}${truncClass}" ${dataAttrs}${truncTitle}><span class="cell-bar ${barCls}" style="left:${geom.leftPct.toFixed(2)}%;width:${geom.widthPct.toFixed(2)}%" aria-hidden="true"></span>${zeroLine}<span class="cell-bar-val">${esc(text)}</span></td>`;
              continue;
            }
          }
          if (visual === "pills" && text.length > 0) {
            const pillIdx = getCategoryColorIndex(text);
            html += `<td class="${cls} cell-has-pill cell-clickable${hiClass}${truncClass}" ${dataAttrs}${truncTitle}><span class="cat-pill cat-pill-${pillIdx}">${esc(text)}</span></td>`;
            continue;
          }
          html += `<td class="${cls} cell-clickable${hiClass}${truncClass}" ${dataAttrs}${truncTitle}>${esc(text)}</td>`;
        }
      }
      html += '<td class="col-spacer" aria-hidden="true"></td>';
      html += "</tr>";
    }
    if (bottomSpacerPx > 0) {
      html += `<tr class="virtual-spacer" aria-hidden="true"><td colspan="${totalColSpan}" style="height:${bottomSpacerPx}px"></td></tr>`;
    }
    return html;
  }

  function updateVirtualRows(force = false): void {
    if (
      state.activeView !== "table" ||
      state.rows.length <= VIRTUAL_THRESHOLD ||
      state.columns.length === 0
    ) {
      return;
    }
    const next = computeVirtualWindow(
      state.rows.length,
      els.gridContainer.scrollTop,
      els.gridContainer.clientHeight
    );
    if (
      !force &&
      next.start === renderedWindow.start &&
      next.end === renderedWindow.end &&
      next.virtualized === renderedWindow.virtualized
    ) {
      return;
    }
    const tbody = els.dataGrid.querySelector("tbody");
    if (!tbody) return;
    tbody.innerHTML = renderRowsRangeHtml(
      next.start,
      next.end,
      next.topSpacerPx,
      next.bottomSpacerPx
    );
    renderedWindow = next;
    selection.applySelectionVisuals();
  }

  function scheduleVirtualUpdate(): void {
    sparklines.scheduleVisibleCheck();
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      updateVirtualRows(false);
    });
  }

  function ensureRowVisible(rowIdx: number): HTMLTableRowElement | null {
    if (rowIdx < 0 || rowIdx >= state.rows.length) return null;
    if (renderedWindow.virtualized) {
      const rowTop = rowIdx * VIRTUAL_ROW_HEIGHT;
      const headerH =
        (els.dataGrid.querySelector("thead") as HTMLElement | null)
          ?.offsetHeight ?? 44;
      const viewH = Math.max(
        VIRTUAL_ROW_HEIGHT,
        els.gridContainer.clientHeight - headerH
      );
      if (rowTop < els.gridContainer.scrollTop) {
        els.gridContainer.scrollTop = rowTop;
      } else if (
        rowTop + VIRTUAL_ROW_HEIGHT >
        els.gridContainer.scrollTop + viewH
      ) {
        els.gridContainer.scrollTop = rowTop + VIRTUAL_ROW_HEIGHT - viewH;
      }
      if (rowIdx < renderedWindow.start || rowIdx >= renderedWindow.end) {
        updateVirtualRows(true);
      }
    }
    return els.dataGrid.querySelector(
      `tbody tr[data-row="${rowIdx}"]`
    ) as HTMLTableRowElement | null;
  }

  function scrollHighlightIntoView(preserveScrollTop = false): void {
    if (!state.highlight) {
      pendingHighlightScroll = false;
      if (!preserveScrollTop) {
        els.gridContainer.scrollTop = 0;
      }
      return;
    }
    if (
      els.gridContainer.clientHeight <= 0 ||
      els.gridContainer.clientWidth <= 0
    ) {
      pendingHighlightScroll = true;
      return;
    }
    pendingHighlightScroll = false;

    const highlightRow = state.highlight.row;
    if (highlightRow !== null && state.rows.length > VIRTUAL_THRESHOLD) {
      const headerH =
        (els.dataGrid.querySelector("thead") as HTMLElement | null)
          ?.offsetHeight ?? 44;
      const targetTop = computeRowCenterScrollTop(
        highlightRow,
        state.rows.length,
        els.gridContainer.clientHeight,
        headerH
      );
      els.gridContainer.scrollTop = targetTop;
      if (
        !renderedWindow.virtualized ||
        highlightRow < renderedWindow.start ||
        highlightRow >= renderedWindow.end
      ) {
        updateVirtualRows(true);
        els.gridContainer.scrollTop = targetTop;
      }
    }

    const highlightedCell = els.dataGrid.querySelector(
      "td.cell-highlight"
    ) as HTMLElement | null;
    const highlightedColHeader =
      state.highlight.column !== null
        ? (els.dataGrid.querySelector(
            "thead th.col-highlight"
          ) as HTMLElement | null)
        : null;
    const highlightedRow = els.dataGrid.querySelector(
      "tr.row-highlight"
    ) as HTMLElement | null;
    const horizontalTarget = highlightedCell ?? highlightedColHeader;
    if (horizontalTarget) {
      if (highlightRow === null) {
        if (!preserveScrollTop) {
          els.gridContainer.scrollTop = 0;
        }
      } else if (highlightedCell && !renderedWindow.virtualized) {
        highlightedCell.scrollIntoView({ block: "center", inline: "nearest" });
      }
      els.gridContainer.scrollLeft = computeColumnCenterScrollLeft(
        horizontalTarget.offsetLeft,
        horizontalTarget.offsetWidth,
        els.gridContainer.clientWidth,
        state.layout.currentRowNumWidth
      );
    } else if (highlightedRow) {
      if (!renderedWindow.virtualized) {
        highlightedRow.scrollIntoView({ block: "center" });
      }
    } else if (!preserveScrollTop) {
      els.gridContainer.scrollTop = 0;
    }
  }

  function clearHighlightDom(): void {
    els.dataGrid
      .querySelectorAll(".row-highlight, .cell-highlight, .col-highlight")
      .forEach((el) => {
        el.classList.remove("row-highlight", "cell-highlight", "col-highlight");
      });
  }

  function clearHighlight(): void {
    clearHighlightTarget(state);
    pendingHighlightScroll = false;
    clearHighlightDom();
  }

  function focusColumn(colName: string): boolean {
    const colIdx = state.columns.findIndex((c) => c.name === colName);
    if (colIdx < 0) return false;

    state.highlight = {
      row: null,
      column: colName,
      fieldPath: null,
      search: null,
    };
    clearHighlightDom();

    const th = els.dataGrid.querySelector(
      `thead th[data-col-idx="${colIdx}"]`
    ) as HTMLElement | null;
    th?.classList.add("col-highlight");
    els.dataGrid
      .querySelectorAll(`tbody td[data-col="${colIdx}"]`)
      .forEach((td) => td.classList.add("cell-highlight"));

    if (els.gridContainer.clientWidth <= 0 || !th) {
      pendingHighlightScroll = true;
      return true;
    }
    pendingHighlightScroll = false;
    els.gridContainer.scrollLeft = computeColumnCenterScrollLeft(
      th.offsetLeft,
      th.offsetWidth,
      els.gridContainer.clientWidth,
      state.layout.currentRowNumWidth
    );
    return true;
  }

  selection.setEnsureRowVisible(ensureRowVisible);
  els.gridContainer.addEventListener("scroll", scheduleVirtualUpdate, {
    passive: true,
  });
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      if (
        pendingHighlightScroll &&
        state.highlight &&
        state.activeView === "table"
      ) {
        scrollHighlightIntoView();
        return;
      }
      if (state.rows.length > VIRTUAL_THRESHOLD) {
        scheduleVirtualUpdate();
      }
    });
    ro.observe(els.gridContainer);
  }

  function renderGrid(): void {
    pendingHighlightScroll = false;
    setHoveredColumn(null);
    selection.resetSelectionVisuals();

    if (state.columns.length === 0) {
      renderedWindow = {
        start: 0,
        end: 0,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        virtualized: false,
      };
      els.dataGrid.style.removeProperty("--grid-cols-w");
      els.dataGrid.innerHTML =
        '<tbody><tr><td style="padding:20px;color:var(--vscode-descriptionForeground)">Query returned no columns.</td></tr></tbody>';
      return;
    }

    const rowOffset = state.page * state.pageSize;
    cachedRowOffset = rowOffset;
    const maxRowNumDigits = String(
      rowOffset + Math.max(state.rows.length, 1)
    ).length;
    state.layout.currentRowNumWidth = Math.max(40, maxRowNumDigits * 7.5 + 20);
    els.dataGrid.style.setProperty(
      "--row-num-w",
      `${state.layout.currentRowNumWidth}px`
    );
    els.gridContainer.style.setProperty(
      "--row-num-w",
      `${state.layout.currentRowNumWidth}px`
    );

    const measurer = createGridTextMeasurer();
    state.layout.currentColWidths = state.columns.map((col, i) => {
      const w =
        state.layout.manualColWidths.get(
          getColWidthKey(state.source, col.name)
        ) ?? calcColWidth(col, i, measurer);
      els.dataGrid.style.setProperty(`--col-w-${i}`, `${w}px`);
      return w;
    });
    updateGridTotalWidth();

    let html = "<colgroup>";
    html += '<col style="width:var(--row-num-w)" />';
    state.columns.forEach((_, i) => {
      html += `<col style="width:var(--col-w-${i})" />`;
    });
    html += '<col class="col-spacer-col" />';
    html += "</colgroup><thead><tr>";
    html +=
      '<th class="row-num-header" title="Select all rows on page">#</th>';

    const canSort = canSortSource(state.source);
    const { sortColumn, sortDir } = getSortState(state.source);
    const thTitle = canSort
      ? "Click to sort · Right-click for column actions"
      : "Right-click for column actions";

    cachedColVisuals = state.columns.map((col) =>
      state.layout.columnVisuals.get(getColWidthKey(state.source, col.name))
    );
    cachedColBarScales = state.columns.map((col, i) =>
      cachedColVisuals[i] === "bars" && getColumnTypeFamily(col.type) === "number"
        ? computeColumnBarScale(state.rows, i)
        : null
    );

    const activeFilters = getActiveFilters(state.source);
    state.columns.forEach((col, i) => {
      const isSorted = canSort && sortColumn === col.name;
      const isFiltered = activeFilters.some((f) => f.column === col.name);
      const arrow = canSort
        ? `<span class="sort-arrow${isSorted ? "" : " sort-arrow-idle"}" aria-hidden="true">${isSorted && sortDir === "DESC" ? "▼" : "▲"}</span>`
        : "";
      const filterIcon = isFiltered
        ? `<span class="filter-indicator" title="Column is filtered" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg></span>`
        : "";
      const sortClass = canSort ? " col-sortable" : "";
      const sortedClass = isSorted ? " col-sorted" : "";
      const filteredClass = isFiltered ? " col-filtered" : "";
      const highlightClass =
        state.highlight !== null && state.highlight.column === col.name
          ? " col-highlight"
          : "";
      const typeFamily = getColumnTypeFamily(col.type);

      const isInspected =
        state.inspector.open && state.inspector.column === col.name;
      const inspectBtn = `<button type="button" class="col-inspect-btn${isInspected ? " active" : ""}" data-col-idx="${i}" title="Inspect column summary & distribution" aria-label="Inspect column ${esc(col.name)}"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg></button>`;

      html += `<th class="${sortClass}${sortedClass}${filteredClass}${highlightClass}" data-col-idx="${i}" title="${thTitle}">`;
      html += `<div class="th-top"><span class="col-name">${esc(col.name)}</span>${filterIcon}${arrow}${inspectBtn}</div>`;
      html += `<span class="col-type col-type-${typeFamily}"><span class="col-type-dot" aria-hidden="true"></span>${esc(col.type)}</span>`;
      if (sparklines.isEffectiveVisible()) {
        html += sparklines.renderHeaderCellHtml(col, i);
      }
      html += `<div class="col-resizer" data-col="${i}"></div>`;
      html += "</th>";
    });
    html += '<th class="col-spacer" aria-hidden="true"></th>';
    html += "</tr></thead><tbody>";

    els.dataGrid.classList.toggle("has-sparklines", sparklines.isEffectiveVisible());

    const highlightRow = state.highlight?.row ?? null;
    const viewportHeight = els.gridContainer.clientHeight;
    const headerEstimate = sparklines.isEffectiveVisible() ? 74 : 44;
    const initialScrollTop =
      highlightRow !== null && state.rows.length > VIRTUAL_THRESHOLD
        ? computeRowCenterScrollTop(
            highlightRow,
            state.rows.length,
            viewportHeight,
            headerEstimate
          )
        : 0;

    renderedWindow = computeVirtualWindow(
      state.rows.length,
      initialScrollTop,
      viewportHeight
    );
    html += renderRowsRangeHtml(
      renderedWindow.start,
      renderedWindow.end,
      renderedWindow.topSpacerPx,
      renderedWindow.bottomSpacerPx
    );
    html += "</tbody>";

    els.dataGrid.innerHTML = html;
    initColumnResize();
    initSortHeaders();
    initColumnHeaderContextMenu();
    initColumnInspectButtons();
    sparklines.initButtons();
    sparklines.syncButton();
    selection.bindGridSelection();
    if (state.selection.anchor || state.selection.focus) {
      selection.applySelectionVisuals();
    }

    scrollHighlightIntoView();
  }

  function renderStatusBar(): void {
    const parts: string[] = [];
    if (state.lastResultTimeMs !== undefined) {
      parts.push(
        `<span class="status-item">${formatTime(state.lastResultTimeMs)}</span>`
      );
    }

    const activeTable = getActiveTable(state.source);
    const contextTable = getContextTable(state.source);
    const resultId = getResultId(state.source);
    const { sortColumn, sortDir } = getSortState(state.source);
    const canExport = canExportSource(state.source);
    const resultTruncated = isTruncatedSource(state.source);

    let rowSummary: string;
    if ((state.totalRowsEstimated || state.totalRows < 0) && activeTable) {
      const countLabel =
        state.totalRows >= 0
          ? `~${state.totalRows.toLocaleString()} rows`
          : `${state.rows.length.toLocaleString()}${state.hasMore ? "+" : ""} rows`;
      rowSummary =
        `<span class="status-item" title="Estimated row count to avoid expensive COUNT(*) scans on large tables">` +
        `${countLabel} <button type="button" class="status-link-btn" id="exact-count-btn" title="Run SELECT COUNT(*) on this table">Exact count</button>` +
        `</span>`;
    } else if (state.totalRows < 0) {
      rowSummary = `<span class="status-item">${state.rows.length.toLocaleString()}${state.hasMore ? "+" : ""} rows</span>`;
    } else {
      rowSummary = `<span class="status-item">${state.totalRows.toLocaleString()} row${state.totalRows !== 1 ? "s" : ""}</span>`;
    }
    parts.push(rowSummary);

    parts.push(
      `<span class="status-item">${state.columns.length} col${state.columns.length !== 1 ? "s" : ""}</span>`
    );
    if (!activeTable && contextTable) {
      parts.push(
        `<span class="status-item status-context">From <strong>${esc(contextTable)}</strong> <button type="button" class="status-link-btn" id="browse-context-table-btn" title="Browse all rows of ${esc(contextTable)}">Browse full table</button></span>`
      );
    }
    if (resultTruncated) {
      const sortUpgradeBtn =
        sortColumn && canExport && resultId !== null
          ? ` <button type="button" class="status-link-btn" id="sort-full-sql-btn" title="Re-run the full query in DuckDB with ORDER BY to sort across all rows beyond the 10,000-row cap">Sort full query in SQL</button>`
          : "";
      parts.push(
        `<span class="status-item status-warning" title="Result reached the safety row cap; add a LIMIT/WHERE clause or export to file for full results">capped at ${state.totalRows.toLocaleString()} rows${sortUpgradeBtn}</span>`
      );
    }
    els.statusBar.innerHTML = parts.join('<span style="opacity:0.3">|</span>');

    if ((state.totalRowsEstimated || state.totalRows < 0) && activeTable) {
      const tbl = activeTable;
      const rid = resultId ?? undefined;
      document
        .getElementById("exact-count-btn")
        ?.addEventListener("click", () => {
          ui.showLoading();
          bridge.postMessage({ type: "countTableRows", table: tbl, resultId: rid });
        });
    }
    if (!activeTable && contextTable) {
      const ctxTable = contextTable;
      document
        .getElementById("browse-context-table-btn")
        ?.addEventListener("click", () => onSelectTable(ctxTable));
    }
    if (resultTruncated && sortColumn && canExport && resultId !== null) {
      const rid = resultId;
      const col = sortColumn;
      const dir = sortDir;
      document
        .getElementById("sort-full-sql-btn")
        ?.addEventListener("click", () => {
          clearHighlightTarget(state);
          ui.showLoading();
          bridge.postMessage({
            type: "sortQueryResult",
            resultId: rid,
            sortColumn: col,
            sortDir: dir,
            wrapInSql: true,
          });
        });
    }
  }

  function handleTableCountUpdated(msg: TableCountUpdatedMsg): void {
    if (!state.isLoadingResult) {
      ui.hideLoading();
    }
    if (
      msg.resultId !== undefined &&
      msg.resultId !== getResultId(state.source)
    ) {
      return;
    }
    if (msg.table === getActiveTable(state.source)) {
      state.totalRows = msg.rowCount;
      state.totalRowsEstimated = Boolean(msg.rowCountEstimated);
      state.totalPages = Math.max(
        1,
        Math.ceil(state.totalRows / state.pageSize)
      );
      state.hasMore = (state.page + 1) * state.pageSize < state.totalRows;
      renderStatusBar();
      renderPagination();
    }
  }

  function shouldShowPagination(): boolean {
    if (state.activeView === "diff" && state.diff.pageState) {
      const pages = Math.max(
        1,
        Math.ceil(
          state.diff.pageState.totalRows / state.diff.pageState.pageSize
        )
      );
      return pages > 1 || state.diff.pageState.totalRows > PAGE_SIZE_OPTIONS[0];
    }
    const canPaginate = canSortSource(state.source);
    return (
      state.activeView === "table" &&
      canPaginate &&
      (state.totalPages > 1 ||
        state.totalRows > PAGE_SIZE_OPTIONS[0] ||
        Boolean(state.hasMore) ||
        state.page > 0)
    );
  }

  function renderPagination(): void {
    if (!shouldShowPagination()) {
      els.pagination.style.display = "none";
      return;
    }
    const diffPageState = state.diff.pageState;
    const isDiff = state.activeView === "diff" && diffPageState !== null;
    const viewPageSize = isDiff ? diffPageState.pageSize : state.pageSize;
    const viewTotalRows = isDiff ? diffPageState.totalRows : state.totalRows;
    const unknownTotal = !isDiff && viewTotalRows < 0;
    const isEstimated = !isDiff && state.totalRowsEstimated;
    const viewTotalPages = unknownTotal
      ? isDiff
        ? 1
        : state.page + 1 + (state.hasMore ? 1 : 0)
      : Math.max(1, Math.ceil(viewTotalRows / viewPageSize));
    const viewPage = unknownTotal
      ? Math.max(0, state.page)
      : Math.max(
          0,
          Math.min(isDiff ? diffPageState.page : state.page, viewTotalPages - 1)
        );

    els.pagination.style.display = "flex";

    let infoText: string;
    if (unknownTotal) {
      const start = state.rows.length > 0 ? viewPage * viewPageSize + 1 : 0;
      const end = viewPage * viewPageSize + state.rows.length;
      infoText = `Rows ${start.toLocaleString()} – ${end.toLocaleString()}${state.hasMore ? "+" : ""}`;
    } else {
      const start = viewTotalRows === 0 ? 0 : viewPage * viewPageSize + 1;
      const end = Math.min((viewPage + 1) * viewPageSize, viewTotalRows);
      const totalLabel = isEstimated
        ? `~${viewTotalRows.toLocaleString()}`
        : viewTotalRows.toLocaleString();
      infoText = `Rows ${start.toLocaleString()} – ${end.toLocaleString()} of ${totalLabel}`;
    }

    const nextDisabled =
      !isDiff && isEstimated && state.hasMore !== undefined
        ? !state.hasMore
        : viewPage >= viewTotalPages - 1;
    const lastDisabled =
      (!isDiff && (unknownTotal || isEstimated)) || viewPage >= viewTotalPages - 1;
    const lastTitle =
      !isDiff && (unknownTotal || isEstimated)
        ? "Run Exact count to jump to the last page"
        : "Last page";

    const pageIndicatorHtml = unknownTotal
      ? `<span class="page-indicator">Page <input type="number" class="page-jump-input" id="page-jump-input" min="1" value="${viewPage + 1}" title="Jump to page"></span>`
      : `<span class="page-indicator">Page <input type="number" class="page-jump-input" id="page-jump-input" min="1" max="${viewTotalPages}" value="${viewPage + 1}" title="Jump to page"> of ${isEstimated ? `~${viewTotalPages.toLocaleString()}` : viewTotalPages.toLocaleString()}</span>`;

    const sizeOptions = PAGE_SIZE_OPTIONS.map(
      (sz) =>
        `<option value="${sz}"${sz === viewPageSize ? " selected" : ""}>${sz} / page</option>`
    ).join("");

    els.pagination.innerHTML =
      `<span class="pagination-info">${infoText}</span>` +
      `<div class="pagination-controls">` +
      `<select class="page-size-select" id="page-size-select" title="Rows per page">${sizeOptions}</select>` +
      `<button class="page-btn" id="first-btn" title="First page"${viewPage === 0 ? " disabled" : ""}>⟪</button>` +
      `<button class="page-btn" id="prev-btn"${viewPage === 0 ? " disabled" : ""}>← Prev</button>` +
      pageIndicatorHtml +
      `<button class="page-btn" id="next-btn"${nextDisabled ? " disabled" : ""}>Next →</button>` +
      `<button class="page-btn" id="last-btn" title="${lastTitle}"${lastDisabled ? " disabled" : ""}>⟫</button>` +
      `</div>`;

    const requestPage = (targetPage: number, targetSize = viewPageSize) => {
      if (isDiff && diffPageState) {
        ui.showLoading();
        bridge.postMessage({
          type: "getDiffPage",
          page: targetPage,
          pageSize: targetSize,
          onlyChanges: diffPageState.onlyChanges,
        });
        return;
      }
      clearHighlightTarget(state);
      ui.showLoading();
      if (state.source.kind === "table") {
        state.isLoadingResult = true;
        bridge.postMessage({
          type: "selectTable",
          table: state.source.table,
          page: targetPage,
          pageSize: targetSize,
          sortColumn: state.source.sortColumn,
          sortDir: state.source.sortDir,
          filters: state.source.filters,
        });
      } else if (state.source.kind === "query" && state.source.resultId !== null) {
        bridge.postMessage({
          type: "getQueryPage",
          resultId: state.source.resultId,
          page: targetPage,
          pageSize: targetSize,
        });
      }
    };

    document.getElementById("first-btn")?.addEventListener("click", () => {
      if (viewPage > 0) requestPage(0);
    });
    document.getElementById("prev-btn")?.addEventListener("click", () => {
      if (viewPage > 0) requestPage(viewPage - 1);
    });
    document.getElementById("next-btn")?.addEventListener("click", () => {
      if (!nextDisabled) requestPage(viewPage + 1);
    });
    document.getElementById("last-btn")?.addEventListener("click", () => {
      if (!lastDisabled && viewPage < viewTotalPages - 1) {
        requestPage(viewTotalPages - 1);
      }
    });

    const pageSizeSelect = document.getElementById(
      "page-size-select"
    ) as HTMLSelectElement | null;
    pageSizeSelect?.addEventListener("change", () => {
      const nextSize = parseInt(pageSizeSelect.value, 10);
      if (!Number.isFinite(nextSize) || nextSize <= 0) return;
      requestPage(0, nextSize);
    });

    const jumpInput = document.getElementById(
      "page-jump-input"
    ) as HTMLInputElement | null;
    const commitJump = () => {
      if (!jumpInput) return;
      const raw = parseInt(jumpInput.value, 10);
      if (!Number.isFinite(raw)) {
        jumpInput.value = String(viewPage + 1);
        return;
      }
      const targetPage = unknownTotal
        ? Math.max(0, raw - 1)
        : Math.max(0, Math.min(viewTotalPages - 1, raw - 1));
      if (targetPage !== viewPage) {
        requestPage(targetPage);
      } else {
        jumpInput.value = String(viewPage + 1);
      }
    };
    jumpInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitJump();
      }
    });
    jumpInput?.addEventListener("blur", commitJump);
  }

  return {
    applySettings,
    renderGrid,
    rerenderPreservingScroll,
    renderStatusBar,
    renderPagination,
    shouldShowPagination,
    handleTableCountUpdated,
    focusColumn,
    clearHighlight,
    applyColumnSort,
    toggleColumnVisual,
    runValueCountsForColumn,
    syncInspectedColumnHeader,
    showColumnContextMenu,
    showCellContextMenu,
    showRowContextMenu,
  };
}
