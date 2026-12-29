import {
  computeSelectionStats,
  type CellRange,
  type CopyRangeFormat,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import type { UiChrome, WebviewElements } from "./dom";
import {
  getClampedSelectionRange,
  getResultId,
  type ViewerState,
} from "./state";

export interface SelectionController {
  resetSelectionVisuals(): void;
  setEnsureRowVisible(fn: (ri: number) => HTMLTableRowElement | null): void;
  getSelectionRange(): CellRange | null;
  isCellInSelection(ri: number, ci: number): boolean;
  clearCellSelection(): void;
  selectColumn(colIdx: number, extend?: boolean): void;
  selectRow(rowIdx: number, extend?: boolean): void;
  applySelectionVisuals(): void;
  updateSelectionStatusBar(range: CellRange | null): void;
  copySelectedRange(includeHeaders?: boolean, format?: CopyRangeFormat): void;
  bindGridSelection(): void;
}

export function createSelectionController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui: UiChrome;
  onOpenCellPreview: (ri: number, ci: number) => void;
  onShowCellContextMenu: (e: MouseEvent, ri: number, ci: number) => void;
  onShowRowContextMenu: (e: MouseEvent, ri: number) => void;
}): SelectionController {
  const {
    state,
    els,
    bridge,
    ui,
    onOpenCellPreview,
    onShowCellContextMenu,
    onShowRowContextMenu,
  } = deps;
  let touchedSelectionEls: HTMLElement[] = [];
  let ensureRowVisible: ((ri: number) => HTMLTableRowElement | null) | null =
    null;

  function setEnsureRowVisible(
    fn: (ri: number) => HTMLTableRowElement | null
  ): void {
    ensureRowVisible = fn;
  }

  function resetSelectionVisuals(): void {
    touchedSelectionEls = [];
  }

  function getSelectionRange(): CellRange | null {
    return getClampedSelectionRange(state);
  }

  function isCellInSelection(ri: number, ci: number): boolean {
    const range = getSelectionRange();
    if (!range) return false;
    return (
      ri >= range.minRow &&
      ri <= range.maxRow &&
      ci >= range.minCol &&
      ci <= range.maxCol
    );
  }

  function updateSelectionStatusBar(range: CellRange | null): void {
    els.statusBar
      .querySelectorAll(".status-selection-sep, .status-selection")
      .forEach((el) => el.remove());
    if (!range) return;

    const stats = computeSelectionStats(state.rows, state.columns, range);
    if (stats.cellCount <= 1) return;

    const fmt = (n: number) =>
      n.toLocaleString(undefined, { maximumFractionDigits: 4 });

    const noticeSep = els.statusBar.querySelector(".status-notice-sep");
    const sep = document.createElement("span");
    sep.className = "status-selection-sep";
    sep.style.opacity = "0.3";
    sep.textContent = "|";

    const item = document.createElement("span");
    item.className = "status-item status-selection";
    if (stats.numericCount > 0) {
      item.textContent = `Selected: ${stats.cellCount.toLocaleString()} cells · Sum: ${fmt(stats.sum)} · Avg: ${fmt(stats.avg)}`;
      item.title = `Non-null: ${stats.nonNullCount.toLocaleString()} | Numeric: ${stats.numericCount.toLocaleString()} | Min: ${fmt(stats.min)} | Max: ${fmt(stats.max)}`;
    } else {
      item.textContent =
        stats.nonNullCount !== stats.cellCount
          ? `Selected: ${stats.cellCount.toLocaleString()} cells (${stats.nonNullCount.toLocaleString()} non-null)`
          : `Selected: ${stats.cellCount.toLocaleString()} cells`;
    }

    if (noticeSep) {
      els.statusBar.insertBefore(sep, noticeSep);
      els.statusBar.insertBefore(item, noticeSep);
    } else {
      els.statusBar.appendChild(sep);
      els.statusBar.appendChild(item);
    }
  }

  function applySelectionVisuals(): void {
    for (const el of touchedSelectionEls) {
      el.classList.remove(
        "cell-selected",
        "cell-active",
        "cell-sel-top",
        "cell-sel-bottom",
        "cell-sel-left",
        "cell-sel-right",
        "row-num-selected",
        "col-header-selected"
      );
    }
    touchedSelectionEls = [];

    const range = getSelectionRange();
    if (!range) {
      updateSelectionStatusBar(null);
      return;
    }

    const tbody = els.dataGrid.querySelector("tbody");
    const theadRow = els.dataGrid.querySelector(
      "thead tr"
    ) as HTMLTableRowElement | null;
    if (!tbody) {
      updateSelectionStatusBar(null);
      return;
    }

    const bodyRows = tbody.rows ?? tbody.children;
    for (let i = 0; i < bodyRows.length; i++) {
      const tr = bodyRows[i] as HTMLTableRowElement;
      const rawRow = tr.getAttribute("data-row");
      if (rawRow === null) continue;
      const r = parseInt(rawRow, 10);
      if (r < range.minRow || r > range.maxRow) continue;
      const rowCells = tr.cells ?? tr.children;
      const rowNumTd = rowCells[0] as HTMLElement | undefined;
      if (rowNumTd) {
        rowNumTd.classList.add("row-num-selected");
        touchedSelectionEls.push(rowNumTd);
      }
      for (let c = range.minCol; c <= range.maxCol; c++) {
        const td = rowCells[c + 1] as HTMLElement | undefined;
        if (!td) continue;
        td.classList.add("cell-selected");
        if (r === range.minRow) td.classList.add("cell-sel-top");
        if (r === range.maxRow) td.classList.add("cell-sel-bottom");
        if (c === range.minCol) td.classList.add("cell-sel-left");
        if (c === range.maxCol) td.classList.add("cell-sel-right");
        if (
          state.selection.focus &&
          r === state.selection.focus.row &&
          c === state.selection.focus.col
        ) {
          td.classList.add("cell-active");
        }
        touchedSelectionEls.push(td);
      }
    }

    if (theadRow) {
      const headCells = theadRow.cells ?? theadRow.children;
      for (let c = range.minCol; c <= range.maxCol; c++) {
        const th = headCells[c + 1] as HTMLElement | undefined;
        if (th) {
          th.classList.add("col-header-selected");
          touchedSelectionEls.push(th);
        }
      }
    }

    updateSelectionStatusBar(range);
  }

  function clearCellSelection(): void {
    state.selection.anchor = null;
    state.selection.focus = null;
    state.selection.isSelectingCells = false;
    state.selection.isSelectingRows = false;
    applySelectionVisuals();
  }

  function copySelectedRange(
    includeHeaders = false,
    format: CopyRangeFormat = "tsv"
  ): void {
    const range = getSelectionRange();
    if (!range) return;
    bridge.postMessage({
      type: "copyRange",
      resultId: getResultId(state.source) ?? undefined,
      range,
      includeHeaders,
      format,
    });
  }

  function selectColumn(colIdx: number, extend = false): void {
    if (
      state.rows.length === 0 ||
      colIdx < 0 ||
      colIdx >= state.columns.length
    ) {
      return;
    }
    window.getSelection()?.removeAllRanges();
    els.gridContainer.focus({ preventScroll: true });
    const maxRow = state.rows.length - 1;
    if (extend && state.selection.anchor) {
      state.selection.anchor = { row: 0, col: state.selection.anchor.col };
      state.selection.focus = { row: maxRow, col: colIdx };
    } else {
      state.selection.anchor = { row: 0, col: colIdx };
      state.selection.focus = { row: maxRow, col: colIdx };
    }
    applySelectionVisuals();
  }

  function selectRow(rowIdx: number, extend = false): void {
    if (
      state.columns.length === 0 ||
      rowIdx < 0 ||
      rowIdx >= state.rows.length
    ) {
      return;
    }
    window.getSelection()?.removeAllRanges();
    els.gridContainer.focus({ preventScroll: true });
    const maxCol = state.columns.length - 1;
    if (extend && state.selection.anchor) {
      state.selection.anchor = { row: state.selection.anchor.row, col: 0 };
      state.selection.focus = { row: rowIdx, col: maxCol };
    } else {
      state.selection.anchor = { row: rowIdx, col: 0 };
      state.selection.focus = { row: rowIdx, col: maxCol };
    }
    applySelectionVisuals();
  }

  function selectAllGridCells(): void {
    if (state.rows.length === 0 || state.columns.length === 0) return;
    window.getSelection()?.removeAllRanges();
    state.selection.anchor = { row: 0, col: 0 };
    state.selection.focus = {
      row: state.rows.length - 1,
      col: state.columns.length - 1,
    };
    applySelectionVisuals();
  }

  function bindGridSelection(): void {
    const tbody = els.dataGrid.querySelector("tbody");
    if (!tbody) return;

    const cornerHeader = els.dataGrid.querySelector("th.row-num-header");
    cornerHeader?.addEventListener("click", () => {
      if (state.rows.length === 0 || state.columns.length === 0) return;
      ui.closeTransientPopovers();
      els.gridContainer.focus({ preventScroll: true });
      selectAllGridCells();
    });

    const thead = els.dataGrid.querySelector("thead");
    thead?.addEventListener("click", (e) => {
      const me = e as MouseEvent;
      if (!me.altKey || state.layout.justResizedColumn) return;
      const target = me.target as HTMLElement;
      if (target.closest(".col-resizer")) return;
      const th = target.closest("th[data-col-idx]") as HTMLElement | null;
      if (!th) return;
      const idx = parseInt(th.getAttribute("data-col-idx") ?? "-1", 10);
      if (idx < 0 || idx >= state.columns.length) return;
      me.preventDefault();
      me.stopPropagation();
      ui.closeTransientPopovers();
      selectColumn(idx, me.shiftKey);
    });

    tbody.addEventListener("mousedown", (e) => {
      const me = e as MouseEvent;
      if (me.button !== 0) return;
      ui.closeTransientPopovers();

      const td = (me.target as HTMLElement).closest(
        ".cell-clickable"
      ) as HTMLElement | null;
      if (td) {
        me.preventDefault();
        window.getSelection()?.removeAllRanges();
        els.gridContainer.focus({ preventScroll: true });
        const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
        const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
        if (me.shiftKey && state.selection.anchor) {
          state.selection.focus = { row: ri, col: ci };
        } else {
          state.selection.anchor = { row: ri, col: ci };
          state.selection.focus = { row: ri, col: ci };
        }
        state.selection.isSelectingCells = true;
        state.selection.isSelectingRows = false;
        applySelectionVisuals();
        return;
      }

      const rowNumTd = (me.target as HTMLElement).closest(
        "td.row-num"
      ) as HTMLElement | null;
      if (rowNumTd && state.columns.length > 0) {
        me.preventDefault();
        window.getSelection()?.removeAllRanges();
        els.gridContainer.focus({ preventScroll: true });
        const ri = parseInt(rowNumTd.getAttribute("data-row") ?? "0", 10);
        const maxCol = state.columns.length - 1;
        if (me.shiftKey && state.selection.anchor) {
          state.selection.anchor = { row: state.selection.anchor.row, col: 0 };
          state.selection.focus = { row: ri, col: maxCol };
        } else {
          state.selection.anchor = { row: ri, col: 0 };
          state.selection.focus = { row: ri, col: maxCol };
        }
        state.selection.isSelectingRows = true;
        state.selection.isSelectingCells = false;
        applySelectionVisuals();
      }
    });

    tbody.addEventListener("mouseover", (e) => {
      if (!state.selection.isSelectingCells && !state.selection.isSelectingRows) {
        return;
      }
      if (state.selection.isSelectingCells) {
        const td = (e.target as HTMLElement).closest(
          ".cell-clickable"
        ) as HTMLElement | null;
        if (!td) return;
        const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
        const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
        if (
          !state.selection.focus ||
          state.selection.focus.row !== ri ||
          state.selection.focus.col !== ci
        ) {
          state.selection.focus = { row: ri, col: ci };
          applySelectionVisuals();
        }
        return;
      }

      if (state.selection.isSelectingRows && state.columns.length > 0) {
        const target = (e.target as HTMLElement).closest(
          "td.row-num, td.cell-clickable"
        ) as HTMLElement | null;
        if (!target) return;
        const ri = parseInt(target.getAttribute("data-row") ?? "0", 10);
        const maxCol = state.columns.length - 1;
        if (
          !state.selection.focus ||
          state.selection.focus.row !== ri ||
          state.selection.focus.col !== maxCol
        ) {
          state.selection.focus = { row: ri, col: maxCol };
          applySelectionVisuals();
        }
      }
    });

    tbody.addEventListener("dblclick", (e) => {
      const td = (e.target as HTMLElement).closest(
        ".cell-clickable"
      ) as HTMLElement | null;
      if (!td) return;
      const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
      const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
      onOpenCellPreview(ri, ci);
    });

    tbody.addEventListener("contextmenu", (e) => {
      const me = e as MouseEvent;
      const rowNumTd = (me.target as HTMLElement).closest(
        "td.row-num"
      ) as HTMLElement | null;
      if (rowNumTd && state.columns.length > 0) {
        me.preventDefault();
        me.stopPropagation();
        const ri = parseInt(rowNumTd.getAttribute("data-row") ?? "0", 10);
        const maxCol = state.columns.length - 1;
        const existing = getSelectionRange();
        const isRowAlreadyFullSelected = Boolean(
          existing &&
            existing.minCol === 0 &&
            existing.maxCol === maxCol &&
            ri >= existing.minRow &&
            ri <= existing.maxRow
        );
        if (!isRowAlreadyFullSelected) {
          state.selection.anchor = { row: ri, col: 0 };
          state.selection.focus = { row: ri, col: maxCol };
          applySelectionVisuals();
        }
        onShowRowContextMenu(me, ri);
        return;
      }

      const td = (me.target as HTMLElement).closest(
        ".cell-clickable"
      ) as HTMLElement | null;
      if (!td) return;
      me.preventDefault();
      me.stopPropagation();
      const ri = parseInt(td.getAttribute("data-row") ?? "0", 10);
      const ci = parseInt(td.getAttribute("data-col") ?? "0", 10);
      if (!isCellInSelection(ri, ci)) {
        state.selection.anchor = { row: ri, col: ci };
        state.selection.focus = { row: ri, col: ci };
        applySelectionVisuals();
      }
      onShowCellContextMenu(me, ri, ci);
    });
  }

  document.addEventListener("mouseup", () => {
    state.selection.isSelectingCells = false;
    state.selection.isSelectingRows = false;
  });

  els.gridContainer.addEventListener("keydown", (e) => {
    if (
      state.activeView !== "table" ||
      els.cellPreview.style.display !== "none" ||
      state.rows.length === 0 ||
      state.columns.length === 0
    ) {
      return;
    }

    const maxRow = state.rows.length - 1;
    const maxCol = state.columns.length - 1;
    const mod = e.ctrlKey || e.metaKey;

    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      e.stopPropagation();
      selectAllGridCells();
      return;
    }

    if (mod && !e.altKey && e.key.toLowerCase() === "c") {
      if (getSelectionRange()) {
        e.preventDefault();
        e.stopPropagation();
        copySelectedRange(e.shiftKey, "tsv");
      }
      return;
    }

    if (e.key === " " && mod && !e.altKey) {
      if (state.selection.focus) {
        e.preventDefault();
        e.stopPropagation();
        selectColumn(state.selection.focus.col, e.shiftKey);
      }
      return;
    }

    if (e.key === " " && e.shiftKey && !mod && !e.altKey) {
      if (state.selection.focus) {
        e.preventDefault();
        e.stopPropagation();
        selectRow(state.selection.focus.row, false);
      }
      return;
    }

    if (
      (e.key === "Enter" || e.key === " ") &&
      !mod &&
      !e.altKey &&
      !e.shiftKey
    ) {
      if (state.selection.focus) {
        e.preventDefault();
        e.stopPropagation();
        onOpenCellPreview(
          state.selection.focus.row,
          state.selection.focus.col
        );
      }
      return;
    }

    let dRow = 0;
    let dCol = 0;
    let jumpEdge: "home" | "end" | null = null;
    switch (e.key) {
      case "ArrowUp":
        dRow = -1;
        break;
      case "ArrowDown":
        dRow = 1;
        break;
      case "ArrowLeft":
        dCol = -1;
        break;
      case "ArrowRight":
        dCol = 1;
        break;
      case "Home":
        jumpEdge = "home";
        break;
      case "End":
        jumpEdge = "end";
        break;
      default:
        return;
    }

    e.preventDefault();
    e.stopPropagation();
    if (!state.selection.focus || !state.selection.anchor) {
      state.selection.anchor = { row: 0, col: 0 };
      state.selection.focus = { row: 0, col: 0 };
    } else {
      const nextRow = Math.max(
        0,
        Math.min(maxRow, state.selection.focus.row + dRow)
      );
      const nextCol =
        jumpEdge === "home"
          ? 0
          : jumpEdge === "end"
            ? maxCol
            : Math.max(0, Math.min(maxCol, state.selection.focus.col + dCol));
      state.selection.focus = { row: nextRow, col: nextCol };
      if (!e.shiftKey) {
        state.selection.anchor = { ...state.selection.focus };
      }
    }
    applySelectionVisuals();
    const focusRow = state.selection.focus.row;
    const targetTr = ensureRowVisible
      ? ensureRowVisible(focusRow)
      : (els.dataGrid.querySelector(
          `tbody tr[data-row="${focusRow}"]`
        ) as HTMLTableRowElement | null);
    const targetCell = targetTr?.cells[state.selection.focus.col + 1];
    const theadHeight =
      els.dataGrid.querySelector("thead")?.getBoundingClientRect().height ?? 0;
    if (theadHeight > 0) {
      els.gridContainer.style.scrollPaddingTop = `${Math.ceil(theadHeight) + 4}px`;
    }
    targetCell?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });

  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (
      !mod ||
      e.altKey ||
      e.shiftKey ||
      e.key.toLowerCase() !== "a" ||
      state.activeView !== "table" ||
      els.cellPreview.style.display !== "none" ||
      state.rows.length === 0 ||
      state.columns.length === 0
    ) {
      return;
    }
    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      targetEl?.closest(
        'input, textarea, select, [contenteditable="true"], .cm-editor, .error-banner-text'
      )
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    els.gridContainer.focus({ preventScroll: true });
    selectAllGridCells();
  });

  return {
    resetSelectionVisuals,
    setEnsureRowVisible,
    getSelectionRange,
    isCellInSelection,
    clearCellSelection,
    selectColumn,
    selectRow,
    applySelectionVisuals,
    updateSelectionStatusBar,
    copySelectedRange,
    bindGridSelection,
  };
}
