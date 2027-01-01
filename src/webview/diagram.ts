import type { ElkNode } from "elkjs/lib/elk-api";
import {
  buildJoinSqlForRelation,
  getColumnTypeFamily,
  type DiagramRelation,
  type DiagramSchemaMsg,
} from "../shared/types";
import type { HostBridge } from "./bridge";
import {
  buildElkGraph,
  buildFallbackGridLayout,
  computeSchemaGroupKey,
  extractLayoutResult,
} from "./diagramLayout";
import {
  collectDiagramJunctions,
  computeOrthogonalFallbackEdge,
  encodeUtf8Base64,
  findEdgesAtPoint,
  getColumnPortY,
  renderInlineEdgeSvgContent,
  sanitizeFileSegment,
  serializeExportDiagramSvg,
  type DiagramJunction,
  type DiagramPoint,
  type DiagramSchemaGroupBox,
  type PositionedDiagramNode,
  type RoutedDiagramEdge,
} from "./diagramSvg";
import { esc, formatNumber, type UiChrome, type WebviewElements } from "./dom";
import type { ViewerState } from "./state";

export { buildElkGraph, type BuiltDiagramGraph } from "./diagramLayout";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;

const COMMENT_ICON_SVG = `<svg class="diagram-comment-icon" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Has SQL comment"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
const OPEN_TABLE_ICON_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>`;

let elkLoadPromise: Promise<boolean> | null = null;

function loadElkScript(src: string, nonce: string): Promise<boolean> {
  if (typeof window.__dripviewLayoutDiagram === "function") {
    return Promise.resolve(true);
  }
  if (!src) {
    return Promise.resolve(false);
  }
  if (!elkLoadPromise) {
    elkLoadPromise = new Promise<boolean>((resolve) => {
      const script = document.createElement("script");
      if (nonce) {
        script.setAttribute("nonce", nonce);
      }
      script.src = src;
      script.async = true;
      script.onload = () => {
        resolve(typeof window.__dripviewLayoutDiagram === "function");
      };
      script.onerror = () => {
        elkLoadPromise = null;
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }
  return elkLoadPromise;
}

export interface DiagramController {
  ensureDiagramLoaded(): void;
  handleDiagramSchema(msg: DiagramSchemaMsg): void;
  focusTable(tableName: string): void;
  focusColumn(tableName: string, colName: string): void;
  markDirty(): void;
  clearSelection(): void;
  reset(): void;
}

export function createDiagramController(deps: {
  state: ViewerState;
  els: WebviewElements;
  bridge: HostBridge;
  ui?: UiChrome;
  onOpenTable: (tableName: string) => void;
  onOpenJoinSql: (sql: string) => void;
  onSelectionChanged?: () => void;
}): DiagramController {
  const { state, els, bridge, ui, onOpenTable, onOpenJoinSql, onSelectionChanged } = deps;

  let nodes: PositionedDiagramNode[] = [];
  let edges: RoutedDiagramEdge[] = [];
  let groups: DiagramSchemaGroupBox[] = [];
  let junctions: DiagramJunction[] = [];
  let rawJunctionPoints: DiagramPoint[] = [];
  const expandedTables = new Set<string>();
  let nodeByName = new Map<string, PositionedDiagramNode>();
  let edgeById = new Map<string, RoutedDiagramEdge>();
  let cardByName = new Map<string, HTMLElement>();
  let layoutGen = 0;
  let needsLayout = false;

  // Viewport transform
  let panX = 24;
  let panY = 24;
  let zoom = 1;
  let selectedColumn: string | null = null;
  let pendingFocus: { table: string; column?: string } | null = null;
  let hoveredEdgeIds = new Set<string>();
  let hoveredJunctionId: string | null = null;
  let hoveredTableName: string | null = null;
  let hoveredColKey: string | null = null;
  let filterText = "";
  let suppressNextClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  // Drag state
  let panDrag: {
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
    moved: boolean;
  } | null = null;
  let nodeDrag: {
    tableName: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null = null;

  function scheduleSuppressClick(): void {
    suppressNextClick = true;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
    }
    suppressClickTimer = setTimeout(() => {
      suppressClickTimer = null;
      suppressNextClick = false;
    }, 0);
  }

  function consumeSuppressedClick(): boolean {
    if (!suppressNextClick) return false;
    suppressNextClick = false;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    return true;
  }

  function applyTransform(): void {
    els.diagramStage.style.transform = `translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px) scale(${zoom.toFixed(3)})`;
    els.diagramZoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }

  function showStatus(text: string | null): void {
    if (!text) {
      els.diagramStatus.style.display = "none";
      els.diagramStatus.textContent = "";
      return;
    }
    els.diagramStatus.textContent = text;
    els.diagramStatus.style.display = "flex";
  }

  function hideTooltip(): void {
    els.diagramTooltip.style.display = "none";
  }

  function positionTooltip(clientX: number, clientY: number): void {
    const vpRect = els.diagramViewport.getBoundingClientRect();
    const relX = clientX - vpRect.left;
    const relY = clientY - vpRect.top;
    const ttW = els.diagramTooltip.offsetWidth || 200;
    const ttH = els.diagramTooltip.offsetHeight || 64;
    const vpW = els.diagramViewport.clientWidth || 640;
    const vpH = els.diagramViewport.clientHeight || 400;
    const left =
      relX + 14 + ttW > vpW - 8 ? Math.max(8, relX - ttW - 14) : relX + 14;
    const top = Math.max(8, Math.min(vpH - ttH - 8, relY + 12));
    els.diagramTooltip.style.left = `${Math.round(left)}px`;
    els.diagramTooltip.style.top = `${Math.round(top)}px`;
  }

  function showTooltipHtml(html: string, clientX: number, clientY: number): void {
    els.diagramTooltip.innerHTML = html;
    els.diagramTooltip.style.display = "block";
    positionTooltip(clientX, clientY);
  }

  function syncToolbarButtons(): void {
    const data = state.diagram.data;
    els.diagramDirectionSelect.value = state.diagram.direction;
    els.diagramKeysOnlyBtn.classList.toggle("active", state.diagram.keysOnly);
    els.diagramKeysOnlyBtn.setAttribute(
      "aria-pressed",
      String(state.diagram.keysOnly)
    );
    const viewCount = data?.tables.filter((t) => t.kind === "view").length ?? 0;
    const baseTableCount = (data?.tables.length ?? 0) - viewCount;
    els.diagramViewsBtn.style.display =
      viewCount > 0 && baseTableCount > 0 ? "" : "none";
    els.diagramViewsBtn.textContent =
      viewCount > 0 ? `Views (${viewCount})` : "Views";
    els.diagramViewsBtn.classList.toggle("active", state.diagram.showViews);
    els.diagramViewsBtn.setAttribute(
      "aria-pressed",
      String(state.diagram.showViews)
    );
    els.diagramInferredBtn.classList.toggle(
      "active",
      state.diagram.showInferred
    );
    els.diagramInferredBtn.setAttribute(
      "aria-pressed",
      String(state.diagram.showInferred)
    );
    const infCount = data?.inferredCount ?? 0;
    els.diagramInferredBtn.textContent =
      infCount > 0 ? `Inferred (${infCount})` : "Inferred";
    els.diagramInferredBtn.disabled = infCount === 0;

    // Schema dropdown (only shown when >= 2 distinct schemas/catalogs exist)
    const schemaCounts = new Map<string, number>();
    if (data) {
      const visibleForSchemas = state.diagram.showViews
        ? data.tables
        : data.tables.filter((t) => t.kind !== "view");
      for (const t of visibleForSchemas) {
        const key = computeSchemaGroupKey(t);
        schemaCounts.set(key, (schemaCounts.get(key) ?? 0) + 1);
      }
    }
    const schemaKeys = Array.from(schemaCounts.keys()).sort();
    if (schemaKeys.length >= 2) {
      els.diagramSchemaGroup.style.display = "";
      const existingValues = Array.from(els.diagramSchemaSelect.options).map(
        (o) => `${o.value}\0${o.textContent ?? ""}`
      );
      const nextOptions = [
        { value: "", label: "All schemas" },
        ...schemaKeys.map((k) => ({
          value: k,
          label: `${k} (${schemaCounts.get(k) ?? 0})`,
        })),
      ];
      const nextSerialized = nextOptions.map((o) => `${o.value}\0${o.label}`);
      if (
        existingValues.length !== nextSerialized.length ||
        existingValues.some((v, idx) => v !== nextSerialized[idx])
      ) {
        els.diagramSchemaSelect.replaceChildren();
        for (const o of nextOptions) {
          const opt = document.createElement("option");
          opt.value = o.value;
          opt.textContent = o.label;
          els.diagramSchemaSelect.appendChild(opt);
        }
      }
      if (
        state.diagram.schemaFilter &&
        !schemaCounts.has(state.diagram.schemaFilter)
      ) {
        state.diagram.schemaFilter = null;
      }
      els.diagramSchemaSelect.value = state.diagram.schemaFilter ?? "";
    } else {
      els.diagramSchemaGroup.style.display = "none";
      if (state.diagram.schemaFilter) {
        state.diagram.schemaFilter = null;
      }
    }

    // 1-hop neighborhood isolation toggle
    const isoTable = state.diagram.isolatedTable;
    const canIsolate = Boolean(isoTable || state.diagram.selectedTable);
    els.diagramIsolateBtn.style.display = canIsolate ? "" : "none";
    els.diagramIsolateBtn.classList.toggle("active", Boolean(isoTable));
    els.diagramIsolateBtn.setAttribute("aria-pressed", String(Boolean(isoTable)));
    if (isoTable) {
      els.diagramIsolateBtn.textContent = `Isolated: ${isoTable} ×`;
      els.diagramIsolateBtn.title = `Showing ${isoTable} and its direct neighbors — click to show all tables`;
    } else {
      els.diagramIsolateBtn.textContent = "Isolate";
      els.diagramIsolateBtn.title =
        "Show only the selected table and its directly linked neighbors";
    }

    els.diagramExportSvgBtn.disabled =
      nodes.length === 0 || state.diagram.loading;
  }

  function computeFocusSets(): {
    highlightedNodes: Set<string>;
    dimmedNodes: Set<string>;
    highlightedEdges: Set<string>;
    dimmedEdges: Set<string>;
    highlightedCols: Set<string>;
    softHighlightedCols: Set<string>;
  } {
    const highlightedNodes = new Set<string>();
    const dimmedNodes = new Set<string>();
    const highlightedEdges = new Set<string>();
    const dimmedEdges = new Set<string>();
    const highlightedCols = new Set<string>();
    const softHighlightedCols = new Set<string>();

    const needle = filterText.trim().toLowerCase();
    if (needle) {
      for (const n of nodes) {
        const matches =
          n.table.name.toLowerCase().includes(needle) ||
          n.table.columns.some((c) => c.name.toLowerCase().includes(needle));
        if (!matches) dimmedNodes.add(n.table.name);
      }
    }

    if (hoveredJunctionId) {
      const junction = junctions.find((j) => j.id === hoveredJunctionId);
      if (junction) {
        for (const eid of junction.edgeIds) {
          const edge = edgeById.get(eid);
          if (!edge) continue;
          highlightedEdges.add(eid);
          highlightedNodes.add(edge.relation.fromTable);
          highlightedNodes.add(edge.relation.toTable);
          edge.relation.fromColumns.forEach((c) =>
            highlightedCols.add(`${edge.relation.fromTable}\0${c}`)
          );
          edge.relation.toColumns.forEach((c) =>
            highlightedCols.add(`${edge.relation.toTable}\0${c}`)
          );
        }
      }
    }

    if (hoveredEdgeIds.size > 0) {
      for (const eid of hoveredEdgeIds) {
        const edge = edgeById.get(eid);
        if (!edge) continue;
        highlightedEdges.add(edge.relation.id);
        highlightedNodes.add(edge.relation.fromTable);
        highlightedNodes.add(edge.relation.toTable);
        edge.relation.fromColumns.forEach((c) =>
          highlightedCols.add(`${edge.relation.fromTable}\0${c}`)
        );
        edge.relation.toColumns.forEach((c) =>
          highlightedCols.add(`${edge.relation.toTable}\0${c}`)
        );
      }
    }

    const activeColKey = hoveredColKey ?? selectedColumn;
    if (activeColKey) {
      const [hTbl, hCol] = activeColKey.split("\0");
      highlightedCols.add(activeColKey);
      for (const e of edges) {
        const r = e.relation;
        const matchFrom = r.fromTable === hTbl && r.fromColumns.includes(hCol);
        const matchTo = r.toTable === hTbl && r.toColumns.includes(hCol);
        if (matchFrom || matchTo) {
          highlightedEdges.add(r.id);
          highlightedNodes.add(r.fromTable);
          highlightedNodes.add(r.toTable);
          r.fromColumns.forEach((c) => highlightedCols.add(`${r.fromTable}\0${c}`));
          r.toColumns.forEach((c) => highlightedCols.add(`${r.toTable}\0${c}`));
        }
      }
    }

    if (hoveredTableName) {
      highlightedNodes.add(hoveredTableName);
      for (const e of edges) {
        const r = e.relation;
        if (r.fromTable === hoveredTableName || r.toTable === hoveredTableName) {
          highlightedEdges.add(r.id);
          highlightedNodes.add(r.fromTable);
          highlightedNodes.add(r.toTable);
          r.fromColumns.forEach((c) =>
            softHighlightedCols.add(`${r.fromTable}\0${c}`)
          );
          r.toColumns.forEach((c) =>
            softHighlightedCols.add(`${r.toTable}\0${c}`)
          );
        }
      }
    }

    const selectedTable = state.diagram.selectedTable;
    if (selectedTable) {
      highlightedNodes.add(selectedTable);
      for (const e of edges) {
        const r = e.relation;
        if (r.fromTable === selectedTable || r.toTable === selectedTable) {
          highlightedEdges.add(r.id);
          highlightedNodes.add(r.fromTable);
          highlightedNodes.add(r.toTable);
          r.fromColumns.forEach((c) =>
            softHighlightedCols.add(`${r.fromTable}\0${c}`)
          );
          r.toColumns.forEach((c) =>
            softHighlightedCols.add(`${r.toTable}\0${c}`)
          );
        } else if (!highlightedEdges.has(r.id)) {
          dimmedEdges.add(r.id);
        }
      }
      for (const n of nodes) {
        if (!highlightedNodes.has(n.table.name)) {
          dimmedNodes.add(n.table.name);
        }
      }
    }

    return {
      highlightedNodes,
      dimmedNodes,
      highlightedEdges,
      dimmedEdges,
      highlightedCols,
      softHighlightedCols,
    };
  }

  function applyHighlightClasses(): void {
    const focus = computeFocusSets();
    const junctionGroup = els.diagramEdgesSvg.querySelector<SVGGElement>(
      ".diagram-junctions"
    );
    const toRaise: SVGGElement[] = [];
    els.diagramEdgesSvg
      .querySelectorAll<SVGGElement>(".diagram-edge")
      .forEach((el) => {
        const id = el.getAttribute("data-edge-id") ?? "";
        const isHl = focus.highlightedEdges.has(id);
        el.classList.toggle("is-highlighted", isHl);
        el.classList.toggle("is-dimmed", focus.dimmedEdges.has(id));
        if (isHl) toRaise.push(el);
      });
    // Bring highlighted edges above sibling trunks only if not already positioned there.
    let anchor: Node | null = junctionGroup;
    for (let i = toRaise.length - 1; i >= 0; i--) {
      const el = toRaise[i];
      if (anchor ? el.nextSibling !== anchor : el !== els.diagramEdgesSvg.lastChild) {
        if (anchor) {
          els.diagramEdgesSvg.insertBefore(el, anchor);
        } else {
          els.diagramEdgesSvg.appendChild(el);
        }
      }
      anchor = el;
    }
    els.diagramEdgesSvg
      .querySelectorAll<SVGGElement>(".diagram-junction")
      .forEach((el) => {
        const jId = el.getAttribute("data-junction-id") ?? "";
        const j = junctions.find((item) => item.id === jId);
        if (!j) return;
        const isHl =
          hoveredJunctionId === jId ||
          j.edgeIds.some((eid) => focus.highlightedEdges.has(eid));
        const isDimmed =
          !isHl &&
          j.edgeIds.length > 0 &&
          j.edgeIds.every((eid) => focus.dimmedEdges.has(eid));
        el.classList.toggle("is-highlighted", isHl);
        el.classList.toggle("is-dimmed", isDimmed);
      });
    els.diagramNodesLayer
      .querySelectorAll<HTMLElement>(".diagram-node")
      .forEach((el) => {
        const name = el.getAttribute("data-table") ?? "";
        el.classList.toggle(
          "is-selected",
          state.diagram.selectedTable === name
        );
        el.classList.toggle(
          "is-highlighted",
          focus.highlightedNodes.has(name)
        );
        el.classList.toggle("is-dimmed", focus.dimmedNodes.has(name));
      });
    els.diagramNodesLayer
      .querySelectorAll<HTMLElement>(".diagram-col-row")
      .forEach((el) => {
        const key = el.getAttribute("data-col-key") ?? "";
        const isStrong = focus.highlightedCols.has(key);
        el.classList.toggle("is-highlighted", isStrong);
        el.classList.toggle(
          "is-highlighted-soft",
          !isStrong && focus.softHighlightedCols.has(key)
        );
      });
  }

  function sizeSvgLayer(): void {
    let maxX = 400;
    let maxY = 300;
    for (const n of nodes) {
      maxX = Math.max(maxX, n.x + n.width + 64);
      maxY = Math.max(maxY, n.y + n.height + 64);
    }
    for (const g of groups) {
      maxX = Math.max(maxX, g.x + g.width + 64);
      maxY = Math.max(maxY, g.y + g.height + 64);
    }
    for (const e of edges) {
      for (const pt of e.points) {
        maxX = Math.max(maxX, pt.x + 64);
        maxY = Math.max(maxY, pt.y + 64);
      }
    }
    const w = Math.ceil(maxX);
    const h = Math.ceil(maxY);
    els.diagramEdgesSvg.setAttribute("width", String(w));
    els.diagramEdgesSvg.setAttribute("height", String(h));
    els.diagramEdgesSvg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  }

  function renderRelationTooltipSection(rel: DiagramRelation): string {
    const cardLabel = rel.cardinality === "one-to-one" ? "1 : 1" : "N : 1";
    const sourceBadge =
      rel.source === "inferred"
        ? `<span class="diagram-tt-badge is-inferred">Inferred</span>`
        : `<span class="diagram-tt-badge is-fk">Foreign Key</span>`;
    const mapping = rel.fromColumns
      .map((fc, i) => `${fc} → ${rel.toColumns[i] ?? fc}`)
      .join(", ");
    return (
      `<div class="diagram-tt-section">` +
      `<div class="diagram-tt-title">${esc(rel.fromTable)} → ${esc(rel.toTable)}</div>` +
      `<div class="diagram-tt-meta">${sourceBadge}<span class="diagram-tt-badge">${cardLabel}</span></div>` +
      `<div class="diagram-tt-code">${esc(mapping)}</div>` +
      (rel.constraintName
        ? `<div class="diagram-tt-sub">${esc(rel.constraintName)}</div>`
        : "") +
      `</div>`
    );
  }

  function renderMultiRelationTooltipHtml(
    rels: readonly DiagramRelation[],
    hint: string
  ): string {
    const header =
      rels.length > 1
        ? `<div class="diagram-tt-multi-header">${rels.length} overlapping links</div>`
        : "";
    return (
      header +
      rels.map((r) => renderRelationTooltipSection(r)).join("") +
      `<div class="diagram-tt-hint">${esc(hint)}</div>`
    );
  }

  function getDiagramPointFromClient(
    clientX: number,
    clientY: number
  ): DiagramPoint {
    const vpRect = els.diagramViewport.getBoundingClientRect();
    return {
      x: (clientX - vpRect.left - panX) / zoom,
      y: (clientY - vpRect.top - panY) / zoom,
    };
  }

  function resolveOverlappingEdges(
    fallbackEdge: RoutedDiagramEdge,
    ev: PointerEvent | MouseEvent
  ): RoutedDiagramEdge[] {
    const pt = getDiagramPointFromClient(ev.clientX, ev.clientY);
    const tol = Math.max(4, 6 / zoom);
    const hits = findEdgesAtPoint(edges, pt, tol);
    if (hits.length === 0) return [fallbackEdge];
    if (!hits.some((h) => h.relation.id === fallbackEdge.relation.id)) {
      return [fallbackEdge, ...hits];
    }
    return hits;
  }

  function openRelationsMenu(
    memberRels: readonly DiagramRelation[],
    pos: { x: number; y: number }
  ): void {
    hideTooltip();
    if (memberRels.length === 0) return;

    const buildMenu = (menu: HTMLElement) => {
      for (const rel of memberRels) {
        const colPair = rel.fromColumns
          .map((fc, i) => `${fc} = ${rel.toColumns[i] ?? fc}`)
          .join(", ");
        const suffix = rel.source === "inferred" ? " (inferred)" : "";
        const label = `JOIN ${rel.fromTable} → ${rel.toTable} (${colPair})${suffix}`;
        const item = document.createElement("button");
        item.type = "button";
        item.className = "dropdown-item";
        item.textContent = label;
        item.title = rel.constraintName
          ? `${rel.constraintName} — open JOIN in SQL`
          : `Open JOIN in SQL`;
        item.addEventListener("mouseenter", () => {
          hoveredJunctionId = null;
          hoveredEdgeIds = new Set([rel.id]);
          applyHighlightClasses();
        });
        item.addEventListener("click", (ev) => {
          ev.stopPropagation();
          ui?.closeContextMenu();
          if (!ui) menu.remove();
          hoveredEdgeIds.clear();
          hoveredJunctionId = null;
          applyHighlightClasses();
          const sql = buildJoinSqlForRelation(
            rel,
            state.schemaTables,
            state.engineState.sqlDialect
          );
          onOpenJoinSql(sql);
        });
        menu.appendChild(item);
      }
      menu.addEventListener("mouseleave", () => {
        if (hoveredEdgeIds.size > 0 || hoveredJunctionId !== null) {
          hoveredEdgeIds.clear();
          hoveredJunctionId = null;
          applyHighlightClasses();
        }
      });
    };

    if (ui) {
      ui.closeContextMenu();
      const menu = document.createElement("div");
      menu.className = "context-menu";
      buildMenu(menu);
      ui.mountContextMenu(menu, pos, true);
    } else {
      const menu = document.createElement("div");
      menu.className = "context-menu";
      menu.style.left = `${pos.x}px`;
      menu.style.top = `${pos.y}px`;
      buildMenu(menu);
      document.body.appendChild(menu);
    }
  }

  function openJunctionMenu(
    junction: DiagramJunction,
    pos: { x: number; y: number }
  ): void {
    const memberRels = junction.edgeIds
      .map((eid) => edgeById.get(eid)?.relation)
      .filter((r): r is DiagramRelation => Boolean(r));
    openRelationsMenu(memberRels, pos);
  }

  function renderEdges(): void {
    sizeSvgLayer();
    const focus = computeFocusSets();
    els.diagramEdgesSvg.innerHTML = renderInlineEdgeSvgContent(
      edges,
      groups,
      junctions,
      focus.highlightedEdges,
      focus.dimmedEdges
    );

    els.diagramEdgesSvg
      .querySelectorAll<SVGGElement>(".diagram-edge")
      .forEach((edgeEl) => {
        const id = edgeEl.getAttribute("data-edge-id") ?? "";
        const edge = edgeById.get(id);
        if (!edge) return;
        const rel = edge.relation;

        const updateEdgeHover = (ev: PointerEvent) => {
          const hitEdges = resolveOverlappingEdges(edge, ev);
          const nextIds = new Set(hitEdges.map((e) => e.relation.id));
          const sameSet =
            nextIds.size === hoveredEdgeIds.size &&
            Array.from(nextIds).every((hid) => hoveredEdgeIds.has(hid));
          if (sameSet) {
            positionTooltip(ev.clientX, ev.clientY);
            return;
          }
          hoveredEdgeIds = nextIds;
          applyHighlightClasses();
          const rels = hitEdges.map((e) => e.relation);
          const hint =
            rels.length > 1
              ? "Click to pick a JOIN"
              : "Click to open JOIN in SQL";
          showTooltipHtml(
            renderMultiRelationTooltipHtml(rels, hint),
            ev.clientX,
            ev.clientY
          );
        };

        edgeEl.addEventListener("pointerenter", updateEdgeHover);
        edgeEl.addEventListener("pointermove", updateEdgeHover);
        edgeEl.addEventListener("pointerleave", () => {
          hoveredEdgeIds.clear();
          applyHighlightClasses();
          hideTooltip();
        });
        edgeEl.addEventListener("click", (ev) => {
          ev.stopPropagation();
          hideTooltip();
          const hitEdges = resolveOverlappingEdges(edge, ev);
          if (hitEdges.length > 1) {
            openRelationsMenu(
              hitEdges.map((e) => e.relation),
              { x: ev.clientX, y: ev.clientY }
            );
            return;
          }
          const sql = buildJoinSqlForRelation(
            rel,
            state.schemaTables,
            state.engineState.sqlDialect
          );
          onOpenJoinSql(sql);
        });
      });

    els.diagramEdgesSvg
      .querySelectorAll<SVGGElement>(".diagram-junction")
      .forEach((jEl) => {
        const jId = jEl.getAttribute("data-junction-id") ?? "";
        const junction = junctions.find((item) => item.id === jId);
        if (!junction) return;

        jEl.addEventListener("pointerenter", (ev) => {
          hoveredJunctionId = junction.id;
          applyHighlightClasses();
          const memberRels = junction.edgeIds
            .map((eid) => edgeById.get(eid)?.relation)
            .filter((r): r is DiagramRelation => Boolean(r));
          showTooltipHtml(
            renderMultiRelationTooltipHtml(
              memberRels,
              "Click to pick a JOIN"
            ),
            ev.clientX,
            ev.clientY
          );
        });
        jEl.addEventListener("pointermove", (ev) => {
          positionTooltip(ev.clientX, ev.clientY);
        });
        jEl.addEventListener("pointerleave", () => {
          if (hoveredJunctionId === junction.id) hoveredJunctionId = null;
          applyHighlightClasses();
          hideTooltip();
        });
        jEl.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openJunctionMenu(junction, { x: ev.clientX, y: ev.clientY });
        });
      });
  }

  function renderNodes(): void {
    els.diagramNodesLayer.replaceChildren();
    cardByName.clear();
    for (const n of nodes) {
      const t = n.table;
      const card = document.createElement("div");
      card.className = "diagram-node";
      card.setAttribute("data-table", t.name);
      card.style.left = `${n.x.toFixed(1)}px`;
      card.style.top = `${n.y.toFixed(1)}px`;
      card.style.width = `${n.width}px`;
      cardByName.set(t.name, card);

      const header = document.createElement("div");
      header.className = "diagram-node-header";
      if (t.kind === "view") header.classList.add("is-view");

      const titleWrap = document.createElement("div");
      titleWrap.className = "diagram-node-title-wrap";
      const titleSpan = document.createElement("span");
      titleSpan.className = "diagram-node-title";
      titleSpan.textContent = t.name;
      titleWrap.appendChild(titleSpan);
      if (t.comment) {
        const iconHolder = document.createElement("span");
        iconHolder.className = "diagram-comment-holder";
        iconHolder.innerHTML = COMMENT_ICON_SVG;
        titleWrap.appendChild(iconHolder);
      }

      const metaWrap = document.createElement("div");
      metaWrap.className = "diagram-node-header-meta";
      if (t.rowCount >= 0) {
        const rc = document.createElement("span");
        rc.className = "diagram-node-rows";
        rc.textContent = `${t.rowCountEstimated ? "~" : ""}${formatNumber(t.rowCount)}`;
        metaWrap.appendChild(rc);
      }
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "diagram-open-table-btn";
      openBtn.title = `Open ${t.name} in Table view`;
      openBtn.setAttribute("aria-label", `Open ${t.name} in Table view`);
      openBtn.innerHTML = OPEN_TABLE_ICON_SVG;
      openBtn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        hideTooltip();
        onOpenTable(t.name);
      });
      metaWrap.appendChild(openBtn);

      header.appendChild(titleWrap);
      header.appendChild(metaWrap);

      header.addEventListener("pointerenter", (ev) => {
        if (panDrag || nodeDrag) return;
        hoveredTableName = t.name;
        applyHighlightClasses();
        const kindLabel = t.kind === "view" ? "VIEW" : "TABLE";
        const rowInfo =
          t.rowCount >= 0
            ? ` · ${t.rowCountEstimated ? "~" : ""}${t.rowCount.toLocaleString()} rows`
            : "";
        const html =
          `<div class="diagram-tt-title">${esc(t.name)}</div>` +
          `<div class="diagram-tt-meta"><span class="diagram-tt-badge">${kindLabel}</span>` +
          (t.schema ? `<span class="diagram-tt-sub-inline">${esc(t.schema)}${rowInfo}</span>` : `<span class="diagram-tt-sub-inline">${rowInfo.replace(/^ · /, "")}</span>`) +
          `</div>` +
          (t.comment
            ? `<div class="diagram-tt-comment">${esc(t.comment)}</div>`
            : "") +
          `<div class="diagram-tt-hint">Click to isolate · Double-click to open table</div>`;
        showTooltipHtml(html, ev.clientX, ev.clientY);
      });
      header.addEventListener("pointermove", (ev) => {
        if (panDrag || nodeDrag) return;
        positionTooltip(ev.clientX, ev.clientY);
      });
      header.addEventListener("pointerleave", () => {
        if (hoveredTableName === t.name) {
          hoveredTableName = null;
          applyHighlightClasses();
        }
        hideTooltip();
      });

      header.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        if (hoveredTableName !== null) {
          hoveredTableName = null;
          applyHighlightClasses();
        }
        nodeDrag = {
          tableName: t.name,
          startX: ev.clientX,
          startY: ev.clientY,
          origX: n.x,
          origY: n.y,
          moved: false,
        };
        card.classList.add("is-dragging");
        hideTooltip();
      });

      header.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        hideTooltip();
        onOpenTable(t.name);
      });

      card.appendChild(header);

      const colsWrap = document.createElement("div");
      colsWrap.className = "diagram-node-cols";
      for (const col of n.visibleColumns) {
        const row = document.createElement("div");
        row.className = "diagram-col-row";
        row.setAttribute("data-col-key", `${t.name}\0${col.name}`);

        const badgesWrap = document.createElement("span");
        badgesWrap.className = "diagram-col-badges";
        if (col.isPrimaryKey) {
          const b = document.createElement("span");
          b.className = "diagram-key-badge is-pk";
          b.textContent = "PK";
          badgesWrap.appendChild(b);
        } else if (col.isForeignKey) {
          const b = document.createElement("span");
          b.className = "diagram-key-badge is-fk";
          b.textContent = "FK";
          badgesWrap.appendChild(b);
        } else if (col.isUnique) {
          const b = document.createElement("span");
          b.className = "diagram-key-badge is-uq";
          b.textContent = "UQ";
          badgesWrap.appendChild(b);
        }

        const nameSpan = document.createElement("span");
        nameSpan.className = "diagram-col-name";
        nameSpan.textContent = col.name;

        const typeFamily = getColumnTypeFamily(col.type);
        const rightWrap = document.createElement("span");
        rightWrap.className = `diagram-col-right col-type-${typeFamily}`;
        if (col.comment) {
          const cIcon = document.createElement("span");
          cIcon.className = "diagram-comment-holder";
          cIcon.innerHTML = COMMENT_ICON_SVG;
          rightWrap.appendChild(cIcon);
        }
        const typeSpan = document.createElement("span");
        typeSpan.className = "diagram-col-type";
        typeSpan.textContent = col.type.toLowerCase();
        rightWrap.appendChild(typeSpan);
        const typeDot = document.createElement("span");
        typeDot.className = "col-type-dot";
        typeDot.setAttribute("aria-hidden", "true");
        rightWrap.appendChild(typeDot);

        row.appendChild(badgesWrap);
        row.appendChild(nameSpan);
        row.appendChild(rightWrap);

        row.addEventListener("pointerenter", (ev) => {
          if (panDrag || nodeDrag) return;
          hoveredColKey = `${t.name}\0${col.name}`;
          applyHighlightClasses();
          const badges: string[] = [];
          if (col.isPrimaryKey) {
            badges.push(`<span class="diagram-tt-badge is-pk">PRIMARY KEY</span>`);
          }
          if (col.isForeignKey) {
            badges.push(`<span class="diagram-tt-badge is-fk">FOREIGN KEY</span>`);
          }
          if (col.isUnique) {
            badges.push(`<span class="diagram-tt-badge is-uq">UNIQUE</span>`);
          }
          if (col.nullable === false && !col.isPrimaryKey) {
            badges.push(`<span class="diagram-tt-badge">NOT NULL</span>`);
          }
          const linked = edges
            .filter(
              (e) =>
                (e.relation.fromTable === t.name &&
                  e.relation.fromColumns.includes(col.name)) ||
                (e.relation.toTable === t.name &&
                  e.relation.toColumns.includes(col.name))
            )
            .map((e) => {
              const r = e.relation;
              const isOut = r.fromTable === t.name && r.fromColumns.includes(col.name);
              const idx = isOut
                ? r.fromColumns.indexOf(col.name)
                : r.toColumns.indexOf(col.name);
              const peerCol = isOut
                ? (r.toColumns[idx] ?? r.toColumns[0] ?? col.name)
                : (r.fromColumns[idx] ?? r.fromColumns[0] ?? col.name);
              const peer = isOut
                ? `→ ${r.toTable}.${peerCol}`
                : `← ${r.fromTable}.${peerCol}`;
              return `${peer}${r.source === "inferred" ? " (inferred)" : ""}`;
            });
          const html =
            `<div class="diagram-tt-title">${esc(t.name)}.${esc(col.name)}</div>` +
            `<div class="diagram-tt-meta"><span class="diagram-tt-type">${esc(col.type)}</span>${badges.join("")}</div>` +
            (linked.length > 0
              ? `<div class="diagram-tt-code">${linked.map(esc).join("<br>")}</div>`
              : "") +
            (col.comment
              ? `<div class="diagram-tt-comment">${esc(col.comment)}</div>`
              : "");
          showTooltipHtml(html, ev.clientX, ev.clientY);
        });
        row.addEventListener("pointermove", (ev) => {
          if (panDrag || nodeDrag) return;
          positionTooltip(ev.clientX, ev.clientY);
        });
        row.addEventListener("pointerleave", () => {
          if (hoveredColKey === `${t.name}\0${col.name}`) hoveredColKey = null;
          applyHighlightClasses();
          hideTooltip();
        });

        colsWrap.appendChild(row);
      }
      card.appendChild(colsWrap);

      if (n.hiddenColumnCount > 0 || n.canCollapse) {
        const footer = document.createElement("button");
        footer.type = "button";
        footer.className = "diagram-node-footer is-clickable";
        if (n.hiddenColumnCount > 0) {
          footer.textContent = `+${n.hiddenColumnCount} more column${n.hiddenColumnCount === 1 ? "" : "s"}`;
          footer.title = `Show all ${t.columns.length} columns of ${t.name}`;
        } else {
          footer.textContent = "Show fewer columns";
          footer.title = `Collapse extra columns of ${t.name}`;
        }
        footer.addEventListener("pointerdown", (ev) => ev.stopPropagation());
        footer.addEventListener("click", (ev) => {
          ev.stopPropagation();
          hideTooltip();
          if (expandedTables.has(t.name)) {
            expandedTables.delete(t.name);
          } else {
            expandedTables.add(t.name);
          }
          void runLayout(false);
        });
        card.appendChild(footer);
      }

      card.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (consumeSuppressedClick()) return;
        selectedColumn = null;
        state.diagram.selectedTable =
          state.diagram.selectedTable === t.name ? null : t.name;
        syncToolbarButtons();
        applyHighlightClasses();
        onSelectionChanged?.();
      });

      els.diagramNodesLayer.appendChild(card);
    }
    applyHighlightClasses();
  }

  function updateConnectedEdgesForNode(tableName: string): void {
    const dir = state.diagram.direction;
    let changed = false;
    for (const edge of edges) {
      const r = edge.relation;
      if (r.fromTable !== tableName && r.toTable !== tableName) continue;
      const srcNode = nodeByName.get(r.fromTable);
      const dstNode = nodeByName.get(r.toTable);
      if (!srcNode || !dstNode) continue;

      const srcIdx = Math.max(
        0,
        srcNode.visibleColumns.findIndex((c) => c.name === r.fromColumns[0])
      );
      const dstIdx = Math.max(
        0,
        dstNode.visibleColumns.findIndex((c) => c.name === r.toColumns[0])
      );
      let srcPt: DiagramPoint;
      let dstPt: DiagramPoint;
      if (dir === "DOWN") {
        const goingDown = dstNode.y >= srcNode.y;
        srcPt = {
          x: srcNode.x + srcNode.width / 2,
          y: goingDown ? srcNode.y + srcNode.height : srcNode.y,
        };
        dstPt = {
          x: dstNode.x + dstNode.width / 2,
          y: goingDown ? dstNode.y : dstNode.y + dstNode.height,
        };
      } else {
        const goingRight = dstNode.x >= srcNode.x;
        srcPt = {
          x: goingRight ? srcNode.x + srcNode.width : srcNode.x,
          y: srcNode.y + getColumnPortY(srcIdx),
        };
        dstPt = {
          x: goingRight ? dstNode.x : dstNode.x + dstNode.width,
          y: dstNode.y + getColumnPortY(dstIdx),
        };
      }
      const routed = computeOrthogonalFallbackEdge(srcPt, dstPt, dir);
      edge.points = routed.points;
      edge.sourceSide = routed.sourceSide;
      edge.targetSide = routed.targetSide;
      edge.manual = true;
      changed = true;
    }
    if (changed) {
      junctions = collectDiagramJunctions(edges, rawJunctionPoints);
      renderEdges();
    }
  }

  function fitToViewport(): void {
    if (nodes.length === 0) return;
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
    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const vpW = els.diagramViewport.clientWidth || 800;
    const vpH = els.diagramViewport.clientHeight || 500;
    const pad = 40;
    const scaleX = (vpW - pad * 2) / contentW;
    const scaleY = (vpH - pad * 2) / contentH;
    zoom = Math.max(MIN_ZOOM, Math.min(1.15, Math.min(scaleX, scaleY)));
    panX = (vpW - contentW * zoom) / 2 - minX * zoom;
    panY = (vpH - contentH * zoom) / 2 - minY * zoom;
    applyTransform();
  }

  function zoomAt(factor: number, clientX?: number, clientY?: number): void {
    const vpRect = els.diagramViewport.getBoundingClientRect();
    const cx =
      clientX !== undefined
        ? clientX - vpRect.left
        : (els.diagramViewport.clientWidth || 800) / 2;
    const cy =
      clientY !== undefined
        ? clientY - vpRect.top
        : (els.diagramViewport.clientHeight || 500) / 2;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
    const ratio = nextZoom / zoom;
    panX = cx - (cx - panX) * ratio;
    panY = cy - (cy - panY) * ratio;
    zoom = nextZoom;
    applyTransform();
  }

  async function runLayout(fitAfter = true): Promise<void> {
    const data = state.diagram.data;
    if (!data || data.tables.length === 0) {
      nodes = [];
      edges = [];
      groups = [];
      nodeByName.clear();
      els.diagramEdgesSvg.innerHTML = "";
      els.diagramNodesLayer.replaceChildren();
      showStatus(
        state.diagram.error ??
          (state.diagram.loading ? "Loading schema diagram…" : "No tables found.")
      );
      syncToolbarButtons();
      return;
    }

    const myGen = ++layoutGen;
    const built = buildElkGraph(data, {
      direction: state.diagram.direction,
      keysOnly: state.diagram.keysOnly,
      showViews: state.diagram.showViews,
      showInferred: state.diagram.showInferred,
      expandedTables,
      schemaFilter: state.diagram.schemaFilter,
      isolatedTable: state.diagram.isolatedTable,
    });

    const src = els.diagramPanel.getAttribute("data-diagram-src") ?? "";
    const nonce = els.diagramPanel.getAttribute("data-csp-nonce") ?? "";
    let laidOut: ElkNode | null = null;
    if (src) {
      showStatus("Computing layout…");
      const loaded = await loadElkScript(src, nonce);
      if (myGen !== layoutGen) return;
      if (loaded && typeof window.__dripviewLayoutDiagram === "function") {
        try {
          laidOut = await window.__dripviewLayoutDiagram(built.elkGraph);
        } catch {
          laidOut = null;
        }
      }
      if (myGen !== layoutGen) return;
    }

    const result = laidOut
      ? extractLayoutResult(laidOut, built)
      : buildFallbackGridLayout(built);
    nodes = result.nodes;
    edges = result.edges;
    groups = result.groups;
    junctions = result.junctions;
    rawJunctionPoints = result.rawJunctionPoints;
    nodeByName = new Map(nodes.map((n) => [n.table.name, n]));
    edgeById = new Map(edges.map((e) => [e.relation.id, e]));

    needsLayout = false;
    showStatus(null);
    renderNodes();
    renderEdges();
    syncToolbarButtons();
    if (pendingFocus) {
      const pf = pendingFocus;
      pendingFocus = null;
      const targetNode = nodeByName.get(pf.table);
      if (targetNode) {
        if (fitAfter) {
          fitToViewport();
        }
        centerOnNode(targetNode);
        applyHighlightClasses();
        onSelectionChanged?.();
        return;
      }
    }
    if (fitAfter) {
      fitToViewport();
    }
  }

  function centerOnNode(node: PositionedDiagramNode): void {
    const vpW = els.diagramViewport.clientWidth || 800;
    const vpH = els.diagramViewport.clientHeight || 500;
    panX = vpW / 2 - (node.x + node.width / 2) * zoom;
    panY = vpH / 2 - (node.y + node.height / 2) * zoom;
    applyTransform();
  }

  function focusTargetEntry(tableName: string, colName?: string): void {
    hoveredEdgeIds.clear();
    hoveredJunctionId = null;
    hoveredTableName = null;
    hoveredColKey = null;
    state.diagram.selectedTable = tableName;
    selectedColumn = colName ? `${tableName}\0${colName}` : null;
    const node = nodeByName.get(tableName);
    if (node) {
      if (colName && !node.visibleColumns.some((c) => c.name === colName)) {
        expandedTables.add(tableName);
        pendingFocus = { table: tableName, column: colName };
        syncToolbarButtons();
        onSelectionChanged?.();
        void runLayout(false);
        return;
      }
      pendingFocus = null;
      centerOnNode(node);
      syncToolbarButtons();
      applyHighlightClasses();
      onSelectionChanged?.();
      return;
    }
    pendingFocus = colName
      ? { table: tableName, column: colName }
      : { table: tableName };
    if (state.diagram.data && !state.diagram.dirty) {
      const targetMeta = state.diagram.data.tables.find(
        (t) => t.name === tableName
      );
      if (targetMeta) {
        let needsRelayout = false;
        let fitAfter = false;
        if (!state.diagram.showViews && targetMeta.kind === "view") {
          state.diagram.showViews = true;
          state.diagram.showViewsUserSet = true;
          needsRelayout = true;
        }
        if (
          state.diagram.schemaFilter &&
          computeSchemaGroupKey(targetMeta) !== state.diagram.schemaFilter
        ) {
          state.diagram.schemaFilter = null;
          needsRelayout = true;
          fitAfter = true;
        }
        if (state.diagram.isolatedTable) {
          state.diagram.isolatedTable = null;
          needsRelayout = true;
          fitAfter = true;
        }
        if (colName && !expandedTables.has(tableName)) {
          expandedTables.add(tableName);
          needsRelayout = true;
        }
        if (needsRelayout) {
          syncToolbarButtons();
          onSelectionChanged?.();
          void runLayout(fitAfter);
          return;
        }
      }
    }
    syncToolbarButtons();
    applyHighlightClasses();
    onSelectionChanged?.();
    if (!state.diagram.data || state.diagram.dirty) {
      ensureDiagramLoaded();
    }
  }

  function focusTable(tableName: string): void {
    focusTargetEntry(tableName);
  }

  function focusColumn(tableName: string, colName: string): void {
    focusTargetEntry(tableName, colName);
  }

  function ensureDiagramLoaded(): void {
    syncToolbarButtons();
    if (state.diagram.loading) {
      showStatus("Loading schema metadata…");
      return;
    }
    if (state.diagram.data && !state.diagram.dirty) {
      if (nodes.length === 0 || needsLayout) {
        void runLayout(true);
      } else {
        showStatus(null);
        applyHighlightClasses();
      }
      return;
    }
    state.diagram.loading = true;
    state.diagram.error = null;
    state.diagram.dirty = false;
    showStatus("Loading schema metadata…");
    syncToolbarButtons();
    bridge.postMessage({ type: "getDiagramSchema" });
  }

  function handleDiagramSchema(msg: DiagramSchemaMsg): void {
    state.diagram.loading = false;
    if (msg.error || !msg.diagram) {
      state.diagram.data = null;
      state.diagram.error = msg.error ?? "Failed to load schema diagram.";
      nodes = [];
      edges = [];
      groups = [];
      nodeByName.clear();
      els.diagramEdgesSvg.innerHTML = "";
      els.diagramNodesLayer.replaceChildren();
      showStatus(state.diagram.error);
      syncToolbarButtons();
      return;
    }

    state.diagram.data = msg.diagram;
    state.diagram.error = null;
    state.diagram.dirty = false;
    needsLayout = true;
    expandedTables.clear();
    state.diagram.schemaFilter = null;
    state.diagram.isolatedTable = null;
    if (!state.diagram.showViewsUserSet) {
      const viewCount = msg.diagram.tables.filter((t) => t.kind === "view").length;
      const tableCount = msg.diagram.tables.length - viewCount;
      state.diagram.showViews = !(
        viewCount > 0 &&
        tableCount > 0 &&
        msg.diagram.tables.length >= 10
      );
    }
    if (!state.diagram.showInferredUserSet) {
      state.diagram.showInferred =
        !msg.diagram.hasExplicitForeignKeys && msg.diagram.inferredCount > 0;
    }
    syncToolbarButtons();
    if (state.activeView === "diagram") {
      void runLayout(true);
    } else {
      showStatus(null);
    }
  }

  function markDirty(): void {
    state.diagram.dirty = true;
    state.diagram.loading = false;
    needsLayout = true;
    if (state.activeView === "diagram") {
      ensureDiagramLoaded();
    }
  }

  function clearSelection(): void {
    hoveredEdgeIds.clear();
    hoveredJunctionId = null;
    hoveredTableName = null;
    hoveredColKey = null;
    if (state.diagram.selectedTable || selectedColumn) {
      state.diagram.selectedTable = null;
      selectedColumn = null;
      pendingFocus = null;
      syncToolbarButtons();
      onSelectionChanged?.();
    }
    applyHighlightClasses();
    hideTooltip();
  }

  function reset(): void {
    layoutGen++;
    needsLayout = false;
    nodes = [];
    edges = [];
    groups = [];
    junctions = [];
    rawJunctionPoints = [];
    nodeByName.clear();
    edgeById.clear();
    cardByName.clear();
    expandedTables.clear();
    state.diagram.selectedTable = null;
    state.diagram.schemaFilter = null;
    state.diagram.isolatedTable = null;
    selectedColumn = null;
    pendingFocus = null;
    hoveredEdgeIds.clear();
    hoveredJunctionId = null;
    hoveredTableName = null;
    hoveredColKey = null;
    suppressNextClick = false;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    filterText = "";
    els.diagramFilterInput.value = "";
    els.diagramEdgesSvg.innerHTML = "";
    els.diagramNodesLayer.replaceChildren();
    showStatus(null);
    hideTooltip();
    state.diagram.loading = false;
    state.diagram.data = null;
    state.diagram.error = null;
    state.diagram.dirty = true;
    state.diagram.showViews = true;
    state.diagram.showViewsUserSet = false;
    state.diagram.showInferred = false;
    state.diagram.showInferredUserSet = false;
    syncToolbarButtons();
    onSelectionChanged?.();
  }

  // ─── Event listeners ───

  els.diagramViewport.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    if (
      (ev.target as HTMLElement | null)?.closest(
        ".diagram-node, .diagram-edge, .diagram-junction"
      )
    ) {
      return;
    }
    panDrag = {
      startX: ev.clientX,
      startY: ev.clientY,
      origPanX: panX,
      origPanY: panY,
      moved: false,
    };
    hoveredEdgeIds.clear();
    hoveredJunctionId = null;
    applyHighlightClasses();
    els.diagramViewport.classList.add("is-panning");
    hideTooltip();
  });

  window.addEventListener("pointermove", (ev) => {
    if (panDrag) {
      if (
        Math.abs(ev.clientX - panDrag.startX) > 3 ||
        Math.abs(ev.clientY - panDrag.startY) > 3
      ) {
        panDrag.moved = true;
      }
      panX = panDrag.origPanX + (ev.clientX - panDrag.startX);
      panY = panDrag.origPanY + (ev.clientY - panDrag.startY);
      applyTransform();
      return;
    }
    if (nodeDrag) {
      const dx = (ev.clientX - nodeDrag.startX) / zoom;
      const dy = (ev.clientY - nodeDrag.startY) / zoom;
      if (Math.abs(ev.clientX - nodeDrag.startX) > 3 || Math.abs(ev.clientY - nodeDrag.startY) > 3) {
        nodeDrag.moved = true;
      }
      const node = nodeByName.get(nodeDrag.tableName);
      if (node && nodeDrag.moved) {
        node.x = nodeDrag.origX + dx;
        node.y = nodeDrag.origY + dy;
        const card = cardByName.get(nodeDrag.tableName);
        if (card) {
          card.style.left = `${node.x.toFixed(1)}px`;
          card.style.top = `${node.y.toFixed(1)}px`;
        }
        updateConnectedEdgesForNode(nodeDrag.tableName);
      }
    }
  });

  window.addEventListener("pointerup", () => {
    if (panDrag) {
      if (panDrag.moved) scheduleSuppressClick();
      panDrag = null;
      els.diagramViewport.classList.remove("is-panning");
    }
    if (nodeDrag) {
      const draggedName = nodeDrag.tableName;
      if (nodeDrag.moved) scheduleSuppressClick();
      nodeDrag = null;
      cardByName.get(draggedName)?.classList.remove("is-dragging");
    }
  });

  els.diagramViewport.addEventListener("click", (ev) => {
    if (consumeSuppressedClick()) return;
    if ((ev.target as HTMLElement | null)?.closest(".diagram-node, .diagram-edge, .diagram-junction")) {
      return;
    }
    clearSelection();
  });

  els.diagramViewport.addEventListener("keydown", (ev) => {
    if (state.activeView !== "diagram") return;
    if (ev.target !== els.diagramViewport) return;
    if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      zoomAt(1.2);
    } else if (ev.key === "-") {
      ev.preventDefault();
      zoomAt(1 / 1.2);
    } else if (ev.key === "0") {
      ev.preventDefault();
      fitToViewport();
    }
  });

  els.diagramViewport.addEventListener("dblclick", (ev) => {
    if ((ev.target as HTMLElement | null)?.closest(".diagram-node, .diagram-edge")) {
      return;
    }
    fitToViewport();
  });

  els.diagramViewport.addEventListener(
    "wheel",
    (ev) => {
      if (state.activeView !== "diagram") return;
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAt(factor, ev.clientX, ev.clientY);
    },
    { passive: false }
  );

  els.diagramFilterInput.addEventListener("input", () => {
    filterText = els.diagramFilterInput.value;
    applyHighlightClasses();
  });

  els.diagramFilterInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (filterText) {
        ev.preventDefault();
        filterText = "";
        els.diagramFilterInput.value = "";
        applyHighlightClasses();
      }
      return;
    }
    if (ev.key !== "Enter") return;
    const needle = filterText.trim().toLowerCase();
    if (!needle) return;
    const matches = nodes.filter(
      (n) =>
        n.table.name.toLowerCase().includes(needle) ||
        n.table.columns.some((c) => c.name.toLowerCase().includes(needle))
    );
    if (matches.length === 0) return;
    const curIdx = matches.findIndex(
      (n) => n.table.name === state.diagram.selectedTable
    );
    const match = matches[(curIdx + 1) % matches.length];
    selectedColumn = null;
    state.diagram.selectedTable = match.table.name;
    centerOnNode(match);
    syncToolbarButtons();
    applyHighlightClasses();
    onSelectionChanged?.();
  });

  els.diagramSchemaSelect.addEventListener("change", () => {
    const val = els.diagramSchemaSelect.value || null;
    state.diagram.schemaFilter = val;
    if (
      val &&
      state.diagram.isolatedTable &&
      state.diagram.data &&
      !state.diagram.data.tables.some(
        (t) =>
          t.name === state.diagram.isolatedTable &&
          computeSchemaGroupKey(t) === val
      )
    ) {
      state.diagram.isolatedTable = null;
    }
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramIsolateBtn.addEventListener("click", () => {
    if (state.diagram.isolatedTable) {
      state.diagram.isolatedTable = null;
    } else if (state.diagram.selectedTable) {
      state.diagram.isolatedTable = state.diagram.selectedTable;
    } else {
      return;
    }
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramDirectionSelect.addEventListener("change", () => {
    state.diagram.direction =
      els.diagramDirectionSelect.value === "DOWN" ? "DOWN" : "RIGHT";
    void runLayout(true);
  });

  els.diagramKeysOnlyBtn.addEventListener("click", () => {
    state.diagram.keysOnly = !state.diagram.keysOnly;
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramViewsBtn.addEventListener("click", () => {
    state.diagram.showViews = !state.diagram.showViews;
    state.diagram.showViewsUserSet = true;
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramInferredBtn.addEventListener("click", () => {
    state.diagram.showInferred = !state.diagram.showInferred;
    state.diagram.showInferredUserSet = true;
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramZoomInBtn.addEventListener("click", () => zoomAt(1.2));
  els.diagramZoomOutBtn.addEventListener("click", () => zoomAt(1 / 1.2));
  els.diagramFitBtn.addEventListener("click", fitToViewport);
  els.diagramResetLayoutBtn.addEventListener("click", () => {
    expandedTables.clear();
    state.diagram.schemaFilter = null;
    state.diagram.isolatedTable = null;
    syncToolbarButtons();
    void runLayout(true);
  });

  els.diagramExportSvgBtn.addEventListener("click", () => {
    const svg = serializeExportDiagramSvg(
      nodes,
      edges,
      groups,
      els.diagramViewport,
      state.settings.semanticTypeColoring,
      junctions
    );
    if (!svg) return;
    const dataUrl = `data:image/svg+xml;base64,${encodeUtf8Base64(svg)}`;
    const prefix = sanitizeFileSegment(
      document.title.replace(/^DripView:\s*/i, "") || "schema"
    );
    bridge.postMessage({
      type: "saveImage",
      fileName: `${prefix || "schema"}-diagram.svg`,
      dataUrl,
    });
  });

  return {
    ensureDiagramLoaded,
    handleDiagramSchema,
    focusTable,
    focusColumn,
    markDirty,
    clearSelection,
    reset,
  };
}
