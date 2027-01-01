import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";

declare global {
  interface Window {
    __dripviewLayoutDiagram?: (graph: ElkNode) => Promise<ElkNode>;
  }
}

const elk = new ELK();

window.__dripviewLayoutDiagram = async (graph: ElkNode): Promise<ElkNode> => {
  return (await elk.layout(graph)) as ElkNode;
};
