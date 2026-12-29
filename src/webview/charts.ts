import {
  computeNiceScale,
  estimateTextWidth,
  formatAxisNumber,
  formatDateTick,
  formatTooltipNumber,
  isBucketableDateColumnType,
  isNumericColumnType,
  serializeChartRequestKey,
  type ChartAgg,
  type ChartDateGranularity,
  type ChartPayload,
  type ChartQueryRequest,
  type ChartQueryResult,
  type ChartResultMsg,
  type ChartSort,
  type ChartType,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, type WebviewElements } from "./dom";
import { getChartDataKey, getResultId, type ViewerState } from "./state";

const CHART_PALETTE = [
  "var(--vscode-charts-blue, #3794ff)",
  "var(--vscode-charts-orange, #e8ab53)",
  "var(--vscode-charts-green, #89d185)",
  "var(--vscode-charts-purple, #b180d7)",
  "var(--vscode-charts-red, #f14c4c)",
  "var(--vscode-charts-yellow, #cca700)",
];
const OTHER_SERIES_COLOR = "var(--vscode-descriptionForeground, #888888)";

const AXIS_TEXT_COLOR = "var(--vscode-descriptionForeground, #888888)";
const GRID_LINE_COLOR =
  "var(--vscode-editorWidget-border, rgba(128,128,128,0.22))";
const AXIS_LINE_COLOR = "var(--vscode-editor-foreground, #cccccc)";
const FONT_FAMILY = "var(--vscode-font-family, sans-serif)";
const ID_LIKE_COL_RE = /^(?:id|.*_id|uuid|guid)$/i;

function seriesColor(name: string, index: number): string {
  if (name === "Other") return OTHER_SERIES_COLOR;
  return CHART_PALETTE[index % CHART_PALETTE.length];
}

function truncateLabel(label: string, maxChars: number): string {
  if (label.length <= maxChars) return label;
  return label.slice(0, Math.max(1, maxChars - 1)) + "…";
}

function sanitizeFileSegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function resolveCssVarExpr(
  expr: string,
  styles: CSSStyleDeclaration
): string {
  let out = expr;
  let guard = 0;
  while (out.includes("var(") && guard++ < 8) {
    const start = out.indexOf("var(");
    let depth = 0;
    let end = -1;
    for (let i = start + 4; i < out.length; i++) {
      if (out[i] === "(") depth++;
      else if (out[i] === ")") {
        if (depth === 0) {
          end = i;
          break;
        }
        depth--;
      }
    }
    if (end < 0) break;
    const inner = out.slice(start + 4, end);
    const commaIdx = inner.indexOf(",");
    const varName = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim();
    const fallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : "";
    const resolved = styles.getPropertyValue(varName).trim();
    const replacement = resolved || fallback || "currentColor";
    out = out.slice(0, start) + replacement + out.slice(end + 1);
  }
  return out;
}

interface TooltipData {
  title: string;
  rows: { color?: string; label: string; value: string }[];
}

interface LineHoverContext {
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  cw: number;
  ch: number;
  xToPx: (x: number) => number;
  yToPx: (y: number) => number;
  xValues: { x: number; label: string }[];
  series: {
    name: string;
    color: string;
    byX: Map<number, number>;
  }[];
}

interface ScatterHoverPoint {
  cx: number;
  cy: number;
  x: number;
  y: number;
  seriesName: string;
  color: string;
}

interface RenderContext {
  svgHtml: string;
  legend: { name: string; color: string }[];
  note?: string;
  hits: Map<string, TooltipData>;
  lineHover?: LineHoverContext;
  scatterPoints?: ScatterHoverPoint[];
  svgWidth: number;
  svgHeight: number;
}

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
    els.chartEditSqlBtn.disabled = !hasResult || !onOpenChartSql;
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

  function renderFrameAxisTitles(
    width: number,
    height: number,
    pad: { top: number; right: number; bottom: number; left: number },
    xLabel: string,
    yLabel: string
  ): string {
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;
    const xTitle = truncateLabel(xLabel, 48);
    const yTitle = truncateLabel(yLabel, 40);
    return (
      `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="${AXIS_LINE_COLOR}" opacity="0.3"/>` +
      `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="${AXIS_LINE_COLOR}" opacity="0.3"/>` +
      `<text x="${pad.left + cw / 2}" y="${height - 8}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="11" font-weight="500" font-family="${FONT_FAMILY}">${esc(xTitle)}</text>` +
      `<text x="15" y="${pad.top + ch / 2}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="11" font-weight="500" font-family="${FONT_FAMILY}" transform="rotate(-90,15,${pad.top + ch / 2})">${esc(yTitle)}</text>`
    );
  }

  function renderCategoryVertical(
    result: ChartQueryResult,
    payload: Extract<ChartPayload, { kind: "category" }>,
    width: number,
    height: number
  ): RenderContext {
    const hits = new Map<string, TooltipData>();
    const legend =
      payload.series.length > 1
        ? payload.series.map((s, i) => ({
            name: s.name,
            color: seriesColor(s.name, i),
          }))
        : [];

    const allVals: number[] = [];
    for (const s of payload.series) {
      for (const v of s.values) {
        if (v !== null && Number.isFinite(v)) allVals.push(v);
      }
    }
    const rawMin = allVals.length ? Math.min(...allVals) : 0;
    const rawMax = allVals.length ? Math.max(...allVals) : 1;
    const yScale = computeNiceScale(rawMin, rawMax, 5, true);
    const yTickLabels = yScale.ticks.map((t) => formatAxisNumber(t, yScale.step));
    const maxYTickW = Math.max(
      24,
      ...yTickLabels.map((l) => estimateTextWidth(l, 10))
    );

    const catCount = payload.categories.length;
    const provisionalCw = Math.max(120, width - (maxYTickW + 46) - 20);
    const slotW = provisionalCw / Math.max(1, catCount);
    const maxLabelLen = Math.max(
      ...payload.categories.map((c) => c.length),
      1
    );
    const maxRawW = Math.max(
      ...payload.categories.map((c) => estimateTextWidth(truncateLabel(c, 18), 10)),
      20
    );
    const rotate = slotW < maxRawW + 8 && catCount > 1;
    const bottomMargin = rotate
      ? Math.min(130, Math.max(58, Math.round(maxRawW * 0.68 + 34)))
      : 48;
    const pad = {
      top: 18,
      right: 20,
      bottom: bottomMargin,
      left: Math.min(110, Math.ceil(maxYTickW + 38)),
    };
    const cw = Math.max(80, width - pad.left - pad.right);
    const ch = Math.max(80, height - pad.top - pad.bottom);
    const range = yScale.max - yScale.min || 1;
    const yToPx = (v: number) => pad.top + ch - ((v - yScale.min) / range) * ch;
    const zeroY = yToPx(0);

    let svg = `<svg class="chart-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`;

    for (let i = 0; i < yScale.ticks.length; i++) {
      const val = yScale.ticks[i];
      const y = yToPx(val);
      const isZero = val === 0 && yScale.min < 0 && yScale.max > 0;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="${isZero ? AXIS_LINE_COLOR : GRID_LINE_COLOR}"${isZero ? ' opacity="0.45"' : ' stroke-dasharray="3,3"'}/>`;
      svg += `<text x="${pad.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(yTickLabels[i])}</text>`;
    }

    const actualSlotW = cw / Math.max(1, catCount);
    const innerPad = Math.min(8, actualSlotW * 0.16);
    const groupW = Math.max(2, actualSlotW - innerPad * 2);
    const seriesCount = Math.max(1, payload.series.length);
    const barGap = seriesCount > 1 ? 1.5 : 0;
    const barW = Math.max(
      1.5,
      (groupW - barGap * (seriesCount - 1)) / seriesCount
    );

    let hitId = 0;
    for (let ci = 0; ci < catCount; ci++) {
      const cat = payload.categories[ci];
      const slotX = pad.left + ci * actualSlotW + innerPad;
      for (let si = 0; si < payload.series.length; si++) {
        const s = payload.series[si];
        const v = s.values[ci];
        if (v === null || !Number.isFinite(v)) continue;
        const color = seriesColor(s.name, si);
        const yVal = yToPx(v);
        const yTop = Math.min(yVal, zeroY);
        const barH = Math.max(1, Math.abs(zeroY - yVal));
        const x = slotX + si * (barW + barGap);
        const id = String(hitId++);
        hits.set(id, {
          title: cat,
          rows: [
            {
              color,
              label: payload.series.length > 1 ? s.name : result.yLabel,
              value: formatTooltipNumber(v),
            },
          ],
        });
        svg += `<rect class="chart-mark" data-chart-hit="${id}" x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" fill="${color}" rx="1.5"/>`;
      }
    }

    const maxChars = rotate ? 18 : Math.max(6, Math.floor(actualSlotW / 6.2));
    const step = rotate
      ? Math.max(1, Math.ceil((catCount * 18) / cw))
      : Math.max(1, Math.ceil((catCount * Math.min(maxLabelLen, maxChars) * 6.5) / cw));
    for (let ci = 0; ci < catCount; ci++) {
      if (ci % step !== 0) continue;
      const cx = pad.left + (ci + 0.5) * actualSlotW;
      const lbl = truncateLabel(payload.categories[ci], maxChars);
      if (rotate) {
        svg += `<text x="${cx.toFixed(1)}" y="${pad.top + ch + 11}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}" transform="rotate(-38,${cx.toFixed(1)},${pad.top + ch + 11})">${esc(lbl)}</text>`;
      } else {
        svg += `<text x="${cx.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(lbl)}</text>`;
      }
    }

    svg += renderFrameAxisTitles(width, height, pad, result.xLabel, result.yLabel);
    svg += `</svg>`;

    return {
      svgHtml: svg,
      legend,
      note: result.note,
      hits,
      svgWidth: width,
      svgHeight: height,
    };
  }

  function renderCategoryHorizontal(
    result: ChartQueryResult,
    payload: Extract<ChartPayload, { kind: "category" }>,
    width: number,
    height: number
  ): RenderContext {
    const hits = new Map<string, TooltipData>();
    const legend =
      payload.series.length > 1
        ? payload.series.map((s, i) => ({
            name: s.name,
            color: seriesColor(s.name, i),
          }))
        : [];

    const allVals: number[] = [];
    for (const s of payload.series) {
      for (const v of s.values) {
        if (v !== null && Number.isFinite(v)) allVals.push(v);
      }
    }
    const rawMin = allVals.length ? Math.min(...allVals) : 0;
    const rawMax = allVals.length ? Math.max(...allVals) : 1;
    const xScale = computeNiceScale(rawMin, rawMax, 5, true);

    const maxCatW = Math.max(
      36,
      ...payload.categories.map((c) =>
        estimateTextWidth(truncateLabel(c, 22), 10)
      )
    );
    const pad = {
      top: 16,
      right: 24,
      bottom: 44,
      left: Math.min(180, Math.ceil(maxCatW + 18)),
    };
    const catCount = payload.categories.length;
    const minRowH = Math.max(18, payload.series.length * 8 + 6);
    const effHeight = Math.max(height, pad.top + pad.bottom + catCount * minRowH);
    const cw = Math.max(100, width - pad.left - pad.right);
    const ch = Math.max(80, effHeight - pad.top - pad.bottom);
    const range = xScale.max - xScale.min || 1;
    const xToPx = (v: number) => pad.left + ((v - xScale.min) / range) * cw;
    const zeroX = xToPx(0);

    let svg = `<svg class="chart-svg" width="${width}" height="${effHeight}" viewBox="0 0 ${width} ${effHeight}" xmlns="http://www.w3.org/2000/svg">`;

    for (const val of xScale.ticks) {
      const x = xToPx(val);
      const isZero = val === 0 && xScale.min < 0 && xScale.max > 0;
      svg += `<line x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${pad.top + ch}" stroke="${isZero ? AXIS_LINE_COLOR : GRID_LINE_COLOR}"${isZero ? ' opacity="0.45"' : ' stroke-dasharray="3,3"'}/>`;
      svg += `<text x="${x.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(formatAxisNumber(val, xScale.step))}</text>`;
    }

    const actualSlotH = ch / Math.max(1, catCount);
    const innerPad = Math.min(5, actualSlotH * 0.16);
    const groupH = Math.max(2, actualSlotH - innerPad * 2);
    const seriesCount = Math.max(1, payload.series.length);
    const barGap = seriesCount > 1 ? 1.5 : 0;
    const barH = Math.max(
      1.5,
      (groupH - barGap * (seriesCount - 1)) / seriesCount
    );

    let hitId = 0;
    for (let ci = 0; ci < catCount; ci++) {
      const cat = payload.categories[ci];
      const slotY = pad.top + ci * actualSlotH + innerPad;
      for (let si = 0; si < payload.series.length; si++) {
        const s = payload.series[si];
        const v = s.values[ci];
        if (v === null || !Number.isFinite(v)) continue;
        const color = seriesColor(s.name, si);
        const xVal = xToPx(v);
        const xLeft = Math.min(xVal, zeroX);
        const barW = Math.max(1, Math.abs(xVal - zeroX));
        const y = slotY + si * (barH + barGap);
        const id = String(hitId++);
        hits.set(id, {
          title: cat,
          rows: [
            {
              color,
              label: payload.series.length > 1 ? s.name : result.yLabel,
              value: formatTooltipNumber(v),
            },
          ],
        });
        svg += `<rect class="chart-mark" data-chart-hit="${id}" x="${xLeft.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" fill="${color}" rx="1.5"/>`;
      }

      const cy = pad.top + (ci + 0.5) * actualSlotH + 3.5;
      svg += `<text x="${pad.left - 8}" y="${cy.toFixed(1)}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(truncateLabel(cat, 22))}</text>`;
    }

    svg += renderFrameAxisTitles(width, effHeight, pad, result.yLabel, result.xLabel);
    svg += `</svg>`;

    return {
      svgHtml: svg,
      legend,
      note: result.note,
      hits,
      svgWidth: width,
      svgHeight: effHeight,
    };
  }

  function renderLineChart(
    result: ChartQueryResult,
    payload: Extract<ChartPayload, { kind: "line" }>,
    width: number,
    height: number
  ): RenderContext {
    const hits = new Map<string, TooltipData>();
    const legend =
      payload.series.length > 1
        ? payload.series.map((s, i) => ({
            name: s.name,
            color: seriesColor(s.name, i),
          }))
        : [];

    const xValuesMap = new Map<number, string>();
    const allY: number[] = [];
    let totalPoints = 0;
    for (const s of payload.series) {
      for (const p of s.points) {
        allY.push(p.y);
        totalPoints++;
        if (!xValuesMap.has(p.x)) {
          xValuesMap.set(p.x, p.xLabel);
        }
      }
    }
    const xValues = [...xValuesMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([x, label]) => ({ x, label }));
    const xMin = xValues[0]?.x ?? 0;
    const xMax = xValues[xValues.length - 1]?.x ?? 1;
    const xSpan = xMax - xMin || 1;
    const rawYMin = allY.length ? Math.min(...allY) : 0;
    const rawYMax = allY.length ? Math.max(...allY) : 1;
    const yScale = computeNiceScale(rawYMin, rawYMax, 5, false);

    const yTickLabels = yScale.ticks.map((t) => formatAxisNumber(t, yScale.step));
    const maxYTickW = Math.max(
      24,
      ...yTickLabels.map((l) => estimateTextWidth(l, 10))
    );
    const pad = {
      top: 18,
      right: 22,
      bottom: payload.xScale === "category" ? 64 : 48,
      left: Math.min(110, Math.ceil(maxYTickW + 38)),
    };
    const cw = Math.max(80, width - pad.left - pad.right);
    const ch = Math.max(80, height - pad.top - pad.bottom);
    const yRange = yScale.max - yScale.min || 1;
    const xToPx = (x: number) =>
      xValues.length <= 1
        ? pad.left + cw / 2
        : pad.left + ((x - xMin) / xSpan) * cw;
    const yToPx = (y: number) => pad.top + ch - ((y - yScale.min) / yRange) * ch;

    let svg = `<svg class="chart-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`;

    for (let i = 0; i < yScale.ticks.length; i++) {
      const val = yScale.ticks[i];
      const y = yToPx(val);
      const isZero = val === 0 && yScale.min < 0 && yScale.max > 0;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="${isZero ? AXIS_LINE_COLOR : GRID_LINE_COLOR}"${isZero ? ' opacity="0.45"' : ' stroke-dasharray="3,3"'}/>`;
      svg += `<text x="${pad.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(yTickLabels[i])}</text>`;
    }

    if (payload.xScale === "numeric") {
      const xScale = computeNiceScale(xMin, xMax, Math.min(8, Math.max(3, Math.floor(cw / 90))), false);
      for (const tx of xScale.ticks) {
        if (tx < xMin - xSpan * 0.001 || tx > xMax + xSpan * 0.001) continue;
        const px = xToPx(tx);
        svg += `<text x="${px.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(formatAxisNumber(tx, xScale.step))}</text>`;
      }
    } else if (payload.xScale === "date") {
      const maxTicks = Math.max(2, Math.min(8, Math.floor(cw / 96)));
      const step = Math.max(1, Math.ceil(xValues.length / maxTicks));
      for (let i = 0; i < xValues.length; i += step) {
        const xv = xValues[i];
        const px = xToPx(xv.x);
        const lbl = formatDateTick(xv.x, xSpan, payload.dateGranularity);
        svg += `<text x="${px.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(lbl)}</text>`;
      }
    } else {
      const maxTicks = Math.max(2, Math.min(14, Math.floor(cw / 70)));
      const step = Math.max(1, Math.ceil(xValues.length / maxTicks));
      const rotate = xValues.length > 6;
      for (let i = 0; i < xValues.length; i += step) {
        const xv = xValues[i];
        const px = xToPx(xv.x);
        const lbl = truncateLabel(xv.label, 14);
        if (rotate) {
          svg += `<text x="${px.toFixed(1)}" y="${pad.top + ch + 11}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}" transform="rotate(-35,${px.toFixed(1)},${pad.top + ch + 11})">${esc(lbl)}</text>`;
        } else {
          svg += `<text x="${px.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(lbl)}</text>`;
        }
      }
    }

    const drawDots = totalPoints <= 60;
    const bottomY = pad.top + ch;
    const hoverSeries: LineHoverContext["series"] = [];

    for (let si = 0; si < payload.series.length; si++) {
      const s = payload.series[si];
      const color = seriesColor(s.name, si);
      const pts = [...s.points].sort((a, b) => a.x - b.x);
      const byX = new Map<number, number>();
      for (const p of pts) byX.set(p.x, p.y);
      hoverSeries.push({ name: s.name, color, byX });

      if (pts.length >= 2) {
        const coords = pts
          .map((p) => `${xToPx(p.x).toFixed(1)},${yToPx(p.y).toFixed(1)}`)
          .join(" ");
        if (payload.series.length === 1) {
          const areaBaseY =
            yScale.min <= 0 && yScale.max >= 0 ? yToPx(0) : bottomY;
          svg += `<polygon points="${coords} ${xToPx(pts[pts.length - 1].x).toFixed(1)},${areaBaseY.toFixed(1)} ${xToPx(pts[0].x).toFixed(1)},${areaBaseY.toFixed(1)}" fill="${color}" opacity="0.1"/>`;
        }
        svg += `<polyline points="${coords}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
      }
      if (drawDots || pts.length === 1) {
        for (const p of pts) {
          svg += `<circle cx="${xToPx(p.x).toFixed(1)}" cy="${yToPx(p.y).toFixed(1)}" r="3" fill="${color}"/>`;
        }
      }
    }

    svg += renderFrameAxisTitles(width, height, pad, result.xLabel, result.yLabel);

    // Crosshair overlay (moved dynamically on pointermove without re-rendering SVG)
    svg += `<g class="chart-crosshair" style="display:none;pointer-events:none">`;
    svg += `<line class="chart-crosshair-line" x1="0" y1="${pad.top}" x2="0" y2="${bottomY}" stroke="${AXIS_LINE_COLOR}" stroke-width="1" stroke-dasharray="3,3" opacity="0.5"/>`;
    for (let si = 0; si < hoverSeries.length; si++) {
      svg += `<circle class="chart-crosshair-dot" data-series-idx="${si}" cx="0" cy="0" r="4.5" fill="${hoverSeries[si].color}" stroke="var(--vscode-editor-background, #1e1e1e)" stroke-width="1.5" style="display:none"/>`;
    }
    svg += `</g>`;
    svg += `</svg>`;

    return {
      svgHtml: svg,
      legend,
      note: result.note,
      hits,
      lineHover: {
        padLeft: pad.left,
        padRight: pad.right,
        padTop: pad.top,
        padBottom: pad.bottom,
        cw,
        ch,
        xToPx,
        yToPx,
        xValues,
        series: hoverSeries,
      },
      svgWidth: width,
      svgHeight: height,
    };
  }

  function renderScatterChart(
    result: ChartQueryResult,
    payload: Extract<ChartPayload, { kind: "scatter" }>,
    width: number,
    height: number
  ): RenderContext {
    const hits = new Map<string, TooltipData>();
    const legend =
      payload.series.length > 1
        ? payload.series.map((s, i) => ({
            name: s.name,
            color: seriesColor(s.name, i),
          }))
        : [];

    const allX: number[] = [];
    const allY: number[] = [];
    for (const s of payload.series) {
      for (const p of s.points) {
        allX.push(p.x);
        allY.push(p.y);
      }
    }
    const xScale = computeNiceScale(
      Math.min(...allX),
      Math.max(...allX),
      Math.min(7, Math.max(4, Math.floor(width / 100))),
      false
    );
    const yScale = computeNiceScale(
      Math.min(...allY),
      Math.max(...allY),
      5,
      false
    );
    const yTickLabels = yScale.ticks.map((t) => formatAxisNumber(t, yScale.step));
    const maxYTickW = Math.max(
      24,
      ...yTickLabels.map((l) => estimateTextWidth(l, 10))
    );
    const pad = {
      top: 18,
      right: 22,
      bottom: 48,
      left: Math.min(110, Math.ceil(maxYTickW + 38)),
    };
    const cw = Math.max(80, width - pad.left - pad.right);
    const ch = Math.max(80, height - pad.top - pad.bottom);
    const xRange = xScale.max - xScale.min || 1;
    const yRange = yScale.max - yScale.min || 1;
    const xToPx = (x: number) => pad.left + ((x - xScale.min) / xRange) * cw;
    const yToPx = (y: number) => pad.top + ch - ((y - yScale.min) / yRange) * ch;

    let svg = `<svg class="chart-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`;

    for (let i = 0; i < yScale.ticks.length; i++) {
      const y = yToPx(yScale.ticks[i]);
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="${GRID_LINE_COLOR}" stroke-dasharray="3,3"/>`;
      svg += `<text x="${pad.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(yTickLabels[i])}</text>`;
    }
    for (const tx of xScale.ticks) {
      const x = xToPx(tx);
      svg += `<line x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${pad.top + ch}" stroke="${GRID_LINE_COLOR}" stroke-dasharray="3,3" opacity="0.45"/>`;
      svg += `<text x="${x.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(formatAxisNumber(tx, xScale.step))}</text>`;
    }

    const totalPts = allX.length;
    const radius = totalPts > 800 ? 2.5 : totalPts > 250 ? 3.2 : 4;
    const opacity = totalPts > 800 ? 0.55 : totalPts > 250 ? 0.68 : 0.78;
    const scatterPoints: ScatterHoverPoint[] = [];

    for (let si = 0; si < payload.series.length; si++) {
      const s = payload.series[si];
      const color = seriesColor(s.name, si);
      for (const p of s.points) {
        const cx = xToPx(p.x);
        const cy = yToPx(p.y);
        scatterPoints.push({
          cx,
          cy,
          x: p.x,
          y: p.y,
          seriesName: s.name,
          color,
        });
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius}" fill="${color}" opacity="${opacity}"/>`;
      }
    }

    svg += renderFrameAxisTitles(width, height, pad, result.xLabel, result.yLabel);
    svg += `<circle class="chart-scatter-focus" cx="0" cy="0" r="${radius + 2.5}" fill="none" stroke="${AXIS_LINE_COLOR}" stroke-width="1.5" style="display:none;pointer-events:none"/>`;
    svg += `</svg>`;

    return {
      svgHtml: svg,
      legend,
      note: result.note,
      hits,
      scatterPoints,
      svgWidth: width,
      svgHeight: height,
    };
  }

  function renderHistogram(
    result: ChartQueryResult,
    payload: Extract<ChartPayload, { kind: "histogram" }>,
    width: number,
    height: number
  ): RenderContext {
    const hits = new Map<string, TooltipData>();
    const bins = payload.bins;
    const maxCount = Math.max(1, ...bins.map((b) => b.count));
    const yScale = computeNiceScale(0, maxCount, 5, true);
    const yTickLabels = yScale.ticks.map((t) => formatAxisNumber(t, yScale.step));
    const maxYTickW = Math.max(
      24,
      ...yTickLabels.map((l) => estimateTextWidth(l, 10))
    );
    const pad = {
      top: 18,
      right: 22,
      bottom: 48,
      left: Math.min(110, Math.ceil(maxYTickW + 38)),
    };
    const cw = Math.max(80, width - pad.left - pad.right);
    const ch = Math.max(80, height - pad.top - pad.bottom);
    const yRange = yScale.max - yScale.min || 1;
    const yToPx = (v: number) => pad.top + ch - ((v - yScale.min) / yRange) * ch;
    const color = CHART_PALETTE[0];

    let svg = `<svg class="chart-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`;

    for (let i = 0; i < yScale.ticks.length; i++) {
      const y = yToPx(yScale.ticks[i]);
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="${GRID_LINE_COLOR}" stroke-dasharray="3,3"/>`;
      svg += `<text x="${pad.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(yTickLabels[i])}</text>`;
    }

    const gap = bins.length > 35 ? 1 : 2;
    const barW = Math.max(1.5, (cw - gap * (bins.length - 1)) / bins.length);
    for (let i = 0; i < bins.length; i++) {
      const b = bins[i];
      const x = pad.left + i * (barW + gap);
      const y = b.count > 0 ? yToPx(b.count) : pad.top + ch;
      const barH = b.count > 0 ? Math.max(1.5, pad.top + ch - y) : 0;
      const closeBracket = i === bins.length - 1 ? "]" : ")";
      const share =
        payload.nonNullCount > 0
          ? `${((b.count / payload.nonNullCount) * 100).toFixed(1)}%`
          : "0%";
      const id = String(i);
      hits.set(id, {
        title:
          b.lowLabel === b.highLabel
            ? b.lowLabel
            : `[${b.lowLabel}, ${b.highLabel}${closeBracket}`,
        rows: [
          { color, label: "Count", value: b.count.toLocaleString() },
          { label: "Share", value: share },
        ],
      });
      if (barH > 0) {
        svg += `<rect class="chart-mark" data-chart-hit="${id}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" fill="${color}" rx="1.5"/>`;
      } else {
        svg += `<rect data-chart-hit="${id}" x="${x.toFixed(1)}" y="${pad.top}" width="${barW.toFixed(1)}" height="${ch}" fill="transparent"/>`;
      }
    }

    const maxLabels = Math.max(2, Math.min(8, Math.floor(cw / 80)));
    const labelStep = Math.max(1, Math.ceil(bins.length / maxLabels));
    for (let i = 0; i < bins.length; i += labelStep) {
      const x = pad.left + i * (barW + gap);
      svg += `<text x="${x.toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="middle" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(bins[i].lowLabel)}</text>`;
    }
    if (bins.length > 1) {
      svg += `<text x="${(pad.left + cw).toFixed(1)}" y="${pad.top + ch + 15}" text-anchor="end" fill="${AXIS_TEXT_COLOR}" font-size="10" font-family="${FONT_FAMILY}">${esc(bins[bins.length - 1].highLabel)}</text>`;
    }

    svg += renderFrameAxisTitles(width, height, pad, result.xLabel, "Count");
    svg += `</svg>`;

    return {
      svgHtml: svg,
      legend: [],
      note: result.note,
      hits,
      svgWidth: width,
      svgHeight: height,
    };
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
        (isNumericColumnType(xInfo.type) ||
          isBucketableDateColumnType(xInfo.type));
      if (xInfo && !validHist) {
        const candidate = pickSuggestedColumn(
          (c) =>
            isNumericColumnType(c.type) || isBucketableDateColumnType(c.type)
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
        if (xInfo && !isNumericColumnType(xInfo.type)) {
          const xCand = pickSuggestedColumn(
            (c) => isNumericColumnType(c.type),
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
        if (yInfo && !isNumericColumnType(yInfo.type)) {
          const yCand = pickSuggestedColumn(
            (c) => isNumericColumnType(c.type),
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

    const clone = svgEl.cloneNode(true) as SVGSVGElement;
    clone.querySelector(".chart-crosshair")?.remove();
    clone.querySelector(".chart-scatter-focus")?.remove();
    clone.querySelectorAll(".is-active").forEach((el) => {
      el.classList.remove("is-active");
    });

    const styles = getComputedStyle(document.documentElement);
    const bgColor =
      styles.getPropertyValue("--vscode-editor-background").trim() || "#1e1e1e";
    const resolvedFontFamily = resolveCssVarExpr(FONT_FAMILY, styles);
    const vb = clone.getAttribute("viewBox")?.split(/\s+/).map(Number) ?? [
      0,
      0,
      640,
      360,
    ];
    const vbX = Number.isFinite(vb[0]) ? vb[0] : 0;
    const vbY = Number.isFinite(vb[1]) ? vb[1] : 0;
    const vbW = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 640;
    const vbH = Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 360;

    const svgNs = "http://www.w3.org/2000/svg";
    let legendPad = 0;
    const legendRows: { name: string; color: string; x: number; w: number }[][] = [];
    if (lastRenderedLegend.length > 0) {
      const maxRowW = Math.max(120, vbW - 24);
      let currentRow: { name: string; color: string; x: number; w: number }[] = [];
      let cursorX = 0;
      for (const item of lastRenderedLegend) {
        const label = truncateLabel(item.name, 26);
        const itemW = Math.ceil(14 + estimateTextWidth(label, 10) + 14);
        if (currentRow.length > 0 && cursorX + itemW > maxRowW) {
          legendRows.push(currentRow);
          currentRow = [];
          cursorX = 0;
        }
        currentRow.push({ name: label, color: item.color, x: cursorX, w: itemW });
        cursorX += itemW;
      }
      if (currentRow.length > 0) legendRows.push(currentRow);
      legendPad = legendRows.length * 18 + 8;
    }

    if (legendPad > 0) {
      const contentGroup = document.createElementNS(svgNs, "g");
      contentGroup.setAttribute("transform", `translate(0, ${legendPad})`);
      while (clone.firstChild) {
        contentGroup.appendChild(clone.firstChild);
      }
      clone.appendChild(contentGroup);
      clone.setAttribute(
        "viewBox",
        `${vbX} ${vbY} ${vbW} ${vbH + legendPad}`
      );
      const rawHeight = Number(clone.getAttribute("height"));
      if (clone.hasAttribute("height") && Number.isFinite(rawHeight)) {
        clone.setAttribute("height", String(rawHeight + legendPad));
      }
    }

    const bgRect = document.createElementNS(svgNs, "rect");
    bgRect.setAttribute("x", String(vbX));
    bgRect.setAttribute("y", String(vbY));
    bgRect.setAttribute("width", String(vbW));
    bgRect.setAttribute("height", String(vbH + legendPad));
    bgRect.setAttribute("fill", bgColor);
    clone.insertBefore(bgRect, clone.firstChild);

    if (legendRows.length > 0) {
      const legendGroup = document.createElementNS(svgNs, "g");
      legendGroup.setAttribute("class", "chart-export-legend");
      const textFill = resolveCssVarExpr(AXIS_TEXT_COLOR, styles);
      for (let ri = 0; ri < legendRows.length; ri++) {
        const row = legendRows[ri];
        const rowW = row.reduce((sum, item) => sum + item.w, 0) - 14;
        const startX = vbX + Math.max(12, (vbW - rowW) / 2);
        const rowY = vbY + 14 + ri * 18;
        for (const item of row) {
          const swatch = document.createElementNS(svgNs, "rect");
          swatch.setAttribute("x", (startX + item.x).toFixed(1));
          swatch.setAttribute("y", (rowY - 8).toFixed(1));
          swatch.setAttribute("width", "10");
          swatch.setAttribute("height", "10");
          swatch.setAttribute("rx", "2");
          swatch.setAttribute("fill", resolveCssVarExpr(item.color, styles));
          legendGroup.appendChild(swatch);

          const text = document.createElementNS(svgNs, "text");
          text.setAttribute("x", (startX + item.x + 14).toFixed(1));
          text.setAttribute("y", rowY.toFixed(1));
          text.setAttribute("fill", textFill);
          text.setAttribute("font-size", "10");
          text.setAttribute("font-family", resolvedFontFamily);
          text.textContent = item.name;
          legendGroup.appendChild(text);
        }
      }
      clone.insertBefore(legendGroup, bgRect.nextSibling);
    }

    clone.setAttribute("font-family", resolvedFontFamily);
    const rootStyle = clone.getAttribute("style");
    if (rootStyle && rootStyle.includes("var(")) {
      clone.setAttribute("style", resolveCssVarExpr(rootStyle, styles));
    }

    clone.querySelectorAll("*").forEach((el) => {
      for (const attr of ["fill", "stroke", "color", "font-family"]) {
        const val = el.getAttribute(attr);
        if (val && val.includes("var(")) {
          el.setAttribute(attr, resolveCssVarExpr(val, styles));
        }
      }
      const styleAttr = el.getAttribute("style");
      if (styleAttr && styleAttr.includes("var(")) {
        el.setAttribute("style", resolveCssVarExpr(styleAttr, styles));
      }
    });

    const raw = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
    const dataUrl = `data:image/svg+xml;base64,${encodeUtf8Base64(raw)}`;
    const xPart = sanitizeFileSegment(result.xLabel) || "chart";
    const fileName = `dripview-chart-${result.request.chartType}-${xPart}.svg`;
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
    const hasNumCol = state.columns.some((c) => isNumericColumnType(c.type));
    const firstNonNum =
      state.columns.find(
        (c) => !isNumericColumnType(c.type) && !ID_LIKE_COL_RE.test(c.name)
      ) ?? state.columns.find((c) => !isNumericColumnType(c.type));
    const firstNum =
      state.columns.find(
        (c) => isNumericColumnType(c.type) && !ID_LIKE_COL_RE.test(c.name)
      ) ?? state.columns.find((c) => isNumericColumnType(c.type));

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

    if (!hasNumCol && state.chart.agg !== "count" && state.chart.agg !== "none") {
      state.chart.agg = "count";
    } else if (
      hasNumCol &&
      state.chart.yColName &&
      !isNumericColumnType(
        state.columns.find((c) => c.name === state.chart.yColName)?.type ?? ""
      ) &&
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
        (isNumericColumnType(xInfo.type) ||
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
