import {
  formatTooltipNumber,
  isBucketableDateColumnType,
  isNumericColumnType,
  serializeChartRequestKey,
  type ChartAgg,
  type ChartDateGranularity,
  type ChartQueryRequest,
  type ChartResultMsg,
  type ChartSort,
  type ChartType,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import {
  renderCategoryHorizontal,
  renderCategoryVertical,
  renderHistogram,
  renderLineChart,
  renderScatterChart,
  serializeExportChartSvg,
  truncateLabel,
  type RenderContext,
  type ScatterHoverPoint,
  type TooltipData,
} from "./chartSvg";
import { esc, type WebviewElements } from "./dom";
import { getChartDataKey, getResultId, type ViewerState } from "./state";

function isChartNumericColumn(col: {
  type: string;
  storedAsTextReason?: string;
}): boolean {
  return !col.storedAsTextReason && isNumericColumnType(col.type);
}

const ID_LIKE_COL_RE = /^(?:id|.*_id|uuid|guid)$/i;

export interface ChartsController {
  populateChartControls(): void;
  ensureChartData(): void;
  handleChartResult(msg: ChartResultMsg): void;
  renderChart(): void;
}

export function createChartsController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  onOpenChartSql?: (sql: string) => void;
}): ChartsController {
  const { state, els, bridge, onOpenChartSql } = deps;
  let lastWidth = 0;
  let lastHeight = 0;
  let resizeRaf: number | null = null;
  let lastRenderedLegend: { name: string; color: string }[] = [];

  function syncActionButtons(): void {
    const hasResult = Boolean(state.chart.result) && !state.chart.loading;
    const editDisabled =
      state.source.kind === "query" && Boolean(state.source.disableEditInSql);
    els.chartEditSqlBtn.style.display = editDisabled ? "none" : "";
    els.chartEditSqlBtn.disabled = editDisabled || !hasResult || !onOpenChartSql;
    els.chartEditSqlBtn.title = editDisabled
      ? "Charts run locally on the retrieved result snapshot"
      : "Open generated DuckDB chart query in SQL editor";
    els.chartExportSvgBtn.disabled =
      !hasResult || !els.chartCanvas.querySelector("svg");
  }

  function syncControlVisibility(): void {
    const type = state.chart.type;
    const agg = state.chart.agg;
    const xInfo = state.columns.find((c) => c.name === state.chart.xColName);
    const xIsDate = Boolean(xInfo && isBucketableDateColumnType(xInfo.type));

    const isHist = type === "histogram";
    const isScatter = type === "scatter";
    const isLine = type === "line";
    const isCategory = type === "bar" || type === "hbar";

    const showY = !isHist && (isScatter || agg !== "count");
    const showSwap = !isHist && showY;
    const showAgg = isCategory || isLine;
    const showGroup = !isHist;
    const showSort = isCategory && agg !== "none";
    const showBins = isHist;
    const showDateGran = isLine && xIsDate;

    els.chartYGroup.style.display = showY ? "" : "none";
    els.chartSwapBtn.style.display = showSwap ? "" : "none";
    els.chartAggGroup.style.display = showAgg ? "" : "none";
    els.chartGroupGroup.style.display = showGroup ? "" : "none";
    els.chartSortGroup.style.display = showSort ? "" : "none";
    els.chartBinsGroup.style.display = showBins ? "" : "none";
    els.chartDateGranGroup.style.display = showDateGran ? "" : "none";
  }

  function buildCurrentRequest(): ChartQueryRequest | null {
    if (!state.columns.length || !state.chart.xColName) return null;
    const chartType = state.chart.type;
    const req: ChartQueryRequest = {
      chartType,
      xCol: state.chart.xColName,
      agg: chartType === "histogram" || chartType === "scatter"
        ? "none"
        : state.chart.agg,
    };
    if (
      chartType !== "histogram" &&
      (chartType === "scatter" || req.agg !== "count") &&
      state.chart.yColName
    ) {
      req.yCol = state.chart.yColName;
    }
    if (
      chartType !== "histogram" &&
      state.chart.groupColName &&
      state.chart.groupColName !== state.chart.xColName
    ) {
      req.groupCol = state.chart.groupColName;
    }
    if (chartType === "bar" || chartType === "hbar") {
      req.sort = state.chart.sort;
    }
    if (chartType === "histogram") {
      req.bins = state.chart.bins;
    }
    if (chartType === "line") {
      const xInfo = state.columns.find((c) => c.name === req.xCol);
      if (xInfo && isBucketableDateColumnType(xInfo.type)) {
        req.dateGranularity = state.chart.dateGranularity;
      }
    }
    return req;
  }

  function showTooltip(
    tooltipEl: HTMLElement,
    data: TooltipData,
    clientX: number,
    clientY: number
  ): void {
    const rowsHtml = data.rows
      .map(
        (r) =>
          `<div class="chart-tooltip-row">` +
          (r.color
            ? `<span class="chart-tooltip-swatch" style="background:${r.color}"></span>`
            : "") +
          `<span class="chart-tooltip-label">${esc(r.label)}</span>` +
          `<span class="chart-tooltip-val">${esc(r.value)}</span>` +
          `</div>`
      )
      .join("");
    tooltipEl.innerHTML = `<div class="chart-tooltip-title">${esc(data.title)}</div>${rowsHtml}`;
    tooltipEl.style.display = "block";

    const hostRect = els.chartCanvas.getBoundingClientRect();
    const relX = clientX - hostRect.left;
    const relY = clientY - hostRect.top;
    const ttW = tooltipEl.offsetWidth || 140;
    const ttH = tooltipEl.offsetHeight || 50;
    const hostW = els.chartCanvas.clientWidth || 640;
    const hostH = els.chartCanvas.clientHeight || 360;
    const left =
      relX + 14 + ttW > hostW - 6 ? Math.max(6, relX - ttW - 14) : relX + 14;
    const top = Math.max(6, Math.min(hostH - ttH - 6, relY - 12));
    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  }

  function hideTooltip(tooltipEl: HTMLElement | null): void {
    if (tooltipEl) tooltipEl.style.display = "none";
  }

  function bindSvgInteractions(
    svgEl: SVGSVGElement,
    tooltipEl: HTMLElement,
    ctx: RenderContext
  ): void {
    let activeMark: Element | null = null;

    const clearActiveMark = () => {
      if (activeMark) {
        activeMark.classList.remove("is-active");
        activeMark = null;
      }
    };

    if (ctx.lineHover) {
      const lh = ctx.lineHover;
      const crosshairGroup = svgEl.querySelector<SVGGElement>(".chart-crosshair");
      const crosshairLine = svgEl.querySelector<SVGLineElement>(".chart-crosshair-line");
      const dots = Array.from(
        svgEl.querySelectorAll<SVGCircleElement>(".chart-crosshair-dot")
      );

      svgEl.addEventListener("pointermove", (e) => {
        if (!lh.xValues.length) return;
        const rect = svgEl.getBoundingClientRect();
        if (rect.width <= 0) return;
        const px = ((e.clientX - rect.left) / rect.width) * ctx.svgWidth;
        if (px < lh.padLeft - 8 || px > ctx.svgWidth - lh.padRight + 8) {
          if (crosshairGroup) crosshairGroup.style.display = "none";
          hideTooltip(tooltipEl);
          return;
        }
        let best = lh.xValues[0];
        let bestDist = Infinity;
        for (const xv of lh.xValues) {
          const d = Math.abs(lh.xToPx(xv.x) - px);
          if (d < bestDist) {
            bestDist = d;
            best = xv;
          }
        }
        const snapX = lh.xToPx(best.x);
        if (crosshairGroup) crosshairGroup.style.display = "";
        if (crosshairLine) {
          crosshairLine.setAttribute("x1", snapX.toFixed(1));
          crosshairLine.setAttribute("x2", snapX.toFixed(1));
        }
        const rows: TooltipData["rows"] = [];
        for (let si = 0; si < lh.series.length; si++) {
          const s = lh.series[si];
          const val = s.byX.get(best.x);
          const dot = dots[si];
          if (val !== undefined) {
            if (dot) {
              dot.style.display = "";
              dot.setAttribute("cx", snapX.toFixed(1));
              dot.setAttribute("cy", lh.yToPx(val).toFixed(1));
            }
            rows.push({
              color: s.color,
              label:
                lh.series.length > 1
                  ? s.name
                  : state.chart.result?.yLabel ?? s.name,
              value: formatTooltipNumber(val),
            });
          } else if (dot) {
            dot.style.display = "none";
          }
        }
        if (rows.length > 0) {
          showTooltip(tooltipEl, { title: best.label, rows }, e.clientX, e.clientY);
        } else {
          hideTooltip(tooltipEl);
        }
      });

      svgEl.addEventListener("pointerleave", () => {
        if (crosshairGroup) crosshairGroup.style.display = "none";
        hideTooltip(tooltipEl);
      });
      return;
    }

    if (ctx.scatterPoints) {
      const pts = ctx.scatterPoints;
      const focusRing = svgEl.querySelector<SVGCircleElement>(
        ".chart-scatter-focus"
      );
      svgEl.addEventListener("pointermove", (e) => {
        const rect = svgEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const px = ((e.clientX - rect.left) / rect.width) * ctx.svgWidth;
        const py = ((e.clientY - rect.top) / rect.height) * ctx.svgHeight;
        let best: ScatterHoverPoint | null = null;
        let bestDistSq = 18 * 18;
        for (const p of pts) {
          const dx = p.cx - px;
          const dy = p.cy - py;
          const dSq = dx * dx + dy * dy;
          if (dSq <= bestDistSq) {
            bestDistSq = dSq;
            best = p;
          }
        }
        if (!best) {
          if (focusRing) focusRing.style.display = "none";
          hideTooltip(tooltipEl);
          return;
        }
        if (focusRing) {
          focusRing.style.display = "";
          focusRing.setAttribute("cx", best.cx.toFixed(1));
          focusRing.setAttribute("cy", best.cy.toFixed(1));
          focusRing.setAttribute("stroke", best.color);
        }
        const rows: TooltipData["rows"] = [
          { label: state.chart.result?.xLabel ?? "X", value: formatTooltipNumber(best.x) },
          { label: state.chart.result?.yLabel ?? "Y", value: formatTooltipNumber(best.y) },
        ];
        showTooltip(
          tooltipEl,
          {
            title:
              state.chart.result?.payload.kind === "scatter" &&
              state.chart.result.payload.series.length > 1
                ? best.seriesName
                : "Point",
            rows,
          },
          e.clientX,
          e.clientY
        );
      });

      svgEl.addEventListener("pointerleave", () => {
        if (focusRing) focusRing.style.display = "none";
        hideTooltip(tooltipEl);
      });
      return;
    }

    svgEl.addEventListener("pointermove", (e) => {
      const target = e.target as Element | null;
      const hitEl = target?.closest("[data-chart-hit]") ?? null;
      if (!hitEl) {
        clearActiveMark();
        hideTooltip(tooltipEl);
        return;
      }
      if (hitEl !== activeMark) {
        clearActiveMark();
        activeMark = hitEl;
        hitEl.classList.add("is-active");
      }
      const key = hitEl.getAttribute("data-chart-hit") ?? "";
      const data = ctx.hits.get(key);
      if (data) {
        showTooltip(tooltipEl, data, e.clientX, e.clientY);
      }
    });

    svgEl.addEventListener("pointerleave", () => {
      clearActiveMark();
      hideTooltip(tooltipEl);
    });
  }

  function pickSuggestedColumn(
    predicate: (col: { name: string; type: string }) => boolean,
    excludeName?: string | null
  ): { name: string; type: string } | undefined {
    const matches = state.columns.filter(predicate);
    const nonExcluded = excludeName
      ? matches.filter((c) => c.name !== excludeName)
      : matches;
    const pool = nonExcluded.length > 0 ? nonExcluded : matches;
    return pool.find((c) => !ID_LIKE_COL_RE.test(c.name)) ?? pool[0];
  }

  function renderEmptyWithActions(
    message: string,
    actions: { label: string; onClick: () => void }[]
  ): void {
    const wrap = document.createElement("div");
    wrap.className = "chart-empty";
    const text = document.createElement("div");
    text.textContent = message;
    wrap.appendChild(text);
    if (actions.length > 0) {
      const btnRow = document.createElement("div");
      btnRow.className = "chart-empty-actions";
      for (const action of actions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-secondary btn-sm";
        btn.textContent = action.label;
        btn.addEventListener("click", action.onClick);
        btnRow.appendChild(btn);
      }
      wrap.appendChild(btnRow);
    }
    els.chartCanvas.innerHTML = "";
    els.chartCanvas.appendChild(wrap);
    syncActionButtons();
  }

  function renderChart(): void {
    syncControlVisibility();
    lastRenderedLegend = [];

    if (!state.columns.length) {
      els.chartCanvas.innerHTML =
        '<div class="chart-empty">No data to visualize</div>';
      syncActionButtons();
      return;
    }

    if (state.chart.type === "histogram") {
      const xInfo = state.columns.find((c) => c.name === state.chart.xColName);
      const validHist =
        xInfo &&
        (isChartNumericColumn(xInfo) ||
          isBucketableDateColumnType(xInfo.type));
      if (xInfo && !validHist) {
        const candidate = pickSuggestedColumn(
          (c) =>
            isChartNumericColumn(c) || isBucketableDateColumnType(c.type)
        );
        const actions: { label: string; onClick: () => void }[] = [];
        if (candidate) {
          actions.push({
            label: `Use ${candidate.name}`,
            onClick: () => {
              state.chart.xColName = candidate.name;
              els.chartXColSelect.value = candidate.name;
              syncControlVisibility();
              ensureChartData();
            },
          });
        }
        actions.push({
          label: "Bar (Count)",
          onClick: () => {
            state.chart.type = "bar";
            state.chart.agg = "count";
            els.chartTypeSelect.value = "bar";
            els.chartAggSelect.value = "count";
            syncControlVisibility();
            ensureChartData();
          },
        });
        renderEmptyWithActions(
          `Histogram requires a numeric or date column ("${xInfo.name}" is ${xInfo.type}).`,
          actions
        );
        return;
      }
    }

    if (state.chart.loading) {
      els.chartCanvas.innerHTML =
        '<div class="chart-empty">Running DuckDB chart query…</div>';
      syncActionButtons();
      return;
    }
    if (state.chart.error) {
      els.chartCanvas.innerHTML = `<div class="chart-empty">${esc(state.chart.error)}</div>`;
      syncActionButtons();
      return;
    }
    const result = state.chart.result;
    if (!result) {
      els.chartCanvas.innerHTML =
        '<div class="chart-empty">Select axes to plot a chart</div>';
      syncActionButtons();
      return;
    }

    const payload = result.payload;
    const isEmptyPayload =
      (payload.kind === "category" && payload.categories.length === 0) ||
      (payload.kind === "line" && payload.series.every((s) => s.points.length === 0)) ||
      (payload.kind === "scatter" && payload.totalPairs === 0) ||
      (payload.kind === "histogram" && payload.bins.length === 0);

    if (isEmptyPayload) {
      if (payload.kind === "scatter" && payload.totalPairs === 0) {
        const xInfo = state.columns.find((c) => c.name === state.chart.xColName);
        const yInfo = state.columns.find((c) => c.name === state.chart.yColName);
        const actions: { label: string; onClick: () => void }[] = [];
        if (xInfo && !isChartNumericColumn(xInfo)) {
          const xCand = pickSuggestedColumn(
            (c) => isChartNumericColumn(c),
            state.chart.yColName
          );
          if (xCand) {
            actions.push({
              label: `Use ${xCand.name} for X`,
              onClick: () => {
                state.chart.xColName = xCand.name;
                els.chartXColSelect.value = xCand.name;
                syncControlVisibility();
                ensureChartData();
              },
            });
          }
        }
        if (yInfo && !isChartNumericColumn(yInfo)) {
          const yCand = pickSuggestedColumn(
            (c) => isChartNumericColumn(c),
            state.chart.xColName
          );
          if (yCand) {
            actions.push({
              label: `Use ${yCand.name} for Y`,
              onClick: () => {
                state.chart.yColName = yCand.name;
                els.chartYColSelect.value = yCand.name;
                syncControlVisibility();
                ensureChartData();
              },
            });
          }
        }
        actions.push({
          label: "Switch to Bar",
          onClick: () => {
            state.chart.type = "bar";
            els.chartTypeSelect.value = "bar";
            syncControlVisibility();
            ensureChartData();
          },
        });
        renderEmptyWithActions(
          result.note ?? "No numeric (X, Y) pairs to plot.",
          actions
        );
        return;
      }
      if (
        (payload.kind === "category" || payload.kind === "line") &&
        state.chart.agg !== "count"
      ) {
        renderEmptyWithActions(result.note ?? "No data to visualize", [
          {
            label: "Count rows",
            onClick: () => {
              state.chart.agg = "count";
              els.chartAggSelect.value = "count";
              syncControlVisibility();
              ensureChartData();
            },
          },
        ]);
        return;
      }
      els.chartCanvas.innerHTML = `<div class="chart-empty">${esc(result.note ?? "No data to visualize")}</div>`;
      syncActionButtons();
      return;
    }

    const hostW = els.chartCanvas.clientWidth || 640;
    const hostH = els.chartCanvas.clientHeight || 360;
    lastWidth = Math.round(hostW);
    lastHeight = Math.round(hostH);

    const hasLegend =
      (payload.kind === "category" ||
        payload.kind === "line" ||
        payload.kind === "scatter") &&
      payload.series.length > 1;
    const legendReserve = hasLegend ? 28 : 0;
    const footerReserve = result.note ? 26 : 0;
    const width = Math.max(320, Math.round(hostW - 24));
    const height = Math.max(
      220,
      Math.round(hostH - 20 - legendReserve - footerReserve)
    );

    let ctx: RenderContext;
    if (payload.kind === "category") {
      ctx = payload.horizontal
        ? renderCategoryHorizontal(result, payload, width, height)
        : renderCategoryVertical(result, payload, width, height);
    } else if (payload.kind === "line") {
      ctx = renderLineChart(result, payload, width, height);
    } else if (payload.kind === "scatter") {
      ctx = renderScatterChart(result, payload, width, height);
    } else {
      ctx = renderHistogram(result, payload, width, height);
    }

    lastRenderedLegend = ctx.legend;
    const legendHtml =
      ctx.legend.length > 0
        ? `<div class="chart-legend">${ctx.legend
            .map(
              (item) =>
                `<span class="chart-legend-item"><span class="chart-legend-swatch" style="background:${item.color}"></span><span>${esc(truncateLabel(item.name, 26))}</span></span>`
            )
            .join("")}</div>`
        : "";
    const footerHtml = ctx.note
      ? `<div class="chart-footer">${esc(ctx.note)}</div>`
      : "";
    const scrollCls =
      payload.kind === "category" && payload.horizontal && ctx.svgHeight > height
        ? " chart-svg-wrap-scroll"
        : "";

    els.chartCanvas.innerHTML =
      `${legendHtml}` +
      `<div class="chart-svg-wrap${scrollCls}">${ctx.svgHtml}</div>` +
      `${footerHtml}` +
      `<div class="chart-tooltip" style="display:none"></div>`;

    const svgEl = els.chartCanvas.querySelector<SVGSVGElement>("svg");
    const tooltipEl = els.chartCanvas.querySelector<HTMLElement>(".chart-tooltip");
    if (svgEl && tooltipEl) {
      bindSvgInteractions(svgEl, tooltipEl, ctx);
    }
    syncActionButtons();
  }

  function exportChartSvg(): void {
    const svgEl = els.chartCanvas.querySelector<SVGSVGElement>("svg");
    const result = state.chart.result;
    if (!svgEl || !result) return;
    const { fileName, dataUrl } = serializeExportChartSvg({
      svgEl,
      result,
      legend: lastRenderedLegend,
    });
    bridge.postMessage({ type: "saveImage", fileName, dataUrl });
  }

  function fillSelect(
    select: HTMLSelectElement,
    value: string,
    includeEmpty?: string
  ): void {
    select.innerHTML = "";
    if (includeEmpty !== undefined) {
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = includeEmpty;
      select.appendChild(noneOpt);
    }
    for (const col of state.columns) {
      const opt = document.createElement("option");
      opt.value = col.name;
      opt.textContent = col.name;
      select.appendChild(opt);
    }
    select.value = value;
  }

  function populateChartControls(): void {
    els.chartTypeSelect.value = state.chart.type;
    els.chartSortSelect.value = state.chart.sort;
    els.chartBinsSelect.value = String(state.chart.bins);
    els.chartDateGranSelect.value = state.chart.dateGranularity;

    const colNames = new Set(state.columns.map((c) => c.name));
    const hasNumCol = state.columns.some((c) => isChartNumericColumn(c));
    const firstNonNum =
      state.columns.find(
        (c) => !isChartNumericColumn(c) && !ID_LIKE_COL_RE.test(c.name)
      ) ?? state.columns.find((c) => !isChartNumericColumn(c));
    const firstNum =
      state.columns.find(
        (c) => isChartNumericColumn(c) && !ID_LIKE_COL_RE.test(c.name)
      ) ?? state.columns.find((c) => isChartNumericColumn(c));

    if (!state.chart.xColName || !colNames.has(state.chart.xColName)) {
      state.chart.xColName =
        firstNonNum?.name ?? state.columns[0]?.name ?? null;
    }
    if (!state.chart.yColName || !colNames.has(state.chart.yColName)) {
      state.chart.yColName =
        firstNum?.name ?? state.columns[1]?.name ?? state.columns[0]?.name ?? null;
    }
    if (state.chart.groupColName && !colNames.has(state.chart.groupColName)) {
      state.chart.groupColName = null;
    }

    const selectedYCol = state.columns.find(
      (c) => c.name === state.chart.yColName
    );
    if (!hasNumCol && state.chart.agg !== "count" && state.chart.agg !== "none") {
      state.chart.agg = "count";
    } else if (
      hasNumCol &&
      selectedYCol &&
      !isChartNumericColumn(selectedYCol) &&
      state.chart.agg !== "count"
    ) {
      state.chart.agg = "count";
    }

    els.chartAggSelect.value = state.chart.agg;
    fillSelect(els.chartXColSelect, state.chart.xColName ?? "");
    fillSelect(els.chartYColSelect, state.chart.yColName ?? "");
    fillSelect(els.chartGroupColSelect, state.chart.groupColName ?? "", "None");
    syncControlVisibility();
    syncActionButtons();
  }

  function ensureChartData(): void {
    if (state.engineState.engineKind === "native") return;
    if (!state.columns.length) {
      state.chart.result = null;
      state.chart.error = null;
      state.chart.loading = false;
      state.chart.pendingRequestKey = null;
      renderChart();
      return;
    }
    if (state.chart.type === "histogram") {
      const xInfo = state.columns.find((c) => c.name === state.chart.xColName);
      const validHist =
        xInfo &&
        (isChartNumericColumn(xInfo) ||
          isBucketableDateColumnType(xInfo.type));
      if (xInfo && !validHist) {
        state.chart.loading = false;
        state.chart.result = null;
        state.chart.error = null;
        state.chart.requestKey = null;
        state.chart.pendingRequestKey = null;
        renderChart();
        return;
      }
    }
    const req = buildCurrentRequest();
    if (!req) {
      state.chart.pendingRequestKey = null;
      renderChart();
      return;
    }
    const sourceKey = getChartDataKey(state.source);
    const requestKey = serializeChartRequestKey(sourceKey, req);
    if (
      state.chart.requestKey === requestKey &&
      (state.chart.result !== null || state.chart.error !== null)
    ) {
      state.chart.loading = false;
      state.chart.pendingRequestKey = null;
      renderChart();
      return;
    }
    const resultId = getResultId(state.source);
    if (resultId === null) {
      state.chart.pendingRequestKey = null;
      renderChart();
      return;
    }
    state.chart.loading = true;
    state.chart.error = null;
    state.chart.pendingRequestKey = requestKey;
    renderChart();
    bridge.postMessage({
      type: "getChartQuery",
      resultId,
      requestKey,
      request: req,
    });
  }

  function handleChartResult(msg: ChartResultMsg): void {
    if (msg.resultId !== getResultId(state.source)) return;
    if (
      state.chart.pendingRequestKey === null ||
      msg.requestKey !== state.chart.pendingRequestKey
    ) {
      return;
    }
    state.chart.loading = false;
    state.chart.requestKey = msg.requestKey;
    state.chart.pendingRequestKey = null;
    if (msg.error) {
      state.chart.result = null;
      state.chart.error = msg.error;
    } else {
      state.chart.result = msg.result ?? null;
      state.chart.error = null;
    }
    if (state.activeView === "chart") {
      renderChart();
    } else {
      syncActionButtons();
    }
  }

  els.chartTypeSelect.addEventListener("change", () => {
    state.chart.type = els.chartTypeSelect.value as ChartType;
    syncControlVisibility();
    ensureChartData();
  });

  els.chartXColSelect.addEventListener("change", () => {
    state.chart.xColName = els.chartXColSelect.value || null;
    syncControlVisibility();
    ensureChartData();
  });

  els.chartSwapBtn.addEventListener("click", () => {
    if (!state.chart.xColName || !state.chart.yColName) return;
    const prevX = state.chart.xColName;
    state.chart.xColName = state.chart.yColName;
    state.chart.yColName = prevX;
    els.chartXColSelect.value = state.chart.xColName;
    els.chartYColSelect.value = state.chart.yColName;
    syncControlVisibility();
    ensureChartData();
  });

  els.chartYColSelect.addEventListener("change", () => {
    state.chart.yColName = els.chartYColSelect.value || null;
    ensureChartData();
  });

  els.chartAggSelect.addEventListener("change", () => {
    state.chart.agg = els.chartAggSelect.value as ChartAgg;
    syncControlVisibility();
    ensureChartData();
  });

  els.chartGroupColSelect.addEventListener("change", () => {
    state.chart.groupColName = els.chartGroupColSelect.value || null;
    ensureChartData();
  });

  els.chartSortSelect.addEventListener("change", () => {
    state.chart.sort = els.chartSortSelect.value as ChartSort;
    ensureChartData();
  });

  els.chartBinsSelect.addEventListener("change", () => {
    const parsed = parseInt(els.chartBinsSelect.value, 10);
    state.chart.bins = Number.isFinite(parsed) ? parsed : 20;
    ensureChartData();
  });

  els.chartDateGranSelect.addEventListener("change", () => {
    state.chart.dateGranularity = els.chartDateGranSelect
      .value as ChartDateGranularity;
    ensureChartData();
  });

  els.chartEditSqlBtn.addEventListener("click", () => {
    const sql = state.chart.result?.sql;
    if (sql && onOpenChartSql) {
      onOpenChartSql(sql);
    }
  });

  els.chartExportSvgBtn.addEventListener("click", () => {
    exportChartSvg();
  });

  if (typeof ResizeObserver !== "undefined") {
    const chartResizeObserver = new ResizeObserver((entries) => {
      if (state.activeView !== "chart") return;
      const rect = entries[0]?.contentRect;
      const width = Math.round(rect?.width ?? els.chartCanvas.clientWidth);
      const height = Math.round(rect?.height ?? els.chartCanvas.clientHeight);
      if (
        Math.abs(width - lastWidth) < 4 &&
        Math.abs(height - lastHeight) < 4
      ) {
        return;
      }
      lastWidth = width;
      lastHeight = height;
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        if (state.activeView === "chart" && !state.chart.loading) {
          renderChart();
        }
      });
    });
    chartResizeObserver.observe(els.chartCanvas);
  }

  return {
    populateChartControls,
    ensureChartData,
    handleChartResult,
    renderChart,
  };
}
