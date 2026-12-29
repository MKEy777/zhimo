import { useEffect, useMemo } from 'react'
import { Focus, Minus, Plus } from 'lucide-react'
import dagre from '@dagrejs/dagre'
import {
  Background,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node as FlowNode,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { ArtifactGraph } from '../../shared/workbench'

type WbNodeData = {
  label: string
  selected: boolean
  isGap: boolean
  isCite: boolean
  isRoot: boolean
}

type WbFlowNode = FlowNode<WbNodeData, 'wbNode'>

function WbGraphNode({ data }: NodeProps<WbFlowNode>) {
  const classes = [
    'wb-graph-node',
    data.selected ? 'is-selected' : '',
    data.isGap ? 'is-gap' : '',
    data.isCite ? 'is-cite' : '',
    data.isRoot ? 'is-root' : '',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div className={classes}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <span>{data.label}</span>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  )
}

function WbGraphEdge({
  id,
  label,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
}: EdgeProps) {
  const [path, x, y] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  })
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{ stroke: 'var(--accent)', strokeWidth: 1.3 }}
      />
      {label && (
        <EdgeLabelRenderer>
          <span
            className="edge-label wb-edge-label"
            style={{ transform: `translate(-50%, -50%) translate(${x}px,${y}px)` }}
          >
            {label}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

const nodeTypes = { wbNode: WbGraphNode }
const edgeTypes = { wbEdge: WbGraphEdge }

function estimateNodeBox(label: string) {
  const length = label.length
  const width = Math.min(220, Math.max(150, 90 + Math.min(length, 24) * 5))
  const lines = Math.max(1, Math.ceil(length / Math.max(8, Math.floor((width - 20) / 13))))
  const height = Math.min(96, Math.max(46, 22 + lines * 18))
  return { width, height }
}

function layoutGraph(graph: ArtifactGraph) {
  const layout = new dagre.graphlib.Graph()
  layout.setGraph({ rankdir: 'TB', nodesep: 28, ranksep: 54, acyclicer: 'greedy' })
  layout.setDefaultEdgeLabel(() => ({}))

  const boxes = new Map<string, { width: number; height: number }>()
  for (const node of graph.nodes) {
    const box = estimateNodeBox(node.label)
    boxes.set(node.id, box)
    layout.setNode(node.id, box)
  }
  const nodeIds = new Set(graph.nodes.map(n => n.id))
  for (const edge of graph.edges) {
    if (nodeIds.has(edge.from) && nodeIds.has(edge.to) && edge.from !== edge.to) {
      layout.setEdge(edge.from, edge.to)
    }
  }
  dagre.layout(layout)

  return graph.nodes.map((node, index) => {
    const placed = layout.node(node.id)
    const box = boxes.get(node.id) ?? { width: 168, height: 50 }
    return {
      x: placed ? placed.x - box.width / 2 : (index % 3) * 200,
      y: placed ? placed.y - box.height / 2 : Math.floor(index / 3) * 90,
      width: box.width,
    }
  })
}

function GraphCanvasInner({
  graph,
  selectedId,
  onSelect,
  ariaLabel = '结构关系图',
}: {
  graph: ArtifactGraph
  selectedId?: string
  onSelect?: (id: string) => void
  ariaLabel?: string
}) {
  const coords = useMemo(() => layoutGraph(graph), [graph])
  const nodes = useMemo<WbFlowNode[]>(
    () =>
      graph.nodes.map((node, i) => ({
        id: node.id,
        type: 'wbNode',
        ariaLabel: node.label,
        data: {
          label: node.label,
          selected: node.id === selectedId,
          isGap: node.id.startsWith('gap:') || node.label.startsWith('缺口：'),
          isCite: Boolean(node.citationId) || node.id.startsWith('cite:'),
          isRoot: node.id === 'report-root',
        },
        position: { x: coords[i].x, y: coords[i].y },
        style: { width: coords[i].width },
      })),
    [graph.nodes, coords, selectedId],
  )

  const edges = useMemo<Edge[]>(
    () =>
      graph.edges.map((edge, index) => ({
        id: `e-${index}-${edge.from}-${edge.to}`,
        source: edge.from,
        target: edge.to,
        label: edge.label,
        type: 'wbEdge',
        markerEnd: { type: MarkerType.ArrowClosed, color: '#496656' },
      })),
    [graph.edges],
  )

  const flow = useReactFlow()
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      void flow.fitView({ padding: 0.16, maxZoom: 1.15 })
    })
    return () => cancelAnimationFrame(frame)
  }, [flow, nodes])

  if (!graph.nodes.length) {
    return <p className="subtle wb-graph-empty">暂无可展示的图谱节点。</p>
  }

  return (
    <div className="wb-graph-canvas" role="region" aria-label={ariaLabel}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.16, maxZoom: 1.15 }}
        nodesDraggable={false}
        nodesConnectable={false}
        minZoom={0.05}
        maxZoom={2}
        onNodeClick={(_, node) => onSelect?.(node.id)}
        onSelectionChange={({ nodes: picked }) => {
          if (picked[0]) onSelect?.(picked[0].id)
        }}
        ariaLabelConfig={{
          'node.a11yDescription.default': '按回车键选择节点。',
          'edge.a11yDescription.default': '关系连线。',
          'controls.ariaLabel': '图谱控制',
        }}
      >
        <Background gap={19} size={1} color="var(--line)" />
      </ReactFlow>
      <div className="map-tools" aria-label="图谱操作">
        <button type="button" className="icon-btn" aria-label="放大图谱" onClick={() => void flow.zoomIn()}>
          <Plus size={16} />
        </button>
        <button type="button" className="icon-btn" aria-label="缩小图谱" onClick={() => void flow.zoomOut()}>
          <Minus size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="查看全图"
          onClick={() => void flow.fitView({ padding: 0.16, maxZoom: 1.15 })}
        >
          <Focus size={16} />
        </button>
      </div>
    </div>
  )
}

export default function ArtifactGraphCanvas(props: Parameters<typeof GraphCanvasInner>[0]) {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  )
}
