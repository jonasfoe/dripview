import type { ElkExtendedEdge, ElkNode, ElkPort } from "elkjs/lib/elk-api";
import type {
  DiagramColumnMeta,
  DiagramRelation,
  DiagramSchemaData,
  DiagramTableNode,
} from "../shared/types";
import {
  DIAGRAM_FOOTER_H,
  DIAGRAM_HEADER_H,
  DIAGRAM_MAX_WIDTH,
  DIAGRAM_MIN_WIDTH,
  DIAGRAM_PAD_BOTTOM,
  DIAGRAM_ROW_H,
  collectDiagramJunctions,
  computeOrthogonalFallbackEdge,
  getColumnPortY,
  inferEdgeSide,
  type DiagramJunction,
  type DiagramPoint,
  type DiagramSchemaGroupBox,
  type PositionedDiagramNode,
  type RoutedDiagramEdge,
} from "./diagramSvg";

const GROUP_PAD_TOP = 30;
const GROUP_PAD = 18;
export const DEFAULT_MAX_VISIBLE_COLS = 16;

export interface DiagramLayoutResult {
  nodes: PositionedDiagramNode[];
  edges: RoutedDiagramEdge[];
  groups: DiagramSchemaGroupBox[];
  junctions: DiagramJunction[];
  rawJunctionPoints: DiagramPoint[];
}

export interface BuiltDiagramGraph {
  elkGraph: ElkNode;
  nodeSpecs: Map<
    string,
    {
      table: DiagramTableNode;
      visibleColumns: DiagramColumnMeta[];
      hiddenColumnCount: number;
      canCollapse: boolean;
      width: number;
      height: number;
      schemaGroup?: string;
    }
  >;
  relationById: Map<string, DiagramRelation>;
  groupLabels: Map<string, string>;
  hasGroups: boolean;
}

export function estimateNodeWidth(
  table: DiagramTableNode,
  visibleCols: readonly DiagramColumnMeta[]
): number {
  let maxRowChars = table.name.length + 6;
  for (const col of visibleCols) {
    const badgeChars =
      col.isPrimaryKey || col.isForeignKey || col.isUnique ? 4 : 0;
    const commentChars = col.comment ? 3 : 0;
    const len =
      col.name.length +
      Math.min(18, col.type.length) +
      badgeChars +
      commentChars +
      4;
    if (len > maxRowChars) maxRowChars = len;
  }
  return Math.max(
    DIAGRAM_MIN_WIDTH,
    Math.min(DIAGRAM_MAX_WIDTH, Math.round(maxRowChars * 6.8 + 54))
  );
}

export function selectVisibleColumns(
  table: DiagramTableNode,
  relColSet: ReadonlySet<string>,
  keysOnly: boolean,
  expanded = false
): {
  visible: DiagramColumnMeta[];
  hiddenCount: number;
  canCollapse: boolean;
} {
  let collapsed: DiagramColumnMeta[];
  if (keysOnly) {
    const keyCols = table.columns.filter(
      (c) =>
        c.isPrimaryKey || c.isForeignKey || c.isUnique || relColSet.has(c.name)
    );
    collapsed = keyCols.length > 0 ? keyCols : table.columns.slice(0, 4);
  } else if (table.columns.length <= DEFAULT_MAX_VISIBLE_COLS) {
    collapsed = table.columns;
  } else {
    const isImportant = (c: DiagramColumnMeta) =>
      Boolean(
        c.isPrimaryKey || c.isForeignKey || c.isUnique || relColSet.has(c.name)
      );
    const keyOrRelCount = table.columns.filter(isImportant).length;
    const budget = Math.max(DEFAULT_MAX_VISIBLE_COLS, keyOrRelCount);
    let extraRemaining = Math.max(0, budget - keyOrRelCount);
    collapsed = table.columns.filter((c) => {
      if (isImportant(c)) return true;
      if (extraRemaining > 0) {
        extraRemaining--;
        return true;
      }
      return false;
    });
  }

  if (expanded) {
    return {
      visible: table.columns,
      hiddenCount: 0,
      canCollapse: collapsed.length < table.columns.length,
    };
  }
  return {
    visible: collapsed,
    hiddenCount: Math.max(0, table.columns.length - collapsed.length),
    canCollapse: false,
  };
}

export function computeSchemaGroupKey(t: DiagramTableNode): string {
  if (t.catalog && t.schema && t.schema !== "main") {
    return `${t.catalog}.${t.schema}`;
  }
  if (t.catalog) return t.catalog;
  if (t.schema) return t.schema;
  return "main";
}

export function getActiveRelations(
  data: DiagramSchemaData,
  showInferred: boolean
): DiagramRelation[] {
  return showInferred
    ? data.relations
    : data.relations.filter((r) => r.source === "explicit");
}

function makePortId(
  tableName: string,
  colName: string,
  side: "in" | "out"
): string {
  return `p::${tableName}::${colName}::${side}`;
}

export function buildElkGraph(
  diagram: DiagramSchemaData,
  opts: {
    direction: "RIGHT" | "DOWN";
    keysOnly: boolean;
    showViews?: boolean;
    showInferred: boolean;
    expandedTables?: ReadonlySet<string>;
    schemaFilter?: string | null;
    isolatedTable?: string | null;
  }
): BuiltDiagramGraph {
  const afterViews =
    opts.showViews === false
      ? diagram.tables.filter(
          (t) => t.kind !== "view" || t.name === opts.isolatedTable
        )
      : diagram.tables;
  let visibleTables = afterViews.length > 0 ? afterViews : diagram.tables;

  if (opts.schemaFilter) {
    const inSchema = visibleTables.filter(
      (t) => computeSchemaGroupKey(t) === opts.schemaFilter
    );
    if (inSchema.length > 0) {
      visibleTables = inSchema;
    }
  }

  if (opts.isolatedTable && visibleTables.some((t) => t.name === opts.isolatedTable)) {
    const allowed = new Set(visibleTables.map((t) => t.name));
    const neighborhood = new Set<string>([opts.isolatedTable]);
    for (const r of getActiveRelations(diagram, opts.showInferred)) {
      if (r.fromTable === opts.isolatedTable && allowed.has(r.toTable)) {
        neighborhood.add(r.toTable);
      } else if (r.toTable === opts.isolatedTable && allowed.has(r.fromTable)) {
        neighborhood.add(r.fromTable);
      }
    }
    visibleTables = visibleTables.filter((t) => neighborhood.has(t.name));
  }

  const visibleTableNames = new Set(visibleTables.map((t) => t.name));

  const activeRels = getActiveRelations(diagram, opts.showInferred).filter(
    (r) => visibleTableNames.has(r.fromTable) && visibleTableNames.has(r.toTable)
  );
  const relColsByTable = new Map<string, Set<string>>();
  const markRelCol = (tbl: string, col: string) => {
    let s = relColsByTable.get(tbl);
    if (!s) {
      s = new Set<string>();
      relColsByTable.set(tbl, s);
    }
    s.add(col);
  };
  for (const r of activeRels) {
    r.fromColumns.forEach((c) => markRelCol(r.fromTable, c));
    r.toColumns.forEach((c) => markRelCol(r.toTable, c));
  }

  const distinctGroups = new Set<string>();
  for (const t of visibleTables) {
    distinctGroups.add(computeSchemaGroupKey(t));
  }
  const hasGroups = distinctGroups.size > 1;
  const groupLabels = new Map<string, string>();
  const nodeSpecs: BuiltDiagramGraph["nodeSpecs"] = new Map();
  const tableChildrenByGroup = new Map<string, ElkNode[]>();
  const flatChildren: ElkNode[] = [];

  for (const table of visibleTables) {
    const relCols = relColsByTable.get(table.name) ?? new Set<string>();
    const { visible, hiddenCount, canCollapse } = selectVisibleColumns(
      table,
      relCols,
      opts.keysOnly,
      opts.expandedTables?.has(table.name) ?? false
    );
    const width = estimateNodeWidth(table, visible);
    const height =
      DIAGRAM_HEADER_H +
      visible.length * DIAGRAM_ROW_H +
      (hiddenCount > 0 || canCollapse ? DIAGRAM_FOOTER_H : DIAGRAM_PAD_BOTTOM);
    const schemaGroup = hasGroups ? computeSchemaGroupKey(table) : undefined;

    nodeSpecs.set(table.name, {
      table,
      visibleColumns: visible,
      hiddenColumnCount: hiddenCount,
      canCollapse,
      width,
      height,
      schemaGroup,
    });

    const ports: ElkPort[] = [];
    const seenPortIds = new Set<string>();
    visible.forEach((col, ci) => {
      if (!relCols.has(col.name)) return;
      const py = getColumnPortY(ci);
      if (opts.direction === "DOWN") {
        const topId = makePortId(table.name, col.name, "in");
        const botId = makePortId(table.name, col.name, "out");
        if (!seenPortIds.has(topId)) {
          seenPortIds.add(topId);
          ports.push({
            id: topId,
            x: width / 2,
            y: 0,
            layoutOptions: { "elk.port.side": "NORTH" },
          });
        }
        if (!seenPortIds.has(botId)) {
          seenPortIds.add(botId);
          ports.push({
            id: botId,
            x: width / 2,
            y: height,
            layoutOptions: { "elk.port.side": "SOUTH" },
          });
        }
      } else {
        const leftId = makePortId(table.name, col.name, "in");
        const rightId = makePortId(table.name, col.name, "out");
        if (!seenPortIds.has(leftId)) {
          seenPortIds.add(leftId);
          ports.push({
            id: leftId,
            x: 0,
            y: py,
            layoutOptions: { "elk.port.side": "WEST" },
          });
        }
        if (!seenPortIds.has(rightId)) {
          seenPortIds.add(rightId);
          ports.push({
            id: rightId,
            x: width,
            y: py,
            layoutOptions: { "elk.port.side": "EAST" },
          });
        }
      }
    });

    const elkNode: ElkNode = {
      id: table.name,
      width,
      height,
      ...(ports.length > 0
        ? {
            ports,
            layoutOptions: {
              "elk.portConstraints": "FIXED_POS",
            },
          }
        : {}),
    };

    if (schemaGroup) {
      const gid = `group::${schemaGroup}`;
      groupLabels.set(gid, schemaGroup);
      const list = tableChildrenByGroup.get(gid) ?? [];
      list.push(elkNode);
      tableChildrenByGroup.set(gid, list);
    } else {
      flatChildren.push(elkNode);
    }
  }

  const relationById = new Map<string, DiagramRelation>();
  const elkEdges: ElkExtendedEdge[] = [];
  for (const rel of activeRels) {
    const fromSpec = nodeSpecs.get(rel.fromTable);
    const toSpec = nodeSpecs.get(rel.toTable);
    if (!fromSpec || !toSpec) continue;

    const fromCol = rel.fromColumns[0];
    const toCol = rel.toColumns[0];
    const hasFromPort = fromSpec.visibleColumns.some((c) => c.name === fromCol);
    const hasToPort = toSpec.visibleColumns.some((c) => c.name === toCol);
    const srcId = hasFromPort
      ? makePortId(rel.fromTable, fromCol, "out")
      : rel.fromTable;
    const dstId = hasToPort
      ? makePortId(rel.toTable, toCol, "in")
      : rel.toTable;

    relationById.set(rel.id, rel);
    elkEdges.push({
      id: rel.id,
      sources: [srcId],
      targets: [dstId],
    });
  }

  const children: ElkNode[] = hasGroups
    ? Array.from(tableChildrenByGroup.entries()).map(([gid, gChildren]) => ({
        id: gid,
        children: gChildren,
        layoutOptions: {
          "elk.padding": `[top=${GROUP_PAD_TOP},left=${GROUP_PAD},bottom=${GROUP_PAD},right=${GROUP_PAD}]`,
          "elk.algorithm": "layered",
          "elk.direction": opts.direction,
          "elk.spacing.nodeNode": "34",
          "elk.layered.spacing.nodeNodeBetweenLayers": "64",
        },
      }))
    : flatChildren;

  const elkGraph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": opts.direction,
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.separateConnectedComponents": "true",
      "elk.aspectRatio": "1.6",
      "elk.spacing.componentComponent": "56",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.spacing.nodeNode": "44",
      "elk.layered.spacing.nodeNodeBetweenLayers": "96",
      "elk.spacing.edgeNode": "28",
      "elk.spacing.edgeEdge": "14",
      "elk.padding": "[top=28,left=28,bottom=28,right=28]",
    },
    children,
    edges: elkEdges,
  };

  return { elkGraph, nodeSpecs, relationById, groupLabels, hasGroups };
}

export function buildFallbackGridLayout(
  built: BuiltDiagramGraph
): DiagramLayoutResult {
  const specs = Array.from(built.nodeSpecs.values());
  const cols = Math.max(1, Math.ceil(Math.sqrt(specs.length)));
  const gapX = 64;
  const gapY = 48;
  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(Math.ceil(specs.length / cols)).fill(0);

  specs.forEach((s, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    colWidths[c] = Math.max(colWidths[c], s.width);
    rowHeights[r] = Math.max(rowHeights[r], s.height);
  });

  const nodes: PositionedDiagramNode[] = [];
  const nodeMap = new Map<string, PositionedDiagramNode>();
  specs.forEach((s, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    let x = 28;
    for (let i = 0; i < c; i++) x += colWidths[i] + gapX;
    let y = 28;
    for (let i = 0; i < r; i++) y += rowHeights[i] + gapY;
    const positioned: PositionedDiagramNode = {
      table: s.table,
      visibleColumns: s.visibleColumns,
      hiddenColumnCount: s.hiddenColumnCount,
      ...(s.canCollapse ? { canCollapse: true } : {}),
      x,
      y,
      width: s.width,
      height: s.height,
      schemaGroup: s.schemaGroup,
    };
    nodes.push(positioned);
    nodeMap.set(s.table.name, positioned);
  });

  const edges: RoutedDiagramEdge[] = [];
  for (const rel of built.relationById.values()) {
    const srcNode = nodeMap.get(rel.fromTable);
    const dstNode = nodeMap.get(rel.toTable);
    if (!srcNode || !dstNode) continue;
    const srcIdx = Math.max(
      0,
      srcNode.visibleColumns.findIndex((c) => c.name === rel.fromColumns[0])
    );
    const dstIdx = Math.max(
      0,
      dstNode.visibleColumns.findIndex((c) => c.name === rel.toColumns[0])
    );
    const srcPt = {
      x: srcNode.x + srcNode.width,
      y: srcNode.y + getColumnPortY(srcIdx),
    };
    const dstPt = {
      x: dstNode.x,
      y: dstNode.y + getColumnPortY(dstIdx),
    };
    const routed = computeOrthogonalFallbackEdge(srcPt, dstPt, "RIGHT");
    edges.push({ relation: rel, ...routed });
  }

  return { nodes, edges, groups: [], junctions: [], rawJunctionPoints: [] };
}

export function extractLayoutResult(
  laidOut: ElkNode,
  built: BuiltDiagramGraph
): DiagramLayoutResult {
  const nodes: PositionedDiagramNode[] = [];
  const nodeMap = new Map<string, PositionedDiagramNode>();
  const groups: DiagramSchemaGroupBox[] = [];
  const containerOffsets = new Map<string, DiagramPoint>();
  containerOffsets.set("root", { x: 0, y: 0 });

  const walk = (parent: ElkNode, ox: number, oy: number) => {
    for (const child of parent.children ?? []) {
      const x = ox + (child.x ?? 0);
      const y = oy + (child.y ?? 0);
      const label = built.groupLabels.get(child.id);
      if (label !== undefined) {
        groups.push({
          id: child.id,
          label,
          x,
          y,
          width: child.width ?? 0,
          height: child.height ?? 0,
        });
        containerOffsets.set(child.id, { x, y });
        walk(child, x, y);
        continue;
      }
      const spec = built.nodeSpecs.get(child.id);
      if (!spec) continue;
      const positioned: PositionedDiagramNode = {
        table: spec.table,
        visibleColumns: spec.visibleColumns,
        hiddenColumnCount: spec.hiddenColumnCount,
        ...(spec.canCollapse ? { canCollapse: true } : {}),
        x,
        y,
        width: spec.width,
        height: spec.height,
        schemaGroup: spec.schemaGroup,
      };
      nodes.push(positioned);
      nodeMap.set(spec.table.name, positioned);
    }
  };

  walk(laidOut, 0, 0);

  const collectEdges = (node: ElkNode) => {
    const out: { edge: ElkExtendedEdge; offset: DiagramPoint }[] = [];
    const offset = containerOffsets.get(node.id) ?? { x: 0, y: 0 };
    for (const e of (node.edges ?? []) as ElkExtendedEdge[]) {
      out.push({ edge: e, offset });
    }
    for (const child of node.children ?? []) {
      out.push(...collectEdges(child));
    }
    return out;
  };

  const edges: RoutedDiagramEdge[] = [];
  const rawJunctionPoints: DiagramPoint[] = [];
  for (const { edge, offset } of collectEdges(laidOut)) {
    const rel = built.relationById.get(edge.id);
    if (!rel) continue;
    for (const jp of edge.junctionPoints ?? []) {
      rawJunctionPoints.push({ x: jp.x + offset.x, y: jp.y + offset.y });
    }
    const srcNode = nodeMap.get(rel.fromTable);
    const dstNode = nodeMap.get(rel.toTable);
    const section = edge.sections?.[0];
    if (section) {
      const points: DiagramPoint[] = [
        {
          x: section.startPoint.x + offset.x,
          y: section.startPoint.y + offset.y,
        },
        ...(section.bendPoints ?? []).map((bp) => ({
          x: bp.x + offset.x,
          y: bp.y + offset.y,
        })),
        { x: section.endPoint.x + offset.x, y: section.endPoint.y + offset.y },
      ];
      edges.push({
        relation: rel,
        points,
        sourceSide: srcNode ? inferEdgeSide(srcNode, points[0]) : "right",
        targetSide: dstNode
          ? inferEdgeSide(dstNode, points[points.length - 1])
          : "left",
      });
    } else if (srcNode && dstNode) {
      const srcIdx = Math.max(
        0,
        srcNode.visibleColumns.findIndex((c) => c.name === rel.fromColumns[0])
      );
      const dstIdx = Math.max(
        0,
        dstNode.visibleColumns.findIndex((c) => c.name === rel.toColumns[0])
      );
      const srcPt = {
        x: srcNode.x + srcNode.width,
        y: srcNode.y + getColumnPortY(srcIdx),
      };
      const dstPt = {
        x: dstNode.x,
        y: dstNode.y + getColumnPortY(dstIdx),
      };
      edges.push({
        relation: rel,
        ...computeOrthogonalFallbackEdge(srcPt, dstPt, "RIGHT"),
      });
    }
  }

  const junctions = collectDiagramJunctions(edges, rawJunctionPoints);
  return { nodes, edges, groups, junctions, rawJunctionPoints };
}
