import {
  SPARKLINE_TOP_VALUES_LIMIT,
  getColumnTypeFamily,
  type ColumnFilterOp,
  type ColumnHistogramBin,
  type ColumnSummaryMsg,
  type ColumnSummaryStats,
  type SortDir,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, formatNumber, type WebviewElements } from "./dom";
import {
  getColWidthKey,
  getResultId,
  getSortState,
  type ViewerState,
} from "./state";

export interface InspectorController {
  openColumn(colName: string, colIdx?: number): void;
  close(): void;
  syncForNewResult(): void;
  syncVisibilityForActiveView(view: "table" | "chart" | "diagram" | "diff"): void;
  handleColumnSummary(msg: ColumnSummaryMsg): void;
  refreshHeaderState(): void;
}

function formatStatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (Number.isInteger(n)) return n.toLocaleString();
  const abs = Math.abs(n);
  if (abs >= 1e9 || (abs > 0 && abs < 1e-4)) {
    return n.toExponential(2);
  }
  if (abs >= 1000) {
    return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
  }
  return n.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function formatFilterNumBound(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return Number(n.toPrecision(10)).toString();
}

function formatPct(part: number, total: number): string {
  if (total <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return pct >= 10 || Number.isInteger(pct)
    ? `${pct.toFixed(0)}%`
    : `${pct.toFixed(1)}%`;
}

function getScopeLabel(summary: ColumnSummaryStats): string {
  switch (summary.scope) {
    case "table":
      return "Full table";
    case "filtered_table":
      return "Filtered view";
    case "query":
      return summary.truncated ? "Query (capped)" : "Query result";
    case "memory":
      return "Page memory";
  }
}

export function createInspectorController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  onApplyFilter: (filter: {
    column: string;
    op: ColumnFilterOp;
    value?: string;
    columnType?: string;
  }) => void;
  onApplyFilterBatch: (
    filters: {
      column: string;
      op: ColumnFilterOp;
      value?: string;
      columnType?: string;
    }[],
    label: string
  ) => void;
  onOpenFilterPopover: (opts: {
    anchorRect: { left: number; top: number; bottom: number };
    column: string;
    columnType: string;
  }) => void;
  onSortColumn: (colName: string, dir: SortDir | null) => void;
  onToggleVisual: (colName: string, mode: "bars" | "pills") => void;
  onValueCounts: (colName: string) => void;
  onInspectorChanged: () => void;
}): InspectorController {
  const {
    state,
    els,
    bridge,
    onApplyFilter,
    onApplyFilterBatch,
    onOpenFilterPopover,
    onSortColumn,
    onToggleVisual,
    onValueCounts,
    onInspectorChanged,
  } = deps;

  function syncDrawerVisibility(): void {
    const visible = state.inspector.open && state.activeView === "table";
    els.columnInspector.style.display = visible ? "flex" : "none";
    els.inspectorResizer.style.display = visible ? "block" : "none";
  }

  function isDuplicateColumnName(colName: string): boolean {
    let count = 0;
    for (const c of state.columns) {
      if (c.name === colName) {
        count++;
        if (count > 1) return true;
      }
    }
    return false;
  }

  function renderInspectorHeader(
    colName: string,
    colType: string,
    colIdx: number | null
  ): void {
    els.inspectorColName.textContent = colName;
    els.inspectorColName.title = colName;
    const dupSuffix =
      colIdx !== null && isDuplicateColumnName(colName)
        ? ` · col ${colIdx + 1}`
        : "";
    els.inspectorColType.textContent = `${colType.toLowerCase()}${dupSuffix}`;
  }

  function renderLoading(): void {
    els.inspectorBody.innerHTML =
      '<div class="inspector-loading">Computing column summary…</div>';
  }

  function renderHistogramSvg(
    bins: readonly ColumnHistogramBin[],
    histogramKind: "numeric" | "date",
    interactive: boolean
  ): string {
    const maxCount = Math.max(1, ...bins.map((b) => b.count));
    const width = 240;
    const height = 74;
    const gap = 2;
    const barW = (width - gap * (bins.length - 1)) / bins.length;

    const rects = bins
      .map((bin, idx) => {
        const x = idx * (barW + gap);
        const h =
          bin.count > 0 ? Math.max(3, (bin.count / maxCount) * (height - 4)) : 2;
        const y = height - h;
        const lowLabel =
          bin.lowLabel ?? formatStatNumber(bin.low);
        const highLabel =
          bin.highLabel ?? formatStatNumber(bin.high);
        const opClose = idx === bins.length - 1 ? "]" : ")";
        const tip = `[${lowLabel}, ${highLabel}${opClose}: ${bin.count.toLocaleString()} row${bin.count === 1 ? "" : "s"}${interactive ? " — click to filter" : ""}`;
        const cls =
          bin.count > 0
            ? "inspector-hist-bar"
            : "inspector-hist-bar inspector-hist-bar-zero";
        return `<rect class="${cls}" data-bin-idx="${idx}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5"><title>${esc(tip)}</title></rect>`;
      })
      .join("");

    const firstLabel =
      bins[0]?.lowLabel ?? formatStatNumber(bins[0]?.low);
    const lastLabel =
      bins[bins.length - 1]?.highLabel ??
      formatStatNumber(bins[bins.length - 1]?.high);
    const title =
      histogramKind === "date"
        ? interactive
          ? "Time Distribution (click bar to filter)"
          : "Time Distribution"
        : interactive
          ? "Distribution (click bar to filter)"
          : "Distribution";

    return (
      `<div class="inspector-section">` +
      `<div class="inspector-section-title"><span>${title}</span></div>` +
      `<div class="inspector-hist-wrap">` +
      `<svg class="inspector-hist-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${rects}</svg>` +
      `<div class="inspector-hist-axis"><span>${esc(firstLabel)}</span><span>${esc(lastLabel)}</span></div>` +
      `</div></div>`
    );
  }

  function renderSummaryBody(summary: ColumnSummaryStats): void {
    const parts: string[] = [];
    const total = summary.totalRows;
    const isDup = isDuplicateColumnName(summary.column);
    const dupActionTitle =
      "Alias duplicate column names in SQL to sort or filter this column";
    const emptyCnt = summary.emptyStringCount ?? 0;
    const nonEmptyValid =
      summary.typeFamily === "text"
        ? Math.max(0, summary.nonNullCount - emptyCnt)
        : summary.nonNullCount;

    parts.push(
      `<div class="inspector-scope">` +
        `<span class="inspector-scope-badge">${esc(getScopeLabel(summary))}</span>` +
        `<span>${total.toLocaleString()} row${total === 1 ? "" : "s"}</span>` +
        `</div>`
    );

    const colMeta =
      state.inspector.colIdx !== null
        ? state.columns[state.inspector.colIdx]
        : state.columns.find((c) => c.name === summary.column);
    if (colMeta?.storedAsTextReason) {
      parts.push(
        `<div class="inspector-fallback-note">⚠ ${esc(colMeta.storedAsTextReason)}</div>`
      );
    }

    const validPct = total > 0 ? (nonEmptyValid / total) * 100 : 0;
    const emptyPct = total > 0 ? (emptyCnt / total) * 100 : 0;
    const nullPct = total > 0 ? (summary.nullCount / total) * 100 : 0;

    parts.push(
      `<div class="inspector-section">` +
        `<div class="inspector-section-title"><span>Completeness</span><span>${formatPct(summary.nonNullCount, total)} non-null</span></div>` +
        `<div class="inspector-completeness-bar" title="Non-null: ${summary.nonNullCount.toLocaleString()} · NULL: ${summary.nullCount.toLocaleString()}${summary.typeFamily === "text" ? ` · Empty: ${emptyCnt.toLocaleString()}` : ""}">` +
        (validPct > 0 ? `<div class="seg-valid" style="width:${validPct.toFixed(2)}%"></div>` : "") +
        (emptyPct > 0 ? `<div class="seg-empty" style="width:${emptyPct.toFixed(2)}%"></div>` : "") +
        (nullPct > 0 ? `<div class="seg-null" style="width:${nullPct.toFixed(2)}%"></div>` : "") +
        `</div>` +
        `<div class="inspector-kpis">` +
        (summary.nullCount > 0
          ? `<button type="button" class="inspector-kpi" data-action="filter-not-null" title="Click to exclude NULLs">` +
            `<span class="inspector-kpi-label">Non-null</span>` +
            `<span class="inspector-kpi-value">${formatNumber(summary.nonNullCount)} (${formatPct(summary.nonNullCount, total)})</span>` +
            `</button>`
          : `<div class="inspector-kpi">` +
            `<span class="inspector-kpi-label">Non-null</span>` +
            `<span class="inspector-kpi-value">${formatNumber(summary.nonNullCount)} (${formatPct(summary.nonNullCount, total)})</span>` +
            `</div>`) +
        (summary.nullCount > 0
          ? `<button type="button" class="inspector-kpi" data-action="filter-null" title="Click to filter NULL values">` +
            `<span class="inspector-kpi-label">NULLs</span>` +
            `<span class="inspector-kpi-value">${formatNumber(summary.nullCount)} (${formatPct(summary.nullCount, total)})</span>` +
            `</button>`
          : `<div class="inspector-kpi">` +
            `<span class="inspector-kpi-label">NULLs</span>` +
            `<span class="inspector-kpi-value">0 (0%)</span>` +
            `</div>`) +
        `<div class="inspector-kpi">` +
        `<span class="inspector-kpi-label">Distinct</span>` +
        `<span class="inspector-kpi-value">${
          summary.distinctCount === null
            ? "—"
            : `${summary.distinctCount.toLocaleString()}${summary.nonNullCount > 0 ? ` (${formatPct(summary.distinctCount, summary.nonNullCount)})` : ""}`
        }</span>` +
        `</div>` +
        (summary.typeFamily === "text"
          ? emptyCnt > 0
            ? `<button type="button" class="inspector-kpi" data-action="filter-empty" title="Click to filter empty strings ('')">` +
              `<span class="inspector-kpi-label">Empty ""</span>` +
              `<span class="inspector-kpi-value">${formatNumber(emptyCnt)} (${formatPct(emptyCnt, total)})</span>` +
              `</button>`
            : `<div class="inspector-kpi">` +
              `<span class="inspector-kpi-label">Empty ""</span>` +
              `<span class="inspector-kpi-value">0</span>` +
              `</div>`
          : `<div class="inspector-kpi">` +
            `<span class="inspector-kpi-label">Type</span>` +
            `<span class="inspector-kpi-value">${esc(summary.typeFamily)}</span>` +
            `</div>`) +
        `</div></div>`
    );

    if (summary.histogram && summary.histogram.length > 0 && summary.histogramKind) {
      parts.push(
        renderHistogramSvg(summary.histogram, summary.histogramKind, !isDup)
      );
    }

    if (summary.typeFamily === "number") {
      const statItems: string[] = [
        `<div class="inspector-stat-item"><span class="inspector-stat-label">Min</span><span class="inspector-stat-val" title="${esc(summary.min ?? "—")}">${esc(summary.min ?? "—")}</span></div>`,
        `<div class="inspector-stat-item"><span class="inspector-stat-label">Max</span><span class="inspector-stat-val" title="${esc(summary.max ?? "—")}">${esc(summary.max ?? "—")}</span></div>`,
        `<div class="inspector-stat-item"><span class="inspector-stat-label">Mean</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.mean))}</span></div>`,
        `<div class="inspector-stat-item"><span class="inspector-stat-label">Std Dev</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.stdDev))}</span></div>`,
      ];
      if (summary.median !== undefined) {
        statItems.push(
          `<div class="inspector-stat-item"><span class="inspector-stat-label">P25</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.p25))}</span></div>`,
          `<div class="inspector-stat-item"><span class="inspector-stat-label">Median</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.median))}</span></div>`,
          `<div class="inspector-stat-item"><span class="inspector-stat-label">P75</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.p75))}</span></div>`
        );
      }
      statItems.push(
        `<div class="inspector-stat-item"><span class="inspector-stat-label">Sum</span><span class="inspector-stat-val">${esc(formatStatNumber(summary.sum))}</span></div>`
      );
      if ((summary.zeroCount ?? 0) > 0) {
        statItems.push(
          `<button type="button" class="inspector-stat-item" data-action="filter-zero" title="Click to filter = 0"><span class="inspector-stat-label">Zeros</span><span class="inspector-stat-val">${summary.zeroCount!.toLocaleString()}</span></button>`
        );
      }
      if ((summary.negativeCount ?? 0) > 0) {
        statItems.push(
          `<button type="button" class="inspector-stat-item" data-action="filter-negative" title="Click to filter < 0"><span class="inspector-stat-label">Negatives</span><span class="inspector-stat-val">${summary.negativeCount!.toLocaleString()}</span></button>`
        );
      }
      parts.push(
        `<div class="inspector-section">` +
          `<div class="inspector-section-title"><span>Summary Stats</span></div>` +
          `<div class="inspector-stats-grid">${statItems.join("")}</div>` +
          `</div>`
      );
    } else if (summary.typeFamily === "date") {
      parts.push(
        `<div class="inspector-section">` +
          `<div class="inspector-section-title"><span>Range</span></div>` +
          `<div class="inspector-stats-grid">` +
          `<div class="inspector-stat-item" style="grid-column:1/-1"><span class="inspector-stat-label">Earliest</span><span class="inspector-stat-val" title="${esc(summary.min ?? "—")}">${esc(summary.min ?? "—")}</span></div>` +
          `<div class="inspector-stat-item" style="grid-column:1/-1"><span class="inspector-stat-label">Latest</span><span class="inspector-stat-val" title="${esc(summary.max ?? "—")}">${esc(summary.max ?? "—")}</span></div>` +
          `</div></div>`
      );
    } else if (summary.typeFamily === "text" && summary.nonNullCount > 0) {
      parts.push(
        `<div class="inspector-section">` +
          `<div class="inspector-section-title"><span>String Length</span></div>` +
          `<div class="inspector-stats-grid">` +
          `<div class="inspector-stat-item"><span class="inspector-stat-label">Min</span><span class="inspector-stat-val">${formatStatNumber(summary.minLength)}</span></div>` +
          `<div class="inspector-stat-item"><span class="inspector-stat-label">Avg</span><span class="inspector-stat-val">${formatStatNumber(summary.avgLength)}</span></div>` +
          `<div class="inspector-stat-item"><span class="inspector-stat-label">Max</span><span class="inspector-stat-val">${formatStatNumber(summary.maxLength)}</span></div>` +
          `</div></div>`
      );
    }

    if (summary.topValues && (summary.topValues.length > 0 || summary.nullCount > 0)) {
      let catBarHtml = "";
      if (summary.topValues.length > 0 && total > 0) {
        let topBarSum = 0;
        const barSegs = summary.topValues
          .slice(0, SPARKLINE_TOP_VALUES_LIMIT)
          .map((item, idx) => {
            topBarSum += item.count;
            if (item.count <= 0) return "";
            const displayVal = item.value === "" ? '"" (empty)' : item.value;
            const w = (item.count / total) * 100;
            return `<button type="button" class="inspector-cat-seg sparkline-cat-c${idx}" data-top-idx="${idx}" style="width:${w.toFixed(2)}%" title="${esc(displayVal)}: ${item.count.toLocaleString()} (${formatPct(item.count, total)}) — click to filter" aria-label="Filter ${esc(summary.column)} = ${esc(displayVal)}"></button>`;
          })
          .join("");
        const otherBarCount = Math.max(0, summary.nonNullCount - topBarSum);
        const otherSeg =
          otherBarCount > 0
            ? `<div class="inspector-cat-seg sparkline-cat-other" style="width:${((otherBarCount / total) * 100).toFixed(2)}%" title="Other values: ${otherBarCount.toLocaleString()} (${formatPct(otherBarCount, total)})"></div>`
            : "";
        const nullSeg =
          summary.nullCount > 0
            ? `<div class="inspector-cat-seg inspector-cat-null" style="width:${((summary.nullCount / total) * 100).toFixed(2)}%" title="NULL: ${summary.nullCount.toLocaleString()} (${formatPct(summary.nullCount, total)})"></div>`
            : "";
        catBarHtml = `<div class="inspector-cat-bar">${barSegs}${otherSeg}${nullSeg}</div>`;
      }
      const maxTop = Math.max(
        1,
        ...summary.topValues.map((v) => v.count),
        summary.nullCount
      );
      const rowsHtml = summary.topValues
        .map((item, idx) => {
          const barW = Math.max(2, (item.count / maxTop) * 100);
          const displayVal = item.value === "" ? '"" (empty)' : item.value;
          const swatchHtml =
            total > 0
              ? `<span class="inspector-top-swatch ${idx < SPARKLINE_TOP_VALUES_LIMIT ? `sparkline-cat-c${idx}` : "sparkline-cat-other"}" aria-hidden="true"></span>`
              : "";
          return (
            `<div class="inspector-top-row">` +
            `<button type="button" class="inspector-top-btn" data-top-idx="${idx}" title="Filter ${esc(summary.column)} = ${esc(item.value)}">` +
            `<span class="inspector-top-fill" style="width:${barW.toFixed(1)}%"></span>` +
            swatchHtml +
            `<span class="inspector-top-label">${esc(displayVal)}</span>` +
            `<span class="inspector-top-count">${formatNumber(item.count)} · ${formatPct(item.count, total)}</span>` +
            `</button>` +
            `<button type="button" class="inspector-top-exclude" data-exclude-idx="${idx}" title="Exclude ${esc(item.value)}">≠</button>` +
            `</div>`
          );
        })
        .join("");
      const otherHtml =
        (summary.otherCount ?? 0) > 0
          ? `<div class="inspector-top-other">+ ${summary.otherCount!.toLocaleString()} in other values</div>`
          : "";
      parts.push(
        `<div class="inspector-section">` +
          `<div class="inspector-section-title"><span>Top Values</span></div>` +
          catBarHtml +
          `<div class="inspector-top-list">${rowsHtml}${otherHtml}</div>` +
          `</div>`
      );
    }

    const { sortColumn, sortDir } = getSortState(state.source);
    const isSortedAsc = sortColumn === summary.column && sortDir === "ASC";
    const isSortedDesc = sortColumn === summary.column && sortDir === "DESC";
    const visKey = getColWidthKey(state.source, summary.column);
    const currentVisual = state.layout.columnVisuals.get(visKey);

    const actionButtons: string[] = [
      `<button type="button" class="inspector-action-btn${isSortedAsc ? " active" : ""}" data-action="sort-asc"${isDup ? ` disabled title="${esc(dupActionTitle)}"` : ' title="Sort ascending"'}>Sort ↑</button>`,
      `<button type="button" class="inspector-action-btn${isSortedDesc ? " active" : ""}" data-action="sort-desc"${isDup ? ` disabled title="${esc(dupActionTitle)}"` : ' title="Sort descending"'}>Sort ↓</button>`,
      `<button type="button" class="inspector-action-btn" data-action="open-filter"${isDup ? ` disabled title="${esc(dupActionTitle)}"` : ' title="Filter this column"'}>Filter…</button>`,
    ];
    if (getColumnTypeFamily(summary.columnType) === "number") {
      actionButtons.push(
        `<button type="button" class="inspector-action-btn${currentVisual === "bars" ? " active" : ""}" data-action="toggle-bars" title="Toggle inline data bars">Bars</button>`
      );
    }
    actionButtons.push(
      `<button type="button" class="inspector-action-btn${currentVisual === "pills" ? " active" : ""}" data-action="toggle-pills" title="Color cells by value">Pills</button>`,
      `<button type="button" class="inspector-action-btn" data-action="value-counts"${isDup ? ` disabled title="${esc(dupActionTitle)}"` : ' title="Run GROUP BY value counts query"'}>Value counts</button>`
    );

    parts.push(`<div class="inspector-actions">${actionButtons.join("")}</div>`);
    els.inspectorBody.innerHTML = parts.join("");

    if (!isDup) {
      els.inspectorBody
        .querySelectorAll<SVGElement>(".inspector-hist-bar[data-bin-idx]")
        .forEach((rect) => {
          rect.addEventListener("click", () => {
            const idx = parseInt(rect.getAttribute("data-bin-idx") ?? "-1", 10);
            const bins = summary.histogram;
            if (!bins || idx < 0 || idx >= bins.length) return;
            const bin = bins[idx];
            if (bin.count <= 0) return;
            const isLast = idx === bins.length - 1;
            const upperOp: ColumnFilterOp = isLast ? "lte" : "lt";
            if (summary.histogramKind === "date" && bin.lowLabel && bin.highLabel) {
              onApplyFilterBatch(
                [
                  {
                    column: summary.column,
                    op: "gte",
                    value: bin.lowLabel,
                    columnType: summary.columnType,
                  },
                  {
                    column: summary.column,
                    op: upperOp,
                    value: bin.highLabel,
                    columnType: summary.columnType,
                  },
                ],
                `filter ${summary.column} range`
              );
            } else {
              onApplyFilterBatch(
                [
                  {
                    column: summary.column,
                    op: "gte",
                    value: formatFilterNumBound(bin.low),
                    columnType: summary.columnType,
                  },
                  {
                    column: summary.column,
                    op: upperOp,
                    value: formatFilterNumBound(bin.high),
                    columnType: summary.columnType,
                  },
                ],
                `filter ${summary.column} range`
              );
            }
          });
        });

      els.inspectorBody
        .querySelectorAll<HTMLButtonElement>("[data-top-idx]")
        .forEach((btn) => {
          btn.addEventListener("click", () => {
            const idx = parseInt(btn.getAttribute("data-top-idx") ?? "-1", 10);
            const item = summary.topValues?.[idx];
            if (!item) return;
            onApplyFilter({
              column: summary.column,
              op: "eq",
              value: item.value,
              columnType: summary.columnType,
            });
          });
        });

      els.inspectorBody
        .querySelectorAll<HTMLButtonElement>("[data-exclude-idx]")
        .forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const idx = parseInt(btn.getAttribute("data-exclude-idx") ?? "-1", 10);
            const item = summary.topValues?.[idx];
            if (!item) return;
            onApplyFilter({
              column: summary.column,
              op: "neq",
              value: item.value,
              columnType: summary.columnType,
            });
          });
        });
    }

    els.inspectorBody
      .querySelectorAll<HTMLElement>("[data-action]")
      .forEach((el) => {
        el.addEventListener("click", () => {
          const action = el.getAttribute("data-action");
          if (
            isDup &&
            action !== "toggle-bars" &&
            action !== "toggle-pills"
          ) {
            return;
          }
          switch (action) {
            case "filter-null":
              onApplyFilter({
                column: summary.column,
                op: "is_null",
                columnType: summary.columnType,
              });
              break;
            case "filter-not-null":
              onApplyFilter({
                column: summary.column,
                op: "is_not_null",
                columnType: summary.columnType,
              });
              break;
            case "filter-empty":
              onApplyFilter({
                column: summary.column,
                op: "eq",
                value: "",
                columnType: summary.columnType,
              });
              break;
            case "filter-zero":
              onApplyFilter({
                column: summary.column,
                op: "eq",
                value: "0",
                columnType: summary.columnType,
              });
              break;
            case "filter-negative":
              onApplyFilter({
                column: summary.column,
                op: "lt",
                value: "0",
                columnType: summary.columnType,
              });
              break;
            case "sort-asc":
              onSortColumn(summary.column, isSortedAsc ? null : "ASC");
              break;
            case "sort-desc":
              onSortColumn(summary.column, isSortedDesc ? null : "DESC");
              break;
            case "open-filter": {
              const rect = el.getBoundingClientRect();
              onOpenFilterPopover({
                anchorRect: {
                  left: rect.left,
                  top: rect.top,
                  bottom: rect.bottom,
                },
                column: summary.column,
                columnType: summary.columnType,
              });
              break;
            }
            case "toggle-bars":
              onToggleVisual(summary.column, "bars");
              renderSummaryBody(summary);
              break;
            case "toggle-pills":
              onToggleVisual(summary.column, "pills");
              renderSummaryBody(summary);
              break;
            case "value-counts":
              onValueCounts(summary.column);
              break;
          }
        });
      });
  }

  function openColumn(colName: string, colIdx?: number): void {
    const resolvedIdx =
      colIdx !== undefined &&
      Number.isInteger(colIdx) &&
      colIdx >= 0 &&
      colIdx < state.columns.length &&
      state.columns[colIdx].name === colName
        ? colIdx
        : state.columns.findIndex((c) => c.name === colName);
    if (resolvedIdx < 0) return;
    const col = state.columns[resolvedIdx];
    state.inspector.open = true;
    state.inspector.column = col.name;
    state.inspector.colIdx = resolvedIdx;
    state.inspector.loading = true;
    state.inspector.summary = null;
    state.inspector.error = null;

    syncDrawerVisibility();
    renderInspectorHeader(col.name, col.type, resolvedIdx);
    renderLoading();
    onInspectorChanged();

    bridge.postMessage({
      type: "getColumnSummary",
      column: col.name,
      colIdx: resolvedIdx,
      resultId: getResultId(state.source) ?? undefined,
    });
  }

  function close(): void {
    if (!state.inspector.open && !state.inspector.column) return;
    state.inspector.open = false;
    state.inspector.column = null;
    state.inspector.colIdx = null;
    state.inspector.loading = false;
    state.inspector.summary = null;
    state.inspector.error = null;
    syncDrawerVisibility();
    onInspectorChanged();
  }

  function syncForNewResult(): void {
    if (!state.inspector.open || !state.inspector.column) return;
    if (
      state.inspector.colIdx !== null &&
      state.columns[state.inspector.colIdx]?.name === state.inspector.column
    ) {
      openColumn(state.inspector.column, state.inspector.colIdx);
    } else if (state.columns.some((c) => c.name === state.inspector.column)) {
      openColumn(state.inspector.column);
    } else {
      close();
    }
  }

  function syncVisibilityForActiveView(
    _view: "table" | "chart" | "diagram" | "diff"
  ): void {
    syncDrawerVisibility();
  }

  function handleColumnSummary(msg: ColumnSummaryMsg): void {
    if (!state.inspector.open || state.inspector.column !== msg.column) return;
    if (
      msg.colIdx !== undefined &&
      state.inspector.colIdx !== null &&
      msg.colIdx !== state.inspector.colIdx
    ) {
      return;
    }
    const currentId = getResultId(state.source);
    if (currentId !== null && msg.resultId !== currentId) return;

    state.inspector.loading = false;
    if (msg.error || !msg.summary) {
      state.inspector.summary = null;
      state.inspector.error = msg.error ?? "Failed to compute column summary.";
      els.inspectorBody.innerHTML = `<div class="inspector-error">${esc(state.inspector.error)}</div>`;
      return;
    }

    state.inspector.summary = msg.summary;
    state.inspector.error = null;
    renderInspectorHeader(
      msg.summary.column,
      msg.summary.columnType,
      msg.colIdx ?? state.inspector.colIdx
    );
    renderSummaryBody(msg.summary);
  }

  function refreshHeaderState(): void {
    if (state.inspector.open && state.inspector.summary) {
      renderSummaryBody(state.inspector.summary);
    }
  }

  els.inspectorCloseBtn.addEventListener("click", close);
  els.inspectorCopyNameBtn.addEventListener("click", () => {
    if (state.inspector.column) {
      void navigator.clipboard.writeText(state.inspector.column);
    }
  });

  els.inspectorResizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = els.columnInspector.offsetWidth;
    els.inspectorResizer.classList.add("active");

    function onMove(ev: MouseEvent): void {
      const nextWidth = Math.max(
        210,
        Math.min(480, startWidth + (startX - ev.clientX))
      );
      els.columnInspector.style.width = `${nextWidth}px`;
    }
    function onUp(): void {
      els.inspectorResizer.classList.remove("active");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });

  els.inspectorResizer.addEventListener("dblclick", () => {
    els.columnInspector.style.width = "280px";
  });

  return {
    openColumn,
    close,
    syncForNewResult,
    syncVisibilityForActiveView,
    handleColumnSummary,
    refreshHeaderState,
  };
}
