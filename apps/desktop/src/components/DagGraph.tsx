import { useMemo, useState } from 'react';
import { GitBranch, Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import { computeDagLayout } from '../lib/dag-layout';
import {
  formatCost,
  formatTokens,
  getPlanOrTaskStatusMeta,
} from '../lib/format';
import type { PlanNodeSummary } from '../lib/types';
import { EmptyState } from './ui';

interface DagGraphProps {
  readonly nodes: readonly PlanNodeSummary[];
  readonly selectedNodeId?: string | null;
  readonly onSelectNode?: (node: PlanNodeSummary) => void;
}

const MIN_ZOOM = 0.65;
const MAX_ZOOM = 1.45;
const ZOOM_STEP = 0.15;

/** Truncate label safely by visual width (CJK chars count as ~1.85 units). */
function truncateByVisualWidth(text: string, maxUnits: number): string {
  let units = 0;
  let out = '';
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 255 ? 1.85 : 1;
    if (units + w > maxUnits) {
      return `${out}…`;
    }
    units += w;
    out += ch;
  }
  return text;
}

export function DagGraph({
  nodes,
  selectedNodeId,
  onSelectNode,
}: DagGraphProps) {
  const [zoom, setZoom] = useState<number | 'fit'>('fit');

  const layout = useMemo(
    () =>
      computeDagLayout(nodes, {
        nodeWidth: 226,
        nodeHeight: 86,
        colGap: 60,
        rowGap: 24,
        paddingX: 20,
        paddingY: 20,
      }),
    [nodes],
  );

  const nodeById = useMemo(
    () => new Map(nodes.map((n) => [n.nodeId, n])),
    [nodes],
  );

  // Direct upstream & downstream neighborhood of the selected node
  const { relatedNodes, relatedEdges } = useMemo(() => {
    const relNodes = new Set<string>();
    const relEdges = new Set<string>();
    if (!selectedNodeId) {
      return { relatedNodes: relNodes, relatedEdges: relEdges };
    }
    relNodes.add(selectedNodeId);
    for (const edge of layout.edges) {
      if (
        edge.fromNodeId === selectedNodeId ||
        edge.toNodeId === selectedNodeId
      ) {
        relEdges.add(edge.id);
        relNodes.add(edge.fromNodeId);
        relNodes.add(edge.toNodeId);
      }
    }
    return { relatedNodes: relNodes, relatedEdges: relEdges };
  }, [layout.edges, selectedNodeId]);

  const orderedNodes = useMemo(() => layout.nodes.map((n) => n.node), [layout.nodes]);

  const handleNodeArrowKey = (
    currentIndex: number,
    direction: -1 | 1,
  ) => {
    if (orderedNodes.length <= 1 || !onSelectNode) return;
    const nextIdx =
      (currentIndex + direction + orderedNodes.length) % orderedNodes.length;
    const target = orderedNodes[nextIdx];
    if (target) onSelectNode(target);
  };

  if (nodes.length === 0) {
    return (
      <EmptyState
        compact
        icon={<GitBranch className="h-4 w-4" aria-hidden="true" />}
        title="该执行计划暂无 DAG 节点"
      />
    );
  }

  const numericZoom = zoom === 'fit' ? 1 : zoom;
  const scaledWidth = Math.round(layout.width * numericZoom);
  const scaledHeight = Math.round(layout.height * numericZoom);
  const hasSelection = Boolean(selectedNodeId && nodeById.has(selectedNodeId));

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-inset)]">
      {/* Canvas Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-card)] px-3 py-2 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-3 text-[var(--color-muted-foreground)]">
          <span className="font-medium text-[var(--color-secondary-foreground)]">
            DAG 拓扑（{nodes.length} 节点 · {layout.edges.length} 依赖）
          </span>
          <div className="hidden flex-wrap items-center gap-2.5 sm:flex">
            {(
              [
                ['pending_approval', '待审'],
                ['running', '执行中'],
                ['needs_review', '待验收'],
                ['completed', '已完成'],
                ['failed', '失败'],
              ] as const
            ).map(([st, label]) => {
              const meta = getPlanOrTaskStatusMeta(st);
              return (
                <span
                  key={st}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-[11px]"
                >
                  <span
                    className="font-mono text-[10px]"
                    style={{ color: meta.strokeColor }}
                    aria-hidden="true"
                  >
                    {meta.symbol}
                  </span>
                  <span>{label}</span>
                </span>
              );
            })}
          </div>
        </div>

        {/* Zoom Controls */}
        <div
          className="am-segmented"
          role="group"
          aria-label="DAG 画布缩放控制"
        >
          <button
            type="button"
            disabled={numericZoom <= MIN_ZOOM + 0.01}
            onClick={() =>
              setZoom((z) => {
                const base = z === 'fit' ? 1 : z;
                return Math.max(MIN_ZOOM, Number((base - ZOOM_STEP).toFixed(2)));
              })
            }
            aria-label="缩小 DAG 画布"
            title="缩小"
            className="am-btn am-btn-ghost h-6 w-6 p-0"
          >
            <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <span className="min-w-[44px] text-center font-mono text-[11px] text-[var(--color-secondary-foreground)] tabular-nums">
            {zoom === 'fit' ? '自适应' : `${Math.round(zoom * 100)}%`}
          </span>
          <button
            type="button"
            disabled={numericZoom >= MAX_ZOOM - 0.01}
            onClick={() =>
              setZoom((z) => {
                const base = z === 'fit' ? 1 : z;
                return Math.min(MAX_ZOOM, Number((base + ZOOM_STEP).toFixed(2)));
              })
            }
            aria-label="放大 DAG 画布"
            title="放大"
            className="am-btn am-btn-ghost h-6 w-6 p-0"
          >
            <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={zoom === 'fit'}
            onClick={() => setZoom('fit')}
            aria-label="重置 DAG 画布为自适应"
            title="自适应容器宽度"
            className="am-btn am-btn-ghost h-6 w-6 p-0"
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Dot-Grid SVG Viewport */}
      <div className="am-dag-canvas overflow-auto p-1">
        <svg
          width={zoom === 'fit' ? '100%' : scaledWidth}
          height={zoom === 'fit' ? undefined : scaledHeight}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          preserveAspectRatio="xMidYMid meet"
          style={
            zoom === 'fit'
              ? {
                  minWidth: `${Math.min(layout.width, 540)}px`,
                  maxHeight: '340px',
                }
              : undefined
          }
          className="block"
          role="img"
          aria-label="任务执行 DAG 拓扑图，可使用 Tab 与方向键切换节点"
        >
          <defs>
            <marker
              id="dag-arrow-default"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--dag-edge-default)" />
            </marker>
            <marker
              id="dag-arrow-active"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--dag-edge-active)" />
            </marker>
            <marker
              id="dag-arrow-done"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--dag-edge-done)" />
            </marker>
            <marker
              id="dag-arrow-failed"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--dag-edge-failed)" />
            </marker>
          </defs>

          {/* Dependency Edges */}
          {layout.edges.map((edge) => {
            const fromNode = nodeById.get(edge.fromNodeId);
            const toNode = nodeById.get(edge.toNodeId);
            const isFailed =
              fromNode?.status === 'failed' || toNode?.status === 'failed';
            const isActive = toNode?.status === 'running';
            const isDone =
              fromNode?.status === 'completed' &&
              (toNode?.status === 'completed' ||
                toNode?.status === 'needs_review');
            const isHighlighted = !hasSelection || relatedEdges.has(edge.id);

            const stroke = isFailed
              ? 'var(--dag-edge-failed)'
              : isActive
                ? 'var(--dag-edge-active)'
                : isDone
                  ? 'var(--dag-edge-done)'
                  : isHighlighted && hasSelection
                    ? 'var(--color-secondary-foreground)'
                    : 'var(--dag-edge-default)';

            const marker = isFailed
              ? 'url(#dag-arrow-failed)'
              : isActive
                ? 'url(#dag-arrow-active)'
                : isDone
                  ? 'url(#dag-arrow-done)'
                  : 'url(#dag-arrow-default)';

            return (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                stroke={stroke}
                strokeWidth={
                  isActive || (hasSelection && relatedEdges.has(edge.id))
                    ? 2.1
                    : 1.5
                }
                markerEnd={marker}
                className={isActive ? 'am-dag-edge-running' : undefined}
                opacity={isHighlighted ? 0.95 : 0.24}
              />
            );
          })}

          {/* DAG Nodes */}
          {layout.nodes.map(({ node, x, y, width, height }, idx) => {
            const meta = getPlanOrTaskStatusMeta(node.status);
            const selected = selectedNodeId === node.nodeId;
            const dimmed = hasSelection && !relatedNodes.has(node.nodeId);
            const totalTok =
              (node.usage?.inputTokens ?? 0) + (node.usage?.outputTokens ?? 0);
            const titleText = node.title || node.nodeId;
            const metricRight =
              node.usage?.estimatedCost !== undefined &&
              node.usage.estimatedCost > 0
                ? formatCost(node.usage.estimatedCost, node.usage.costUnit)
                : totalTok > 0
                  ? `${formatTokens(totalTok)} tok`
                  : '';

            return (
              <g
                key={node.taskId}
                transform={`translate(${x}, ${y})`}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`节点 ${node.nodeId}，状态：${meta.label}，模型：${node.modelId}`}
                onClick={() => onSelectNode?.(node)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectNode?.(node);
                  } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    handleNodeArrowKey(idx, 1);
                  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    handleNodeArrowKey(idx, -1);
                  }
                }}
                opacity={dimmed ? 0.48 : 1}
                className="cursor-pointer transition-opacity duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]"
              >
                <title>
                  {`${node.nodeId} — ${titleText}\n状态: ${meta.label}\n模型: ${node.workerId} / ${node.modelId}`}
                </title>

                {/* Selection Outer Ring */}
                {selected ? (
                  <rect
                    x={-3.5}
                    y={-3.5}
                    width={width + 7}
                    height={height + 7}
                    rx={13}
                    fill="none"
                    stroke="var(--color-ring)"
                    strokeWidth={1.75}
                    opacity={0.9}
                  />
                ) : null}

                {/* Node Card Body */}
                <rect
                  width={width}
                  height={height}
                  rx={10}
                  fill={
                    selected
                      ? 'var(--dag-node-bg-selected)'
                      : 'var(--dag-node-bg)'
                  }
                  stroke={
                    selected
                      ? 'var(--color-info-border)'
                      : 'var(--color-border)'
                  }
                  strokeWidth={selected ? 1.4 : 1}
                />

                {/* Top specular hairline */}
                <line
                  x1={10}
                  y1={0.75}
                  x2={width - 10}
                  y2={0.75}
                  stroke="rgba(255,255,255,0.07)"
                  strokeWidth={1}
                />

                {/* Left 3px Semantic Status Rail */}
                <rect
                  x={0.5}
                  y={10}
                  width={3}
                  height={height - 20}
                  rx={1.5}
                  fill={meta.strokeColor}
                />

                {/* Row 1: nodeId · taskType (left) + Dual-Coded Symbol & Status (right) */}
                <text
                  x={13}
                  y={22}
                  fill="var(--color-muted-foreground)"
                  fontSize={10.5}
                  fontFamily="var(--font-mono)"
                >
                  {node.nodeId.slice(0, 12)} · {node.taskType}
                </text>
                <text
                  x={width - 11}
                  y={22}
                  textAnchor="end"
                  fill={meta.strokeColor}
                  fontSize={10.5}
                  fontWeight={600}
                >
                  {meta.symbol} {meta.label}
                </text>

                {/* Row 2: Title */}
                <text
                  x={13}
                  y={46}
                  fill="var(--color-foreground)"
                  fontSize={12.5}
                  fontWeight={600}
                >
                  {truncateByVisualWidth(titleText, 21)}
                </text>

                {/* Row 3: Model ID (left) + Usage/Cost (right) */}
                <text
                  x={13}
                  y={69}
                  fill={
                    selected || node.status === 'running'
                      ? 'var(--color-info)'
                      : 'var(--color-secondary-foreground)'
                  }
                  fontSize={10.5}
                  fontFamily="var(--font-mono)"
                >
                  {node.modelId.length > 19
                    ? `${node.modelId.slice(0, 18)}…`
                    : node.modelId}
                </text>
                {metricRight ? (
                  <text
                    x={width - 11}
                    y={69}
                    textAnchor="end"
                    fill="var(--color-muted-foreground)"
                    fontSize={10.5}
                    fontFamily="var(--font-mono)"
                  >
                    {metricRight}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
