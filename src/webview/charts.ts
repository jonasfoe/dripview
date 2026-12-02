import {
  isNumericColumnType,
  parseChartNumber,
  type ChartDataMsg,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import { esc, type WebviewElements } from "./dom";
import {
  getChartDataKey,
  getResultId,
  isTruncatedSource,
  type ViewerState,
} from "./state";

const CHART_COLORS = [
  "var(--vscode-charts-blue, var(--vscode-textLink-foreground, #4fc1ff))",
  "var(--vscode-charts-red, #f14c4c)",
  "var(--vscode-charts-green, #89d185)",
  "var(--vscode-charts-yellow, #cca700)",
  "var(--vscode-charts-purple, #b180d7)",
  "var(--vscode-charts-orange, #e8ab53)",
];

export interface ChartsController {
  populateChartControls(): void;
  ensureChartData(): void;
  handleChartData(msg: ChartDataMsg): void;
  renderChart(): void;
}

export function createChartsController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
}): ChartsController {
  const { state, els, bridge } = deps;
  let chartResizeLastWidth = 0;
  let chartResizeRaf: number | null = null;

  function arrayMinMax(
    values: readonly number[],
    includeZero = false
  ): { min: number; max: number } {
    let min = includeZero ? 0 : Infinity;
    let max = includeZero ? 0 : -Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { min, max };
  }

  function formatChartNum(n: number): string {
    if (Math.abs(n) >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (Math.abs(n) >= 1_000) return (n / 1_000).toFixed(1) + "K";
    if (Number.isInteger(n)) return String(n);
    return n.toFixed(1);
  }

  function renderBarChart(
    width: number,
    height: number,
    labels: string[],
    values: number[]
  ): string {
    const pad = { top: 20, right: 20, bottom: 80, left: 60 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;
    const { min: minVal, max: maxVal } = arrayMinMax(values, true);
    const range = maxVal - minVal || 1;
    const barW = Math.max(
      1,
      cw / labels.length - (labels.length > 150 ? 0.5 : 2)
    );
    const color = CHART_COLORS[0];

    let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

    for (let i = 0; i <= 5; i++) {
      const val = minVal + (range * i) / 5;
      const y = pad.top + ch - (ch * (val - minVal)) / range;
      svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
      svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)">${formatChartNum(val)}</text>`;
    }

    labels.forEach((label, i) => {
      const x = pad.left + i * (cw / labels.length) + 0.5;
      const barH = (ch * Math.abs(values[i])) / range;
      const y =
        values[i] >= 0
          ? pad.top + ch - (ch * (values[i] - minVal)) / range
          : pad.top + ch - (ch * (0 - minVal)) / range;
      svg += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" fill="${color}" rx="1" opacity="0.85"><title>${esc(label)}: ${values[i]}</title></rect>`;
    });

    const step = Math.max(1, Math.ceil(labels.length / 25));
    labels.forEach((label, i) => {
      if (i % step !== 0) return;
      const x = pad.left + i * (cw / labels.length) + barW / 2;
      const displayLabel =
        label.length > 12 ? label.substring(0, 12) + ".." : label;
      svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)" transform="rotate(-45,${x},${pad.top + ch + 14})">${esc(displayLabel)}</text>`;
    });

    svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)">${esc(state.columns[state.chart.xCol]?.name ?? "")}</text>`;
    svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(state.columns[state.chart.yCol]?.name ?? "")}</text>`;
    svg += `</svg>`;
    return svg;
  }

  function renderLineChart(
    width: number,
    height: number,
    labels: string[],
    values: (number | null)[],
    validCount: number
  ): string {
    const pad = { top: 20, right: 20, bottom: 80, left: 60 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;
    const finiteVals: number[] = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== null) finiteVals.push(v);
    }
    const { min: minVal, max: maxVal } = arrayMinMax(finiteVals, false);
    const range = maxVal - minVal || 1;
    const color = CHART_COLORS[0];

    let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

    for (let i = 0; i <= 5; i++) {
      const val = minVal + (range * i) / 5;
      const y = pad.top + ch - (ch * (val - minVal)) / range;
      svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
      svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)">${formatChartNum(val)}</text>`;
    }

    type SegPoint = { idx: number; x: number; y: number; v: number };
    const segments: SegPoint[][] = [];
    let currentSeg: SegPoint[] = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null) {
        if (currentSeg.length > 0) {
          segments.push(currentSeg);
          currentSeg = [];
        }
        continue;
      }
      const x = pad.left + (i / Math.max(1, values.length - 1)) * cw;
      const y = pad.top + ch - (ch * (v - minVal)) / range;
      currentSeg.push({ idx: i, x, y, v });
    }
    if (currentSeg.length > 0) {
      segments.push(currentSeg);
    }

    const bottomY = pad.top + ch;
    const drawAllCircles = validCount <= 150;
    for (const seg of segments) {
      if (seg.length >= 2) {
        const pts = seg.map((p) => `${p.x},${p.y}`).join(" ");
        svg += `<polygon points="${pts} ${seg[seg.length - 1].x},${bottomY} ${seg[0].x},${bottomY}" fill="${color}" opacity="0.08"/>`;
        svg += `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
      }
      if (drawAllCircles || seg.length === 1) {
        for (const p of seg) {
          svg += `<circle cx="${p.x}" cy="${p.y}" r="3" fill="${color}"><title>${esc(labels[p.idx])}: ${p.v}</title></circle>`;
        }
      }
    }

    const step = Math.max(1, Math.ceil(labels.length / 15));
    labels.forEach((label, i) => {
      if (i % step !== 0) return;
      const x = pad.left + (i / Math.max(1, values.length - 1)) * cw;
      const displayLabel =
        label.length > 12 ? label.substring(0, 12) + ".." : label;
      svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10" font-family="var(--vscode-font-family)" transform="rotate(-45,${x},${pad.top + ch + 14})">${esc(displayLabel)}</text>`;
    });

    svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)">${esc(state.columns[state.chart.xCol]?.name ?? "")}</text>`;
    svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" font-family="var(--vscode-font-family)" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(state.columns[state.chart.yCol]?.name ?? "")}</text>`;
    svg += `</svg>`;
    return svg;
  }

  function renderScatterChart(
    width: number,
    height: number,
    xVals: number[],
    yVals: number[]
  ): string {
    const pad = { top: 20, right: 20, bottom: 80, left: 60 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;
    const color = CHART_COLORS[0];

    const { min: xMin, max: xMax } = arrayMinMax(xVals, false);
    const { min: yMin, max: yMax } = arrayMinMax(yVals, false);
    const xRange = xMax - xMin || 1;
    const yRange = yMax - yMin || 1;

    let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible">`;

    for (let i = 0; i <= 5; i++) {
      const yVal = yMin + (yRange * i) / 5;
      const y = pad.top + ch - (ch * (yVal - yMin)) / yRange;
      svg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--vscode-editorWidget-border, rgba(128,128,128,0.2))" stroke-dasharray="3,3"/>`;
      svg += `<text x="${pad.left - 8}" y="${y + 3}" text-anchor="end" fill="var(--vscode-descriptionForeground)" font-size="10">${formatChartNum(yVal)}</text>`;

      const xVal = xMin + (xRange * i) / 5;
      const x = pad.left + (cw * (xVal - xMin)) / xRange;
      svg += `<text x="${x}" y="${pad.top + ch + 14}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="10">${formatChartNum(xVal)}</text>`;
    }

    const radius = xVals.length > 400 ? 2.5 : 4;
    const opacity = xVals.length > 400 ? 0.55 : 0.72;
    for (let i = 0; i < xVals.length; i++) {
      const x = pad.left + (cw * (xVals[i] - xMin)) / xRange;
      const y = pad.top + ch - (ch * (yVals[i] - yMin)) / yRange;
      svg += `<circle cx="${x}" cy="${y}" r="${radius}" fill="${color}" opacity="${opacity}"><title>(${xVals[i]}, ${yVals[i]})</title></circle>`;
    }

    svg += `<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<line x1="${pad.left}" y1="${pad.top + ch}" x2="${width - pad.right}" y2="${pad.top + ch}" stroke="var(--vscode-editor-foreground)" opacity="0.3"/>`;
    svg += `<text x="${pad.left + cw / 2}" y="${height - 4}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11">${esc(state.columns[state.chart.xCol]?.name ?? "")}</text>`;
    svg += `<text x="14" y="${pad.top + ch / 2}" text-anchor="middle" fill="var(--vscode-descriptionForeground)" font-size="11" transform="rotate(-90,14,${pad.top + ch / 2})">${esc(state.columns[state.chart.yCol]?.name ?? "")}</text>`;
    svg += `</svg>`;
    return svg;
  }

  function renderChart(): void {
    const key = getChartDataKey(state.source);
    const usingFullCache = state.chart.dataKey === key;
    const sourceRows = usingFullCache ? state.chart.rows : state.rows;
    const sourceTotal = usingFullCache ? state.chart.totalRows : state.totalRows;

    if (!state.columns.length || !sourceRows.length) {
      els.chartCanvas.innerHTML =
        '<div class="chart-empty">No data to visualize</div>';
      return;
    }

    const width = Math.max(320, (els.chartCanvas.clientWidth || 640) - 28);
    chartResizeLastWidth = Math.round(els.chartCanvas.clientWidth || width);
    const height = Math.min(420, Math.max(240, Math.round(width * 0.48)));

    let svgHtml = "";
    let skippedCount = 0;
    let emptyMessage: string | null = null;
    const xCol = state.chart.xCol;
    const yCol = state.chart.yCol;

    if (state.chart.type === "bar") {
      const labels: string[] = [];
      const values: number[] = [];
      for (let i = 0; i < sourceRows.length; i++) {
        const r = sourceRows[i] as unknown[];
        const num = parseChartNumber(r[yCol]);
        if (num === null) {
          skippedCount++;
          continue;
        }
        const xRaw = r[xCol];
        labels.push(xRaw === null || xRaw === undefined ? "NULL" : String(xRaw));
        values.push(num);
      }
      if (values.length === 0) {
        emptyMessage = `No numeric values in column "${state.columns[yCol]?.name ?? ""}"`;
      } else {
        svgHtml = renderBarChart(width, height, labels, values);
      }
    } else if (state.chart.type === "line") {
      const labels: string[] = [];
      const values: (number | null)[] = [];
      let validCount = 0;
      for (let i = 0; i < sourceRows.length; i++) {
        const r = sourceRows[i] as unknown[];
        const xRaw = r[xCol];
        labels.push(xRaw === null || xRaw === undefined ? "NULL" : String(xRaw));
        const num = parseChartNumber(r[yCol]);
        if (num === null) {
          skippedCount++;
          values.push(null);
        } else {
          validCount++;
          values.push(num);
        }
      }
      if (validCount === 0) {
        emptyMessage = `No numeric values in column "${state.columns[yCol]?.name ?? ""}"`;
      } else {
        svgHtml = renderLineChart(width, height, labels, values, validCount);
      }
    } else {
      const xVals: number[] = [];
      const yVals: number[] = [];
      for (let i = 0; i < sourceRows.length; i++) {
        const r = sourceRows[i] as unknown[];
        const xNum = parseChartNumber(r[xCol]);
        const yNum = parseChartNumber(r[yCol]);
        if (xNum === null || yNum === null) {
          skippedCount++;
          continue;
        }
        xVals.push(xNum);
        yVals.push(yNum);
      }
      if (xVals.length === 0) {
        emptyMessage = `No numeric (X, Y) pairs in "${state.columns[xCol]?.name ?? ""}" & "${state.columns[yCol]?.name ?? ""}"`;
      } else {
        svgHtml = renderScatterChart(width, height, xVals, yVals);
      }
    }

    if (emptyMessage) {
      els.chartCanvas.innerHTML = `<div class="chart-empty">${esc(emptyMessage)}</div>`;
      return;
    }

    const notes: string[] = [];
    if (usingFullCache && state.chart.truncated) {
      notes.push(
        `Showing first ${sourceRows.length.toLocaleString()} of ${sourceTotal.toLocaleString()} rows`
      );
    } else if (usingFullCache && sourceRows.length > state.rows.length) {
      notes.push(`Plotting ${sourceRows.length.toLocaleString()} rows across pages`);
    }
    if (skippedCount > 0) {
      notes.push(
        `Skipped ${skippedCount.toLocaleString()} NULL/non-numeric row${skippedCount !== 1 ? "s" : ""}`
      );
    }
    const noteHtml =
      notes.length > 0
        ? `<div class="chart-truncated">${esc(notes.join(" · "))}</div>`
        : "";
    els.chartCanvas.innerHTML = svgHtml + noteHtml;
  }

  function populateChartControls(): void {
    els.chartXColSelect.innerHTML = "";
    els.chartYColSelect.innerHTML = "";
    els.chartTypeSelect.value = state.chart.type;

    state.columns.forEach((col, i) => {
      const xOpt = document.createElement("option");
      xOpt.value = String(i);
      xOpt.textContent = col.name;
      els.chartXColSelect.appendChild(xOpt);

      const yOpt = document.createElement("option");
      yOpt.value = String(i);
      yOpt.textContent = col.name;
      els.chartYColSelect.appendChild(yOpt);
    });

    const savedXIdx = state.chart.xColName
      ? state.columns.findIndex((c) => c.name === state.chart.xColName)
      : -1;
    const savedYIdx = state.chart.yColName
      ? state.columns.findIndex((c) => c.name === state.chart.yColName)
      : -1;

    const firstStringIdx = state.columns.findIndex(
      (c) => !isNumericColumnType(c.type)
    );
    const firstNumIdx = state.columns.findIndex((c) =>
      isNumericColumnType(c.type)
    );

    state.chart.xCol =
      savedXIdx >= 0 ? savedXIdx : firstStringIdx >= 0 ? firstStringIdx : 0;
    state.chart.yCol =
      savedYIdx >= 0
        ? savedYIdx
        : firstNumIdx >= 0
          ? firstNumIdx
          : state.columns.length > 1
            ? 1
            : 0;

    state.chart.xColName = state.columns[state.chart.xCol]?.name ?? null;
    state.chart.yColName = state.columns[state.chart.yCol]?.name ?? null;

    els.chartXColSelect.value = String(state.chart.xCol);
    els.chartYColSelect.value = String(state.chart.yCol);
  }

  function ensureChartData(): void {
    const key = getChartDataKey(state.source);
    if (state.chart.dataKey === key) {
      renderChart();
      return;
    }
    if (state.totalRows <= state.rows.length) {
      state.chart.dataKey = key;
      state.chart.rows = state.rows;
      state.chart.totalRows = state.totalRows;
      state.chart.truncated = isTruncatedSource(state.source);
      state.chart.loading = false;
      renderChart();
      return;
    }
    const resultId = getResultId(state.source);
    if (resultId !== null) {
      state.chart.loading = true;
      els.chartCanvas.innerHTML =
        '<div class="chart-empty">Loading chart data…</div>';
      bridge.postMessage({ type: "getChartData", resultId });
      return;
    }
    renderChart();
  }

  function handleChartData(msg: ChartDataMsg): void {
    if (msg.resultId !== getResultId(state.source)) return;
    state.chart.dataKey = getChartDataKey(state.source);
    state.chart.rows = msg.rows;
    state.chart.totalRows = msg.totalRows;
    state.chart.truncated = msg.truncated;
    state.chart.loading = false;
    if (state.activeView === "chart") {
      renderChart();
    }
  }

  els.chartTypeSelect.addEventListener("change", () => {
    state.chart.type = els.chartTypeSelect.value as "bar" | "line" | "scatter";
    renderChart();
  });
  els.chartXColSelect.addEventListener("change", () => {
    state.chart.xCol = parseInt(els.chartXColSelect.value, 10);
    state.chart.xColName = state.columns[state.chart.xCol]?.name ?? null;
    renderChart();
  });
  els.chartYColSelect.addEventListener("change", () => {
    state.chart.yCol = parseInt(els.chartYColSelect.value, 10);
    state.chart.yColName = state.columns[state.chart.yCol]?.name ?? null;
    renderChart();
  });

  if (typeof ResizeObserver !== "undefined") {
    const chartResizeObserver = new ResizeObserver((entries) => {
      if (state.activeView !== "chart") return;
      const width = Math.round(
        entries[0]?.contentRect.width ?? els.chartCanvas.clientWidth
      );
      if (Math.abs(width - chartResizeLastWidth) < 4) return;
      chartResizeLastWidth = width;
      if (chartResizeRaf !== null) cancelAnimationFrame(chartResizeRaf);
      chartResizeRaf = requestAnimationFrame(() => {
        chartResizeRaf = null;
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
    handleChartData,
    renderChart,
  };
}
