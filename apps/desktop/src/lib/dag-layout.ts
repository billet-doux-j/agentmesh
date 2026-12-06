import type { PlanNodeSummary } from './types';

export interface DagLayoutNode {
  readonly node: PlanNodeSummary;
  readonly layer: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DagLayoutEdge {
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly path: string;
}

export interface DagLayoutResult {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly DagLayoutNode[];
  readonly edges: readonly DagLayoutEdge[];
}

export interface DagLayoutOptions {
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  readonly colGap?: number;
  readonly rowGap?: number;
  readonly paddingX?: number;
  readonly paddingY?: number;
}

/**
 * Deterministic left-to-right layered DAG layout engine.
 * Computes longest-path topological layers, vertically centers each layer,
 * and generates smooth horizontal cubic Bezier paths between dependencies.
 */
export function computeDagLayout(
  nodes: readonly PlanNodeSummary[],
  options: DagLayoutOptions = {},
): DagLayoutResult {
  const nodeWidth = options.nodeWidth ?? 214;
  const nodeHeight = options.nodeHeight ?? 84;
  const colGap = options.colGap ?? 68;
  const rowGap = options.rowGap ?? 28;
  const paddingX = options.paddingX ?? 28;
  const paddingY = options.paddingY ?? 24;

  if (nodes.length === 0) {
    return {
      width: paddingX * 2,
      height: paddingY * 2,
      nodes: [],
      edges: [],
    };
  }

  const byId = new Map<string, PlanNodeSummary>();
  for (const n of nodes) {
    byId.set(n.nodeId, n);
  }

  const layerMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const computeLayer = (nodeId: string): number => {
    const cached = layerMemo.get(nodeId);
    if (cached !== undefined) return cached;
    if (visiting.has(nodeId)) {
      // Cycle-safe fallback
      return 0;
    }
    visiting.add(nodeId);
    const node = byId.get(nodeId);
    let maxParentLayer = -1;
    if (node) {
      for (const depId of node.dependsOn) {
        if (byId.has(depId)) {
          maxParentLayer = Math.max(maxParentLayer, computeLayer(depId));
        }
      }
    }
    visiting.delete(nodeId);
    const layer = maxParentLayer + 1;
    layerMemo.set(nodeId, layer);
    return layer;
  };

  const columns = new Map<number, PlanNodeSummary[]>();
  let maxLayer = 0;
  for (const n of nodes) {
    const layer = computeLayer(n.nodeId);
    maxLayer = Math.max(maxLayer, layer);
    const bucket = columns.get(layer) ?? [];
    bucket.push(n);
    columns.set(layer, bucket);
  }

  let maxRows = 1;
  for (const bucket of columns.values()) {
    maxRows = Math.max(maxRows, bucket.length);
  }

  const totalContentHeight =
    maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;
  const totalHeight = totalContentHeight + paddingY * 2;
  const totalWidth =
    (maxLayer + 1) * nodeWidth + maxLayer * colGap + paddingX * 2;

  const layoutNodes: DagLayoutNode[] = [];
  const positionById = new Map<string, DagLayoutNode>();

  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const bucket = columns.get(layer) ?? [];
    const colHeight =
      bucket.length * nodeHeight + Math.max(0, bucket.length - 1) * rowGap;
    const startY = paddingY + (totalContentHeight - colHeight) / 2;
    const x = paddingX + layer * (nodeWidth + colGap);

    bucket.forEach((node, row) => {
      const y = startY + row * (nodeHeight + rowGap);
      const item: DagLayoutNode = {
        node,
        layer,
        row,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
      };
      layoutNodes.push(item);
      positionById.set(node.nodeId, item);
    });
  }

  const edges: DagLayoutEdge[] = [];
  for (const target of layoutNodes) {
    for (const depId of target.node.dependsOn) {
      const source = positionById.get(depId);
      if (!source) continue;
      const startX = source.x + source.width;
      const startY = source.y + source.height / 2;
      const endX = target.x;
      const endY = target.y + target.height / 2;
      const dx = Math.max(32, (endX - startX) * 0.5);
      const path = `M ${startX} ${startY} C ${startX + dx} ${startY}, ${endX - dx} ${endY}, ${endX} ${endY}`;
      edges.push({
        id: `${source.node.nodeId}->${target.node.nodeId}`,
        fromNodeId: source.node.nodeId,
        toNodeId: target.node.nodeId,
        path,
      });
    }
  }

  return {
    width: Math.max(totalWidth, 420),
    height: Math.max(totalHeight, 160),
    nodes: layoutNodes,
    edges,
  };
}
