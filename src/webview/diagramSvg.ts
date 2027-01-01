import {
  getColumnTypeFamily,
  type ColumnTypeFamily,
  type DiagramColumnMeta,
  type DiagramRelation,
  type DiagramTableNode,
} from "../shared/types";
import {
  encodeUtf8Base64,
  resolveCssVarExpr,
  sanitizeFileSegment,
  truncateLabel,
} from "./chartSvg";
import { esc, formatNumber } from "./dom";

export { encodeUtf8Base64, sanitizeFileSegment };

export interface DiagramPoint {
  x: number;
  y: number;
}

export interface PositionedDiagramNode {
  table: DiagramTableNode;
  visibleColumns: DiagramColumnMeta[];
  hiddenColumnCount: number;
  canCollapse?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  schemaGroup?: string;
}

export interface DiagramSchemaGroupBox {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RoutedDiagramEdge {
  relation: DiagramRelation;
  points: DiagramPoint[];
  sourceSide: "left" | "right" | "top" | "bottom";
  targetSide: "left" | "right" | "top" | "bottom";
  manual?: boolean;
}

export interface DiagramJunction {
  id: string;
  point: DiagramPoint;
  edgeIds: string[];
  inferredOnly: boolean;
}

function pointToSegmentDist(
  p: DiagramPoint,
  a: DiagramPoint,
  b: DiagramPoint
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function edgePassesThroughPoint(
  edge: RoutedDiagramEdge,
  p: DiagramPoint,
  tol = 1.5
): boolean {
  for (let i = 0; i < edge.points.length - 1; i++) {
    if (pointToSegmentDist(p, edge.points[i], edge.points[i + 1]) <= tol) {
      return true;
    }
  }
  return false;
}

/**
 * Find all routed edges whose polyline passes within `tol` diagram units of `pt`.
 * Used to surface stacked multi-link tooltips & JOIN menus when hovering shared trunks.
 */
export function findEdgesAtPoint(
  edges: readonly RoutedDiagramEdge[],
  pt: DiagramPoint,
  tol = 6
): RoutedDiagramEdge[] {
  return edges.filter((e) => e.points.length >= 2 && edgePassesThroughPoint(e, pt, tol));
}

/**
 * Deduplicate ELK `junctionPoints` and attach all non-manual edges passing
 * through each junction (keeping only points shared by >= 2 edges).
 */
export function collectDiagramJunctions(
  edges: readonly RoutedDiagramEdge[],
  rawPoints: readonly DiagramPoint[],
  tol = 1.5
): DiagramJunction[] {
  const uniquePoints: DiagramPoint[] = [];
  for (const pt of rawPoints) {
    if (
      !uniquePoints.some(
        (existing) => Math.hypot(existing.x - pt.x, existing.y - pt.y) <= tol
      )
    ) {
      uniquePoints.push({ x: pt.x, y: pt.y });
    }
  }

  const candidateEdges = edges.filter((e) => !e.manual && e.points.length >= 2);
  const junctions: DiagramJunction[] = [];
  let seq = 1;
  for (const pt of uniquePoints) {
    const members = candidateEdges.filter((e) => edgePassesThroughPoint(e, pt, tol));
    if (members.length < 2) continue;
    junctions.push({
      id: `j_${seq++}`,
      point: pt,
      edgeIds: members.map((e) => e.relation.id),
      inferredOnly: members.every((e) => e.relation.source === "inferred"),
    });
  }
  return junctions;
}

export const DIAGRAM_HEADER_H = 32;
export const DIAGRAM_ROW_H = 24;
export const DIAGRAM_FOOTER_H = 20;
export const DIAGRAM_PAD_BOTTOM = 6;
export const DIAGRAM_MIN_WIDTH = 224;
export const DIAGRAM_MAX_WIDTH = 316;

export function getColumnPortY(colIndex: number): number {
  return DIAGRAM_HEADER_H + colIndex * DIAGRAM_ROW_H + DIAGRAM_ROW_H / 2;
}

export function buildPathD(
  points: readonly DiagramPoint[],
  cornerRadius = 5
): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  }
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 1 || len2 < 1 || cornerRadius <= 0) {
      d += ` L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
      continue;
    }
    const r = Math.min(cornerRadius, len1 * 0.45, len2 * 0.45);
    const startX = curr.x - (v1x / len1) * r;
    const startY = curr.y - (v1y / len1) * r;
    const endX = curr.x + (v2x / len2) * r;
    const endY = curr.y + (v2y / len2) * r;
    d += ` L ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

/**
 * Compute a clean orthogonal stepped path between two endpoint ports when a
 * user manually drags a table node (without re-running the full ELK layout).
 */
export function computeOrthogonalFallbackEdge(
  src: DiagramPoint,
  dst: DiagramPoint,
  direction: "RIGHT" | "DOWN"
): {
  points: DiagramPoint[];
  sourceSide: "left" | "right" | "top" | "bottom";
  targetSide: "left" | "right" | "top" | "bottom";
} {
  if (direction === "DOWN") {
    const goingDown = dst.y >= src.y;
    const midY = Math.round((src.y + dst.y) / 2);
    return {
      points: [src, { x: src.x, y: midY }, { x: dst.x, y: midY }, dst],
      sourceSide: goingDown ? "bottom" : "top",
      targetSide: goingDown ? "top" : "bottom",
    };
  }
  const goingRight = dst.x >= src.x;
  const dx = Math.abs(dst.x - src.x);
  if (dx < 28) {
    const outX = Math.max(src.x, dst.x) + 32;
    return {
      points: [src, { x: outX, y: src.y }, { x: outX, y: dst.y }, dst],
      sourceSide: "right",
      targetSide: "right",
    };
  }
  const midX = Math.round((src.x + dst.x) / 2);
  return {
    points: [src, { x: midX, y: src.y }, { x: midX, y: dst.y }, dst],
    sourceSide: goingRight ? "right" : "left",
    targetSide: goingRight ? "left" : "right",
  };
}

export function inferEdgeSide(
  node: PositionedDiagramNode,
  pt: DiagramPoint
): "left" | "right" | "top" | "bottom" {
  const dLeft = Math.abs(pt.x - node.x);
  const dRight = Math.abs(pt.x - (node.x + node.width));
  const dTop = Math.abs(pt.y - node.y);
  const dBottom = Math.abs(pt.y - (node.y + node.height));
  const m = Math.min(dLeft, dRight, dTop, dBottom);
  if (m === dLeft) return "left";
  if (m === dRight) return "right";
  if (m === dTop) return "top";
  return "bottom";
}

function renderCardinalityMarkerSvg(
  pt: DiagramPoint,
  side: "left" | "right" | "top" | "bottom",
  kind: "one" | "many",
  color: string
): string {
  // Unit vector pointing AWAY from node surface along the edge
  let ux = 0;
  let uy = 0;
  if (side === "right") ux = 1;
  else if (side === "left") ux = -1;
  else if (side === "bottom") uy = 1;
  else uy = -1;
  // Perpendicular unit vector
  const px = -uy;
  const py = ux;

  const line = (x1: number, y1: number, x2: number, y2: number) =>
    `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/>`;

  if (kind === "one") {
    const cx = pt.x + ux * 7;
    const cy = pt.y + uy * 7;
    return line(cx - px * 5, cy - py * 5, cx + px * 5, cy + py * 5);
  }

  // Crow's-foot fan opening toward the node surface
  const tipX = pt.x + ux * 11;
  const tipY = pt.y + uy * 11;
  const baseX = pt.x + ux * 1.5;
  const baseY = pt.y + uy * 1.5;
  return (
    line(tipX, tipY, baseX - px * 5, baseY - py * 5) +
    line(tipX, tipY, baseX + px * 5, baseY + py * 5) +
    line(tipX, tipY, baseX, baseY)
  );
}

export function renderInlineEdgeSvgContent(
  edges: readonly RoutedDiagramEdge[],
  groups: readonly DiagramSchemaGroupBox[],
  junctions: readonly DiagramJunction[] = [],
  highlightedEdgeIds?: ReadonlySet<string>,
  dimmedEdgeIds?: ReadonlySet<string>
): string {
  const parts: string[] = [];

  for (const g of groups) {
    parts.push(
      `<g class="diagram-schema-group">` +
        `<rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.width.toFixed(1)}" height="${g.height.toFixed(1)}" rx="8" ry="8"/>` +
        `<text x="${(g.x + 12).toFixed(1)}" y="${(g.y + 18).toFixed(1)}">${esc(g.label)}</text>` +
      `</g>`
    );
  }

  for (const edge of edges) {
    if (edge.points.length < 2) continue;
    const rel = edge.relation;
    const d = buildPathD(edge.points);
    const startPt = edge.points[0];
    const endPt = edge.points[edge.points.length - 1];
    const classes = ["diagram-edge"];
    if (rel.source === "inferred") classes.push("diagram-edge-inferred");
    if (highlightedEdgeIds?.has(rel.id)) classes.push("is-highlighted");
    if (dimmedEdgeIds?.has(rel.id)) classes.push("is-dimmed");

    const fromKind = rel.cardinality === "one-to-one" ? "one" : "many";
    parts.push(
      `<g class="${classes.join(" ")}" data-edge-id="${esc(rel.id)}">` +
        `<path class="diagram-edge-hit" d="${d}" fill="none" stroke="transparent" stroke-width="12"/>` +
        `<path class="diagram-edge-line" d="${d}" fill="none"/>` +
        `<g class="diagram-edge-marker">` +
          renderCardinalityMarkerSvg(startPt, edge.sourceSide, fromKind, "currentColor") +
          renderCardinalityMarkerSvg(endPt, edge.targetSide, "one", "currentColor") +
        `</g>` +
      `</g>`
    );
  }

  if (junctions.length > 0) {
    parts.push(`<g class="diagram-junctions">`);
    for (const j of junctions) {
      const classes = ["diagram-junction"];
      if (j.inferredOnly) classes.push("diagram-junction-inferred");
      const anyHighlighted = j.edgeIds.some((id) => highlightedEdgeIds?.has(id));
      const allDimmed =
        j.edgeIds.length > 0 && j.edgeIds.every((id) => dimmedEdgeIds?.has(id));
      if (anyHighlighted) classes.push("is-highlighted");
      if (allDimmed) classes.push("is-dimmed");
      parts.push(
        `<g class="${classes.join(" ")}" data-junction-id="${esc(j.id)}">` +
          `<circle class="diagram-junction-hit" cx="${j.point.x.toFixed(1)}" cy="${j.point.y.toFixed(1)}" r="9" fill="transparent"/>` +
          `<circle class="diagram-junction-dot" cx="${j.point.x.toFixed(1)}" cy="${j.point.y.toFixed(1)}" r="3.4" fill="currentColor"/>` +
        `</g>`
      );
    }
    parts.push(`</g>`);
  }

  return parts.join("");
}

export function serializeExportDiagramSvg(
  nodes: readonly PositionedDiagramNode[],
  edges: readonly RoutedDiagramEdge[],
  groups: readonly DiagramSchemaGroupBox[],
  hostEl: HTMLElement,
  semanticTypeColoring = true,
  junctions: readonly DiagramJunction[] = []
): string | null {
  if (nodes.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  for (const g of groups) {
    minX = Math.min(minX, g.x);
    minY = Math.min(minY, g.y);
    maxX = Math.max(maxX, g.x + g.width);
    maxY = Math.max(maxY, g.y + g.height);
  }
  for (const e of edges) {
    for (const pt of e.points) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }

  const pad = 32;
  const vx = Math.floor(minX - pad);
  const vy = Math.floor(minY - pad);
  const vw = Math.max(200, Math.ceil(maxX - minX + pad * 2));
  const vh = Math.max(120, Math.ceil(maxY - minY + pad * 2));

  const styles = getComputedStyle(hostEl);
  const rv = (expr: string) => resolveCssVarExpr(expr, styles);

  const bg = rv("var(--vscode-editor-background, #1e1e1e)");
  const cardBg = rv("var(--vscode-sideBar-background, #252526)");
  const headerBg = rv("var(--vscode-editorGroupHeader-tabsBackground, #2d2d30)");
  const border = rv("var(--vscode-editorWidget-border, #454545)");
  const fg = rv("var(--vscode-editor-foreground, #d4d4d4)");
  const muted = rv("var(--vscode-descriptionForeground, #8c8c8c)");
  const edgeColor = rv("var(--vscode-textLink-foreground, #3794ff)");
  const inferredColor = rv("var(--vscode-charts-orange, #cca700)");
  const pkColor = rv("var(--vscode-charts-yellow, #e8ab53)");
  const fkColor = rv("var(--vscode-charts-blue, #3794ff)");
  const uqColor = rv("var(--vscode-charts-purple, #b180d7)");
  const typeDotColors: Record<ColumnTypeFamily, string> = {
    number: rv("var(--vscode-debugTokenExpression-number, var(--vscode-charts-green, #4ec9b0))"),
    bool: rv("var(--vscode-charts-blue, #3794ff)"),
    date: rv("var(--vscode-charts-purple, #b180d7)"),
    complex: rv("var(--vscode-charts-orange, #d18616)"),
    text: muted,
  };
  const font = rv("var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif)");
  const mono = rv("var(--vscode-editor-font-family, monospace)");

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${vy} ${vw} ${vh}" width="${vw}" height="${vh}" font-family="${esc(font)}">`,
    `<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="${esc(bg)}"/>`
  );

  for (const g of groups) {
    out.push(
      `<g>`,
      `<rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.width.toFixed(1)}" height="${g.height.toFixed(1)}" rx="8" fill="none" stroke="${esc(border)}" stroke-dasharray="4 4"/>`,
      `<text x="${(g.x + 12).toFixed(1)}" y="${(g.y + 18).toFixed(1)}" font-size="11" font-weight="600" fill="${esc(muted)}">${esc(g.label)}</text>`,
      `</g>`
    );
  }

  for (const e of edges) {
    if (e.points.length < 2) continue;
    const isInf = e.relation.source === "inferred";
    const stroke = isInf ? inferredColor : edgeColor;
    const d = buildPathD(e.points);
    const dash = isInf ? ` stroke-dasharray="5 4"` : "";
    const fromKind = e.relation.cardinality === "one-to-one" ? "one" : "many";
    out.push(
      `<g>`,
      `<path d="${d}" fill="none" stroke="${esc(stroke)}" stroke-width="1.5"${dash}/>`,
      renderCardinalityMarkerSvg(e.points[0], e.sourceSide, fromKind, stroke),
      renderCardinalityMarkerSvg(e.points[e.points.length - 1], e.targetSide, "one", stroke),
      `</g>`
    );
  }

  for (const j of junctions) {
    const fill = j.inferredOnly ? inferredColor : edgeColor;
    out.push(
      `<circle cx="${j.point.x.toFixed(1)}" cy="${j.point.y.toFixed(1)}" r="3.2" fill="${esc(fill)}" stroke="${esc(bg)}" stroke-width="1.4"/>`
    );
  }

  for (const n of nodes) {
    const t = n.table;
    const cardHeight =
      n.hiddenColumnCount > 0
        ? n.height
        : n.canCollapse
          ? n.height - DIAGRAM_FOOTER_H + DIAGRAM_PAD_BOTTOM
          : n.height;
    const rowLabel = t.rowCount >= 0 ? `${t.rowCountEstimated ? "~" : ""}${formatNumber(t.rowCount)}` : "";
    out.push(
      `<g>`,
      `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.width.toFixed(1)}" height="${cardHeight.toFixed(1)}" rx="6" fill="${esc(cardBg)}" stroke="${esc(border)}" stroke-width="1"/>`,
      `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.width.toFixed(1)}" height="${DIAGRAM_HEADER_H}" rx="6" fill="${esc(headerBg)}"/>`,
      `<rect x="${n.x.toFixed(1)}" y="${(n.y + DIAGRAM_HEADER_H - 6).toFixed(1)}" width="${n.width.toFixed(1)}" height="6" fill="${esc(headerBg)}"/>`,
      `<line x1="${n.x.toFixed(1)}" y1="${(n.y + DIAGRAM_HEADER_H).toFixed(1)}" x2="${(n.x + n.width).toFixed(1)}" y2="${(n.y + DIAGRAM_HEADER_H).toFixed(1)}" stroke="${esc(border)}" stroke-width="1"/>`,
      `<text x="${(n.x + 10).toFixed(1)}" y="${(n.y + 20).toFixed(1)}" font-size="12" font-weight="600" fill="${esc(fg)}">${esc(truncateLabel(t.name, 28))}</text>`
    );
    if (rowLabel) {
      out.push(
        `<text x="${(n.x + n.width - 10).toFixed(1)}" y="${(n.y + 20).toFixed(1)}" text-anchor="end" font-size="10" fill="${esc(muted)}">${esc(rowLabel)}</text>`
      );
    }
    n.visibleColumns.forEach((col, ci) => {
      const cy = n.y + DIAGRAM_HEADER_H + ci * DIAGRAM_ROW_H + 16;
      const badge = col.isPrimaryKey ? "PK" : col.isForeignKey ? "FK" : col.isUnique ? "UQ" : "";
      const badgeColor = col.isPrimaryKey ? pkColor : col.isForeignKey ? fkColor : uqColor;
      const nameX = n.x + (badge ? 34 : 10);
      if (badge) {
        out.push(
          `<text x="${(n.x + 10).toFixed(1)}" y="${cy.toFixed(1)}" font-size="9" font-weight="700" fill="${esc(badgeColor)}">${badge}</text>`
        );
      }
      const typeX = semanticTypeColoring ? n.x + n.width - 19 : n.x + n.width - 10;
      const typeFamily = getColumnTypeFamily(col.type);
      out.push(
        `<text x="${nameX.toFixed(1)}" y="${cy.toFixed(1)}" font-size="11" fill="${esc(fg)}">${esc(truncateLabel(col.name, 22))}</text>`,
        `<text x="${typeX.toFixed(1)}" y="${cy.toFixed(1)}" text-anchor="end" font-size="9.5" font-family="${esc(mono)}" fill="${esc(muted)}">${esc(truncateLabel(col.type.toLowerCase(), 14))}</text>`
      );
      if (semanticTypeColoring) {
        const dotColor = typeDotColors[typeFamily];
        out.push(
          `<circle cx="${(n.x + n.width - 11.5).toFixed(1)}" cy="${(cy - 3.5).toFixed(1)}" r="2.5" fill="${esc(dotColor)}"${typeFamily === "text" ? ` opacity="0.55"` : ""}/>`
        );
      }
    });
    if (n.hiddenColumnCount > 0) {
      const fy = n.y + DIAGRAM_HEADER_H + n.visibleColumns.length * DIAGRAM_ROW_H + 14;
      out.push(
        `<text x="${(n.x + 10).toFixed(1)}" y="${fy.toFixed(1)}" font-size="10" font-style="italic" fill="${esc(muted)}">+${n.hiddenColumnCount} more column${n.hiddenColumnCount === 1 ? "" : "s"}</text>`
      );
    }
    out.push(`</g>`);
  }

  out.push(`</svg>`);
  return out.join("\n");
}
