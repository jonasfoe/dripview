import {
  SPARKLINE_DEFAULT_MAX_COLS,
  type ColumnInfo,
  type ColumnSparklineData,
  type ColumnSparklinesMsg,
  type SparklineScanMode,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, type UiChrome, type WebviewElements } from "./dom";
import { getResultId, type ViewerState } from "./state";

export interface SparklinesController {
  isEffectiveVisible(): boolean;
  renderHeaderCellHtml(col: ColumnInfo, colIdx: number): string;
  syncButton(): void;
  openMenu(): void;
  requestForCurrentResult(): void;
  requestVisibleColumns(): void;
  scheduleVisibleCheck(): void;
  handleMessage(msg: ColumnSparklinesMsg): void;
  initButtons(): void;
  syncTableView(): void;
  updateNarrowClass(th: Element, widthPx: number): void;
}

const SPARKLINE_SCOPE_LABELS: Record<ColumnSparklineData["scope"], string> = {
  table: "Full table",
  filtered_table: "Filtered view",
  query: "Query result",
  page: "Current page",
  sampled: "Sampled (50K rows)",
};

const SPARKLINES_BTN_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
  '<rect x="1" y="9" width="2.5" height="6" rx="0.5"/>' +
  '<rect x="5" y="4" width="2.5" height="11" rx="0.5"/>' +
  '<rect x="9" y="6" width="2.5" height="9" rx="0.5"/>' +
  '<rect x="13" y="2" width="2.5" height="13" rx="0.5"/>' +
  "</svg>";

const SPARKLINES_CARET =
  '<span class="sparklines-caret" aria-hidden="true">▾</span>';

function formatSparkCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(n);
}

function formatSparkPct(part: number, total: number): string {
  if (total <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return pct >= 10 || Number.isInteger(pct)
    ? `${pct.toFixed(0)}%`
    : `${pct.toFixed(1)}%`;
}

function buildSparklineTooltip(
  col: ColumnInfo,
  data: ColumnSparklineData
): string {
  const lines: string[] = [`${col.name} (${col.type})`];
  lines.push(SPARKLINE_SCOPE_LABELS[data.scope]);
  if (data.totalRows === 0) {
    lines.push("No rows");
  } else if (data.nonNullCount === 0) {
    lines.push("100% null");
  } else {
    if (
      data.min !== undefined &&
      data.min !== null &&
      data.max !== undefined &&
      data.max !== null
    ) {
      lines.push(`Range: ${data.min} → ${data.max}`);
    }
    if (data.distinctCount !== null) {
      const prefix = data.distinctEstimated ? "~" : "";
      lines.push(`Distinct: ${prefix}${data.distinctCount.toLocaleString()}`);
    }
    if (data.topValues && data.topValues.length > 0) {
      const preview = data.topValues
        .slice(0, 3)
        .map(
          (tv) =>
            `${tv.value === "" ? '""' : tv.value}: ${formatSparkPct(tv.count, data.totalRows)}`
        )
        .join(", ");
      lines.push(`Top: ${preview}`);
    }
    if (data.nullCount > 0) {
      lines.push(
        `Null: ${data.nullCount.toLocaleString()} (${formatSparkPct(data.nullCount, data.totalRows)})`
      );
    } else {
      lines.push("Null: 0%");
    }
  }
  lines.push("Click to open Column Inspector");
  return lines.join("\n");
}

function renderSparklineInnerHtml(
  data: ColumnSparklineData | undefined
): string {
  if (!data) {
    return '<div class="col-sparkline-loading" aria-hidden="true"></div>';
  }
  const total = data.totalRows;
  const nonNull = data.nonNullCount;
  const nullPct = total > 0 ? (data.nullCount / total) * 100 : 0;
  const nonNullPct = total > 0 ? (nonNull / total) * 100 : 0;
  const nullBarHtml =
    total > 0
      ? `<div class="sparkline-null-track" aria-hidden="true">` +
        `<div class="sparkline-null-fill" style="width:${nonNullPct.toFixed(1)}%"></div>` +
        (data.nullCount > 0
          ? `<div class="sparkline-null-gap" style="width:${nullPct.toFixed(1)}%"></div>`
          : "") +
        `</div>`
      : "";

  if (total === 0) {
    return `${nullBarHtml}<span class="sparkline-meta">empty</span>`;
  }
  if (nonNull === 0) {
    return `${nullBarHtml}<span class="sparkline-meta sparkline-meta-null">100% null</span>`;
  }

  if (data.bins && data.bins.length > 0) {
    const maxCount = Math.max(1, ...data.bins);
    const count = data.bins.length;
    const gap = 1.5;
    const viewW = 100;
    const viewH = 16;
    const barW = (viewW - gap * (count - 1)) / count;
    const barCls =
      data.typeFamily === "date"
        ? "sparkline-bar sparkline-bar-date"
        : "sparkline-bar sparkline-bar-number";
    const rects = data.bins
      .map((c, idx) => {
        const x = idx * (barW + gap);
        const h = c > 0 ? Math.max(2, (c / maxCount) * (viewH - 1)) : 0.8;
        const y = viewH - h;
        const cls = c > 0 ? barCls : `${barCls} sparkline-bar-zero`;
        return `<rect class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="0.8"/>`;
      })
      .join("");
    return `<svg class="sparkline-svg" viewBox="0 0 ${viewW} ${viewH}" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>${nullBarHtml}`;
  }

  if (data.topValues && data.topValues.length > 0) {
    let topSum = 0;
    const segs = data.topValues
      .slice(0, 5)
      .map((tv, idx) => {
        topSum += tv.count;
        const w = (tv.count / total) * 100;
        return `<div class="sparkline-cat-seg sparkline-cat-c${idx}" style="width:${w.toFixed(1)}%"></div>`;
      })
      .join("");
    const otherCount = Math.max(0, nonNull - topSum);
    const otherSeg =
      otherCount > 0
        ? `<div class="sparkline-cat-seg sparkline-cat-other" style="width:${((otherCount / total) * 100).toFixed(1)}%"></div>`
        : "";
    let metaText: string;
    if (data.typeFamily === "bool") {
      const trueEntry = data.topValues.find(
        (tv) => tv.value.toLowerCase() === "true"
      );
      const truePct = trueEntry
        ? formatSparkPct(trueEntry.count, total)
        : "0%";
      metaText = `${truePct} true`;
    } else {
      const dPrefix = data.distinctEstimated ? "~" : "";
      const dCount = data.distinctCount ?? data.topValues.length;
      metaText = `${dPrefix}${formatSparkCount(dCount)} unique`;
    }
    if (data.nullCount > 0) {
      metaText += ` · ${formatSparkPct(data.nullCount, total)} null`;
    }
    return `<div class="sparkline-cat-bar" aria-hidden="true">${segs}${otherSeg}</div><span class="sparkline-meta">${esc(metaText)}</span>`;
  }

  let metaLabel: string;
  if (
    (data.typeFamily === "number" || data.typeFamily === "date") &&
    data.distinctCount === 1
  ) {
    metaLabel = "const";
  } else if (data.distinctCount !== null && data.distinctCount === nonNull) {
    metaLabel = data.distinctEstimated
      ? `~${formatSparkCount(data.distinctCount)} unique`
      : "100% unique";
  } else if (data.distinctCount !== null) {
    const prefix = data.distinctEstimated ? "~" : "";
    metaLabel = `${prefix}${formatSparkCount(data.distinctCount)} unique`;
  } else {
    metaLabel = `${formatSparkPct(nonNull, total)} filled`;
  }
  if (data.nullCount > 0) {
    metaLabel += ` · ${formatSparkPct(data.nullCount, total)} null`;
  }
  const metaClass =
    data.nullCount > 0 && nullPct >= 50
      ? "sparkline-meta sparkline-meta-null"
      : "sparkline-meta";
  return `<div class="sparkline-null-track sparkline-null-track-thick" aria-hidden="true"><div class="sparkline-null-fill" style="width:${nonNullPct.toFixed(1)}%"></div>${data.nullCount > 0 ? `<div class="sparkline-null-gap" style="width:${nullPct.toFixed(1)}%"></div>` : ""}</div><span class="${metaClass}">${esc(metaLabel)}</span>`;
}

export function createSparklinesController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui: UiChrome;
  onInspectColumn: (colName: string, colIdx?: number) => void;
  onRerenderGrid: () => void;
}): SparklinesController {
  const { state, els, bridge, ui, onInspectColumn, onRerenderGrid } = deps;
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;

  function isEffectiveVisible(): boolean {
    if (state.sparklines.autoPaused === "native") return false;
    if (state.sparklines.autoPaused === "remote") {
      return state.sparklines.allowRemoteScan;
    }
    return state.sparklines.visible;
  }

  function renderHeaderCellHtml(col: ColumnInfo, colIdx: number): string {
    const data = state.sparklines.byColumn.get(colIdx);
    const width = state.layout.currentColWidths[colIdx] ?? 120;
    const narrowCls = width < 78 ? " col-sparkline-narrow" : "";
    const tip = data
      ? buildSparklineTooltip(col, data)
      : `Loading summary for ${col.name}…\nClick to open Column Inspector`;
    return `<div class="col-sparkline${narrowCls}" data-col-idx="${colIdx}" role="button" tabindex="-1" title="${esc(tip)}" aria-label="Column summary sparkline for ${esc(col.name)}">${renderSparklineInnerHtml(data)}</div>`;
  }

  function syncButton(): void {
    const showBtn = state.activeView === "table" && state.columns.length > 0;
    els.sparklinesBtn.style.display = showBtn ? "" : "none";
    if (!showBtn && document.querySelector(".sparklines-menu")) {
      ui.closeContextMenu();
    }
    const autoPaused = state.sparklines.autoPaused;
    if (autoPaused === "native") {
      els.sparklinesBtn.disabled = true;
      els.sparklinesBtn.classList.remove("active");
      els.sparklinesBtn.setAttribute("aria-pressed", "false");
      els.sparklinesBtn.setAttribute("aria-expanded", "false");
      els.sparklinesBtn.innerHTML = `${SPARKLINES_BTN_ICON} Sparklines`;
      els.sparklinesBtn.title =
        "Full-table sparklines require DuckDB mode (click any column icon to inspect individual columns)";
      return;
    }
    els.sparklinesBtn.disabled = false;
    if (autoPaused === "remote" && !state.sparklines.allowRemoteScan) {
      els.sparklinesBtn.classList.remove("active");
      els.sparklinesBtn.setAttribute("aria-pressed", "false");
      els.sparklinesBtn.innerHTML = `${SPARKLINES_BTN_ICON} Sparklines · paused ${SPARKLINES_CARET}`;
      els.sparklinesBtn.title =
        "Sparklines paused on remote table to avoid background scans — click to pick Sampled (50K) or Full table";
      return;
    }
    const visible = isEffectiveVisible();
    if (!visible) {
      els.sparklinesBtn.classList.remove("active");
      els.sparklinesBtn.setAttribute("aria-pressed", "false");
      els.sparklinesBtn.innerHTML = `${SPARKLINES_BTN_ICON} Sparklines ${SPARKLINES_CARET}`;
      els.sparklinesBtn.title = "Sparklines hidden — click to enable";
      return;
    }

    let badge = "";
    let tip = "Configure inline column-header sparklines";
    const activeScope = state.sparklines.activeScope;
    const rowCount = state.sparklines.activeRowCount;
    if (state.sparklines.loading && activeScope === null) {
      badge = "…";
      tip = "Computing column-header sparklines…";
    } else if (activeScope === "sampled") {
      const sampleLabel =
        rowCount !== null ? formatSparkCount(rowCount) : "50K";
      badge = ` · ${sampleLabel} sample`;
      tip = `Showing sparklines from a random sample of ${rowCount !== null ? rowCount.toLocaleString() : "50,000"} rows — click to switch to Full table (exact) or turn off`;
    } else if (state.source.kind === "query" && state.source.truncated) {
      badge = " · 10K cap";
      tip = "Query result capped at 10,000 rows — click to hide sparklines";
    } else if (rowCount !== null) {
      badge = ` · ${formatSparkCount(rowCount)}`;
      const scopeWord =
        activeScope === "filtered_table"
          ? "filtered view"
          : activeScope === "query"
            ? "query result"
            : "full table";
      tip = `Showing exact sparklines across ${rowCount.toLocaleString()} rows (${scopeWord}) — click to configure`;
    }
    els.sparklinesBtn.classList.add("active");
    els.sparklinesBtn.setAttribute("aria-pressed", "true");
    els.sparklinesBtn.innerHTML = `${SPARKLINES_BTN_ICON} Sparklines${esc(badge)} ${SPARKLINES_CARET}`;
    els.sparklinesBtn.title = tip;
  }

  function requestColumns(colIndices: number[]): void {
    if (!isEffectiveVisible() || state.columns.length === 0) return;
    const resultId = getResultId(state.source);
    if (resultId === null) return;
    const missing = colIndices.filter(
      (idx) =>
        idx >= 0 &&
        idx < state.columns.length &&
        !state.sparklines.requestedColumns.has(idx)
    );
    if (missing.length === 0) return;
    for (const idx of missing) {
      state.sparklines.requestedColumns.add(idx);
    }
    state.sparklines.loading = true;
    syncButton();
    bridge.postMessage({
      type: "getColumnSparklines",
      resultId,
      columnIndices: missing,
      columns: missing.map((idx) => state.columns[idx].name),
      mode: state.sparklines.scanMode,
      requestGen: state.sparklines.requestGen,
      ...(state.sparklines.allowRemoteScan ? { allowRemoteScan: true } : {}),
    });
  }

  function requestForCurrentResult(): void {
    if (!isEffectiveVisible() || state.columns.length === 0) return;
    const count = Math.min(state.columns.length, SPARKLINE_DEFAULT_MAX_COLS);
    const initial: number[] = [];
    for (let i = 0; i < count; i++) {
      initial.push(i);
    }
    requestColumns(initial);
  }

  function requestVisibleColumns(): void {
    if (
      !isEffectiveVisible() ||
      state.columns.length <= SPARKLINE_DEFAULT_MAX_COLS ||
      state.activeView !== "table"
    ) {
      return;
    }
    const scrollLeft = els.gridContainer.scrollLeft;
    const viewRight = scrollLeft + els.gridContainer.clientWidth;
    if (viewRight <= scrollLeft) return;
    let x = state.layout.currentRowNumWidth;
    const missing: number[] = [];
    for (let i = 0; i < state.columns.length; i++) {
      const w = state.layout.currentColWidths[i] ?? 120;
      if (x + w >= scrollLeft && x <= viewRight) {
        if (!state.sparklines.requestedColumns.has(i)) {
          missing.push(i);
        }
      }
      x += w;
    }
    if (missing.length > 0) {
      requestColumns(missing);
    }
  }

  function scheduleVisibleCheck(): void {
    if (
      !isEffectiveVisible() ||
      state.columns.length <= SPARKLINE_DEFAULT_MAX_COLS
    ) {
      return;
    }
    if (scrollTimer !== null) {
      clearTimeout(scrollTimer);
    }
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      requestVisibleColumns();
    }, 150);
  }

  function patchDom(colIdx: number, data: ColumnSparklineData): void {
    const col = state.columns[colIdx];
    if (!col) return;
    const el = els.dataGrid.querySelector(
      `thead th[data-col-idx="${colIdx}"] .col-sparkline`
    ) as HTMLElement | null;
    if (!el) return;
    el.innerHTML = renderSparklineInnerHtml(data);
    el.title = buildSparklineTooltip(col, data);
    const width = state.layout.currentColWidths[colIdx] ?? 120;
    el.classList.toggle("col-sparkline-narrow", width < 78);
  }

  function handleMessage(msg: ColumnSparklinesMsg): void {
    const activeId = getResultId(state.source);
    if (activeId !== null && msg.resultId !== activeId) return;
    if (
      msg.requestGen !== undefined &&
      msg.requestGen !== state.sparklines.requestGen
    ) {
      return;
    }
    let sawSampled = state.sparklines.activeScope === "sampled";
    for (const item of msg.sparklines) {
      if (item.scope === "sampled") sawSampled = true;
      const colIdx =
        typeof item.colIdx === "number" &&
        Number.isInteger(item.colIdx) &&
        item.colIdx >= 0 &&
        item.colIdx < state.columns.length
          ? item.colIdx
          : state.columns.findIndex((c) => c.name === item.column);
      if (colIdx < 0) continue;
      state.sparklines.byColumn.set(colIdx, item);
      state.sparklines.requestedColumns.add(colIdx);
      if (isEffectiveVisible()) {
        patchDom(colIdx, item);
      }
    }
    let hasPending = false;
    for (const reqIdx of state.sparklines.requestedColumns) {
      if (!state.sparklines.byColumn.has(reqIdx)) {
        hasPending = true;
        break;
      }
    }
    state.sparklines.loading = hasPending;
    const first = msg.sparklines[0];
    if (first) {
      state.sparklines.activeScope = sawSampled ? "sampled" : first.scope;
      state.sparklines.activeRowCount = first.totalRows;
    }
    syncButton();
  }

  function applyMode(nextMode: "off" | SparklineScanMode): void {
    if (state.sparklines.autoPaused === "native") return;
    if (nextMode === "off") {
      state.sparklines.loading = false;
      if (state.sparklines.autoPaused === "remote") {
        state.sparklines.allowRemoteScan = false;
      } else {
        state.sparklines.userOverridden = true;
        state.sparklines.visible = false;
      }
      syncButton();
      onRerenderGrid();
      return;
    }

    const modeChanged = state.sparklines.scanMode !== nextMode;
    state.sparklines.scanMode = nextMode;
    if (state.sparklines.autoPaused === "remote") {
      state.sparklines.allowRemoteScan = true;
    } else {
      state.sparklines.userOverridden = true;
      state.sparklines.visible = true;
    }
    if (modeChanged || state.sparklines.byColumn.size === 0) {
      state.sparklines.requestGen++;
      state.sparklines.byColumn.clear();
      state.sparklines.requestedColumns.clear();
      state.sparklines.activeScope = null;
      state.sparklines.activeRowCount = null;
      state.sparklines.loading = false;
    }
    syncButton();
    onRerenderGrid();
    requestForCurrentResult();
  }

  function syncTableView(): void {
    syncButton();
    if (state.activeView !== "table" || state.columns.length === 0) return;
    const expectedSparklines = isEffectiveVisible();
    const domHasSparklines = els.dataGrid.classList.contains("has-sparklines");
    const domColCount = els.dataGrid.querySelectorAll(
      "thead th[data-col-idx]"
    ).length;
    if (
      domHasSparklines !== expectedSparklines ||
      domColCount !== state.columns.length
    ) {
      onRerenderGrid();
      if (expectedSparklines) {
        requestForCurrentResult();
      }
    }
  }

  function openMenu(): void {
    if (
      state.sparklines.autoPaused === "native" ||
      state.activeView !== "table"
    ) {
      return;
    }
    if (document.querySelector(".sparklines-menu")) {
      ui.closeContextMenu();
      els.sparklinesBtn.setAttribute("aria-expanded", "false");
      return;
    }
    ui.closeTransientPopovers();

    const menu = document.createElement("div");
    menu.className = "context-menu sparklines-menu";

    const active = isEffectiveVisible();
    const header = document.createElement("div");
    header.className = "sparklines-menu-header";
    if (
      state.sparklines.autoPaused === "remote" &&
      !state.sparklines.allowRemoteScan
    ) {
      header.textContent = "Paused on remote table";
    } else if (!active) {
      header.textContent = "Sparklines hidden";
    } else if (state.sparklines.activeScope === "sampled") {
      const n = state.sparklines.activeRowCount;
      header.textContent = `Random sample · ${n !== null ? n.toLocaleString() : "50,000"} rows`;
    } else if (state.source.kind === "query" && state.source.truncated) {
      header.textContent = "Query result · 10,000 rows (capped)";
    } else if (state.sparklines.activeRowCount !== null) {
      const word =
        state.sparklines.activeScope === "filtered_table"
          ? "Filtered view"
          : state.sparklines.activeScope === "query"
            ? "Query result"
            : "Full table";
      header.textContent = `${word} · ${state.sparklines.activeRowCount.toLocaleString()} rows`;
    } else {
      header.textContent = state.sparklines.loading
        ? "Computing sparklines…"
        : "Sparklines enabled";
    }
    menu.appendChild(header);
    ui.addContextMenuSeparator(menu);

    ui.addContextMenuItem(
      menu,
      `${!active ? "✓ " : ""}Off (Hide sparklines)`,
      () => {
        els.sparklinesBtn.setAttribute("aria-expanded", "false");
        applyMode("off");
      }
    );

    const canChooseSample =
      state.source.kind === "table" &&
      (Boolean(state.hasMore) ||
        state.totalRows < 0 ||
        state.totalRows > 50_000 ||
        state.sparklines.autoPaused === "remote");

    if (canChooseSample) {
      const isSampled =
        active &&
        (state.sparklines.activeScope === "sampled" ||
          state.sparklines.scanMode === "sampled");
      const isFull =
        active &&
        (state.sparklines.activeScope === "table" ||
          state.sparklines.activeScope === "filtered_table" ||
          state.sparklines.scanMode === "full");
      ui.addContextMenuItem(
        menu,
        `${isSampled ? "✓ " : ""}Sampled (50K rows)`,
        () => {
          els.sparklinesBtn.setAttribute("aria-expanded", "false");
          applyMode("sampled");
        },
        "Fast random sample of 50,000 rows"
      );
      ui.addContextMenuItem(
        menu,
        `${isFull ? "✓ " : ""}Full table (exact)`,
        () => {
          els.sparklinesBtn.setAttribute("aria-expanded", "false");
          applyMode("full");
        },
        "Scan all rows for exact distributions and distinct counts"
      );
    } else if (state.source.kind === "table") {
      const label =
        state.totalRows >= 0
          ? `Full table (${state.totalRows.toLocaleString()} rows)`
          : "Full table (exact)";
      ui.addContextMenuItem(menu, `${active ? "✓ " : ""}${label}`, () => {
        els.sparklinesBtn.setAttribute("aria-expanded", "false");
        applyMode("full");
      });
    } else {
      const label =
        state.source.kind === "query" && state.source.truncated
          ? "First 10,000 rows (capped)"
          : `Query result (${state.totalRows.toLocaleString()} rows)`;
      ui.addContextMenuItem(menu, `${active ? "✓ " : ""}${label}`, () => {
        els.sparklinesBtn.setAttribute("aria-expanded", "false");
        applyMode("full");
      });
    }

    const rect = els.sparklinesBtn.getBoundingClientRect();
    els.sparklinesBtn.setAttribute("aria-expanded", "true");
    ui.mountContextMenu(
      menu,
      { x: Math.max(8, rect.left), y: rect.bottom + 4 },
      true
    );
  }

  function initButtons(): void {
    els.dataGrid
      .querySelectorAll<HTMLElement>(".col-sparkline")
      .forEach((el) => {
        el.addEventListener("click", (e) => {
          if (e.altKey) return;
          e.preventDefault();
          e.stopPropagation();
          const idx = parseInt(el.getAttribute("data-col-idx") ?? "-1", 10);
          const colName = idx >= 0 ? state.columns[idx]?.name : undefined;
          if (colName) {
            onInspectColumn(colName, idx);
          }
        });
      });
  }

  function updateNarrowClass(th: Element, widthPx: number): void {
    const sparkEl = th.querySelector(".col-sparkline");
    if (sparkEl) {
      sparkEl.classList.toggle("col-sparkline-narrow", widthPx < 78);
    }
  }

  return {
    isEffectiveVisible,
    renderHeaderCellHtml,
    syncButton,
    openMenu,
    requestForCurrentResult,
    requestVisibleColumns,
    scheduleVisibleCheck,
    handleMessage,
    initButtons,
    syncTableView,
    updateNarrowClass,
  };
}
