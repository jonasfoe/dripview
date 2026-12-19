import { renderCellInspectHtml } from "../shared/cellInspect";
import {
  detectImageInString,
  formatByteSize,
  imageMimeToExt,
  type CellImagePreview,
  type CellValueMsg,
  type ColumnInfo,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, type WebviewElements } from "./dom";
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

function buildDownloadFilename(
  image: CellImagePreview,
  columnName: string | null,
  rowIdx: number | null
): string {
  if (image.path) {
    const base = image.path.replace(/\\/g, "/").split("/").pop()?.trim();
    if (base) {
      return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
    }
  }
  const colPart = (columnName || "image")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "image";
  const rowPart = rowIdx !== null ? `_row${rowIdx + 1}` : "";
  return `${colPart}${rowPart}.${imageMimeToExt(image.mime)}`;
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
  const modalEl = els.cellPreview.querySelector(
    ".cell-preview-modal"
  ) as HTMLElement | null;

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

  function clearImageStage(): void {
    state.preview.image = null;
    els.cellPreviewMedia.style.display = "none";
    els.cellPreviewMedia.innerHTML = "";
    els.cellPreviewDownloadBtn.style.display = "none";
    els.cellPreviewBody.style.display = "";
    modalEl?.classList.remove("has-image");
  }

  function renderImageLoading(): void {
    state.preview.image = null;
    els.cellPreviewDownloadBtn.style.display = "none";
    modalEl?.classList.add("has-image");
    els.cellPreviewMedia.style.display = "flex";
    els.cellPreviewMedia.innerHTML =
      '<div class="cell-preview-img-loading">Loading image preview…</div>';
    els.cellPreviewBody.style.display = "none";
  }

  function renderImageOmitted(reason: string): void {
    state.preview.image = null;
    els.cellPreviewDownloadBtn.style.display = "none";
    modalEl?.classList.remove("has-image");
    els.cellPreviewMedia.style.display = "flex";
    els.cellPreviewMedia.innerHTML = `<div class="cell-preview-img-notice">${esc(reason)}</div>`;
    els.cellPreviewBody.style.display = "";
  }

  function renderImagePreview(image: CellImagePreview): void {
    state.preview.image = image;
    modalEl?.classList.add("has-image");
    els.cellPreviewDownloadBtn.style.display = "";
    els.cellPreviewMedia.style.display = "flex";

    const dimsText =
      image.width && image.height
        ? `${image.width} × ${image.height} px`
        : "";
    const metaParts: string[] = [
      `<span class="cell-preview-img-format">${esc(image.formatLabel)}</span>`,
    ];
    if (dimsText) {
      metaParts.push(
        `<span class="cell-preview-img-dims" id="cell-preview-img-dims">${esc(dimsText)}</span>`
      );
    } else {
      metaParts.push(
        `<span class="cell-preview-img-dims" id="cell-preview-img-dims" style="display:none"></span>`
      );
    }
    metaParts.push(
      `<span class="cell-preview-img-size">${esc(formatByteSize(image.byteLength))}</span>`
    );
    if (image.path) {
      metaParts.push(
        `<span class="cell-preview-img-path" title="${esc(image.path)}">${esc(image.path)}</span>`
      );
    }

    const alt = image.path || state.preview.column || "Image preview";
    els.cellPreviewMedia.innerHTML =
      `<div class="cell-preview-img-stage">` +
      `<img class="cell-preview-img" id="cell-preview-img" src="${esc(image.dataUrl)}" alt="${esc(alt)}" title="Click to toggle Fit / 100%" />` +
      `</div>` +
      `<div class="cell-preview-img-meta">` +
      `<div class="cell-preview-img-info">${metaParts.join("")}</div>` +
      `<div class="cell-preview-img-controls">` +
      `<button type="button" class="btn btn-secondary btn-sm" id="cell-preview-zoom-btn">100%</button>` +
      `<button type="button" class="btn btn-secondary btn-sm" id="cell-preview-raw-toggle">Show raw</button>` +
      `</div>` +
      `</div>`;

    els.cellPreviewBody.style.display = "none";

    const imgEl = els.cellPreviewMedia.querySelector(
      "#cell-preview-img"
    ) as HTMLImageElement | null;
    const dimsEl = els.cellPreviewMedia.querySelector(
      "#cell-preview-img-dims"
    ) as HTMLElement | null;
    const zoomBtn = els.cellPreviewMedia.querySelector(
      "#cell-preview-zoom-btn"
    ) as HTMLButtonElement | null;
    const rawToggleBtn = els.cellPreviewMedia.querySelector(
      "#cell-preview-raw-toggle"
    ) as HTMLButtonElement | null;

    if (imgEl) {
      imgEl.addEventListener("load", () => {
        if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0 && dimsEl) {
          dimsEl.textContent = `${imgEl.naturalWidth} × ${imgEl.naturalHeight} px`;
          dimsEl.style.display = "";
        }
      });
      imgEl.addEventListener("error", () => {
        renderImageOmitted("Unable to decode image preview in the viewer.");
      });
    }

    const toggleZoom = () => {
      if (!imgEl || !zoomBtn) return;
      const actual = imgEl.classList.toggle("actual-size");
      zoomBtn.textContent = actual ? "Fit" : "100%";
    };
    imgEl?.addEventListener("click", toggleZoom);
    zoomBtn?.addEventListener("click", toggleZoom);

    rawToggleBtn?.addEventListener("click", () => {
      const showingRaw = els.cellPreviewBody.style.display !== "none";
      els.cellPreviewBody.style.display = showingRaw ? "none" : "";
      rawToggleBtn.textContent = showingRaw ? "Show raw" : "Hide raw";
    });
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
    clearImageStage();
    state.preview.row = null;
    state.preview.col = null;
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
      state.preview.row = req.row;
      state.preview.col = req.col;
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
      if (msg.image) {
        renderImagePreview(msg.image);
      } else if (msg.imageOmittedReason) {
        renderImageOmitted(msg.imageOmittedReason);
      } else {
        const inlineImg = detectImageInString(rawValue);
        if (inlineImg) {
          renderImagePreview(inlineImg);
        } else {
          clearImageStage();
        }
      }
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
    const badge = state.imageCellMap.get(`${ri}:${ci}`);

    const isNull = value === null || value === undefined;
    const rawValue = isNull ? null : String(value);
    const inlineImg = !truncated ? detectImageInString(rawValue) : null;
    const shouldFetchFromHost =
      resultId !== null && (truncated || (badge !== undefined && !inlineImg));

    els.cellPreviewTitle.textContent = col
      ? shouldFetchFromHost
        ? `${col.name} (${col.type}) — loading full value…`
        : `${col.name} (${col.type})`
      : shouldFetchFromHost
        ? "Loading full value…"
        : "";

    state.preview.column = col?.name ?? null;
    state.preview.row = ri;
    state.preview.col = ci;
    state.preview.rawValue = rawValue;

    if (canSearchCell(col, value) && col && rawValue !== null) {
      els.cellPreviewSearchBtn.style.display = "";
      els.cellPreviewSearchBtn.title = `Search ${col.name}:${rawValue} in DripGrep`;
    } else {
      els.cellPreviewSearchBtn.style.display = "none";
    }

    els.cellPreview.style.display = "flex";
    renderCellPreviewContent(rawValue, isHighlightedCell(state, ri, ci));
    if (inlineImg) {
      renderImagePreview(inlineImg);
    } else if (badge && shouldFetchFromHost) {
      renderImageLoading();
    } else {
      clearImageStage();
    }
    els.cellPreviewCloseBtn.focus();

    if (shouldFetchFromHost && resultId !== null) {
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
  els.cellPreviewDownloadBtn.addEventListener("click", () => {
    const image = state.preview.image;
    if (!image) return;
    bridge.postMessage({
      type: "saveImage",
      fileName: buildDownloadFilename(
        image,
        state.preview.column,
        state.preview.row
      ),
      dataUrl: image.dataUrl,
    });
  });
  els.cellPreviewCopyBtn.addEventListener("click", () => {
    const textToCopy =
      state.preview.rawValue ??
      state.preview.image?.dataUrl ??
      els.cellPreviewBody.textContent ??
      "";
    void navigator.clipboard.writeText(textToCopy);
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
