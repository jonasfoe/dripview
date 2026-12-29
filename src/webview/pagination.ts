import {
  PAGE_SIZE_OPTIONS,
  type TableCountUpdatedMsg,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, formatTime, type UiChrome, type WebviewElements } from "./dom";
import {
  canExportSource,
  canSortSource,
  clearHighlightTarget,
  getActiveTable,
  getContextTable,
  getResultId,
  getSortState,
  isTruncatedSource,
  type ViewerState,
} from "./state";

export interface PaginationController {
  renderStatusBar(): void;
  renderPagination(): void;
  shouldShowPagination(): boolean;
  handleTableCountUpdated(msg: TableCountUpdatedMsg): void;
}

export function createPaginationController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui: UiChrome;
  onSelectTable: (table: string) => void;
}): PaginationController {
  const { state, els, bridge, ui, onSelectTable } = deps;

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
    renderStatusBar,
    renderPagination,
    shouldShowPagination,
    handleTableCountUpdated,
  };
}
