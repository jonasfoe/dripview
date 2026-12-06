import { renderCellInspectHtml } from "../shared/cellInspect";
import type { CellValueMsg, ColumnInfo } from "../shared/types";
import type { HostBridge } from "./bridge";
import type { WebviewElements } from "./dom";
import {
  getResultId,
  isCellTruncated,
  isHighlightedCell,
  type PendingCellRequest,
  type ViewerState,
} from "./state";

export interface CellPreviewController {
  canSearchCell(col: ColumnInfo | undefined, value: unknown): boolean;
  openCellPreview(ri: number, ci: number): void;
  closeCellPreview(): void;
  handleCellValueResponse(msg: CellValueMsg): void;
  requestTruncatedCellAction(req: PendingCellRequest): void;
}

export function createCellPreviewController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  onFilterCellValue?: (
    colName: string,
    op: "eq" | "neq",
    value: string,
    colType?: string
  ) => void;
}): CellPreviewController {
  const { state, els, bridge, onFilterCellValue } = deps;

  function canSearchCell(
    col: ColumnInfo | undefined,
    value: unknown
  ): boolean {
    return (
      state.hasDripGrep &&
      Boolean(col?.name) &&
      col!.name !== "_row" &&
      value !== null &&
      value !== undefined
    );
  }

  function renderCellPreviewContent(
    rawValue: string | null,
    useHighlight: boolean
  ): void {
    const rendered = renderCellInspectHtml(
      rawValue,
      useHighlight && state.highlight
        ? {
            fieldPath: state.highlight.fieldPath ?? undefined,
            search: state.highlight.search ?? undefined,
          }
        : undefined
    );
    els.cellPreviewBody.innerHTML = rendered.html;

    const badgeParts: string[] = [];
    if (
      useHighlight &&
      state.highlight?.fieldPath &&
      rendered.fieldMatchCount > 0
    ) {
      badgeParts.push(state.highlight.fieldPath);
    }
    if (useHighlight && rendered.searchMatchCount > 0) {
      badgeParts.push(
        `${rendered.searchMatchCount} match${rendered.searchMatchCount === 1 ? "" : "es"}`
      );
    }
    if (badgeParts.length > 0) {
      els.cellPreviewBadge.textContent = badgeParts.join(" · ");
      els.cellPreviewBadge.style.display = "";
    } else {
      els.cellPreviewBadge.textContent = "";
      els.cellPreviewBadge.style.display = "none";
    }

    if (useHighlight) {
      const primaryHit = els.cellPreviewBody.querySelector(
        '[data-primary-hit="true"], .inspect-search-hit, .inspect-field-hit'
      );
      if (primaryHit instanceof HTMLElement) {
        primaryHit.scrollIntoView({ block: "center", inline: "nearest" });
      }
    }
  }

  function closeCellPreview(): void {
    els.cellPreview.style.display = "none";
    if (state.preview.pendingRequest?.action === "preview") {
      state.preview.pendingRequest = null;
    }
  }

  function requestTruncatedCellAction(req: PendingCellRequest): void {
    state.preview.pendingRequest = req;
    bridge.postMessage({
      type: "getCellValue",
      resultId: req.resultId,
      row: req.row,
      col: req.col,
    });
  }

  function handleCellValueResponse(msg: CellValueMsg): void {
    const req = state.preview.pendingRequest;
    if (
      !req ||
      req.resultId !== msg.resultId ||
      req.row !== msg.row ||
      req.col !== msg.col
    ) {
      return;
    }
    state.preview.pendingRequest = null;
    const rawValue = msg.value;

    if (req.action === "preview") {
      if (els.cellPreview.style.display === "none") return;
      const col = state.columns[req.col];
      els.cellPreviewTitle.textContent = col
        ? `${col.name} (${col.type})`
        : "";
      state.preview.column = col?.name ?? null;
      state.preview.rawValue = rawValue;
      if (col && rawValue !== null && canSearchCell(col, rawValue)) {
        els.cellPreviewSearchBtn.style.display = "";
        els.cellPreviewSearchBtn.title = `Search ${col.name}:${rawValue} in DripGrep`;
      } else {
        els.cellPreviewSearchBtn.style.display = "none";
      }
      renderCellPreviewContent(
        rawValue,
        isHighlightedCell(state, req.row, req.col)
      );
      return;
    }

    if (req.action === "copy") {
      void navigator.clipboard.writeText(rawValue ?? "NULL");
      return;
    }

    if (req.action === "copyPair") {
      if (rawValue !== null) {
        void navigator.clipboard.writeText(`${req.columnName}:${rawValue}`);
      }
      return;
    }

    if (req.action === "search" && rawValue !== null) {
      bridge.postMessage({
        type: "searchInDripGrep",
        column: req.columnName,
        value: rawValue,
      });
      return;
    }

    if (
      (req.action === "filterEq" || req.action === "filterNeq") &&
      rawValue !== null
    ) {
      const colType = state.columns[req.col]?.type ?? "";
      onFilterCellValue?.(
        req.columnName,
        req.action === "filterEq" ? "eq" : "neq",
        rawValue,
        colType
      );
    }
  }

  function openCellPreview(ri: number, ci: number): void {
    const value = state.rows[ri]?.[ci];
    const col = state.columns[ci];
    const resultId = getResultId(state.source);
    const truncated = isCellTruncated(state, ri, ci) && resultId !== null;

    els.cellPreviewTitle.textContent = col
      ? truncated
        ? `${col.name} (${col.type}) — loading full value…`
        : `${col.name} (${col.type})`
      : truncated
        ? "Loading full value…"
        : "";

    const isNull = value === null || value === undefined;
    const rawValue = isNull ? null : String(value);
    state.preview.column = col?.name ?? null;
    state.preview.rawValue = rawValue;

    if (canSearchCell(col, value) && col && rawValue !== null) {
      els.cellPreviewSearchBtn.style.display = "";
      els.cellPreviewSearchBtn.title = `Search ${col.name}:${rawValue} in DripGrep`;
    } else {
      els.cellPreviewSearchBtn.style.display = "none";
    }

    els.cellPreview.style.display = "flex";
    renderCellPreviewContent(rawValue, isHighlightedCell(state, ri, ci));
    els.cellPreviewCloseBtn.focus();

    if (truncated && resultId !== null) {
      requestTruncatedCellAction({
        resultId,
        row: ri,
        col: ci,
        columnName: col?.name ?? "",
        action: "preview",
      });
    }
  }

  els.cellPreviewCloseBtn.addEventListener("click", closeCellPreview);
  els.cellPreviewCopyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(els.cellPreviewBody.textContent ?? "");
    els.cellPreviewCopyBtn.textContent = "Copied!";
    setTimeout(() => {
      els.cellPreviewCopyBtn.textContent = "Copy";
    }, 1200);
  });
  els.cellPreview.addEventListener("click", (e) => {
    if (e.target === els.cellPreview) closeCellPreview();
  });
  els.cellPreviewSearchBtn.addEventListener("click", () => {
    if (!state.preview.column || state.preview.rawValue === null) return;
    const col = state.preview.column;
    const val = state.preview.rawValue;
    closeCellPreview();
    bridge.postMessage({
      type: "searchInDripGrep",
      column: col,
      value: val,
    });
  });

  return {
    canSearchCell,
    openCellPreview,
    closeCellPreview,
    handleCellValueResponse,
    requestTruncatedCellAction,
  };
}
