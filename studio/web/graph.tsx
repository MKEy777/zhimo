import { useEffect, useMemo } from 'react'
import { Focus, Minus, Plus } from 'lucide-react'
import { Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, getBezierPath, useReactFlow } from '@xyflow/react'
import type { Edge, EdgeProps, Node as FlowNode, NodeProps } from '@xyflow/react'
import dagre from '@dagrejs/dagre'
import type { Concept } from '../shared/types'
import '@xyflow/react/dist/style.css'

type GraphNode = FlowNode<{ label: string; selected: boolean }, 'concept'>
function TermNode({ data }: NodeProps<GraphNode>) {
  return <div className={`graph-node${data.selected ? ' current' : ''}`}>
    <Handle type="target" position={Position.Top} isConnectable={false} />
    <span>{data.label}</span>
    <Handle type="source" position={Position.Bottom} isConnectable={false} />
  </div>
}
function Relationship({ id, label, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd }: EdgeProps) {
  const [path, x, y] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
  return <><BaseEdge id={id} path={path} markerEnd={markerEnd} style={{ stroke: 'var(--accent)', strokeWidth: 1.3 }} />
    <EdgeLabelRenderer><span className="edge-label" style={{ transform: `translate(-50%, -50%) translate(${x}px,${y}px)` }}>{label}</span></EdgeLabelRenderer></>
}
const nodeTypes = { concept: TermNode }
const edgeTypes = { relationship: Relationship }

function graphOf(concepts: Concept[], center: string, depth: number) {
  const conceptsById = new Map(concepts.map(concept => [concept.id, concept]))
  const links = concepts.flatMap(concept => concept.links.filter(link => conceptsById.has(link.to) && link.to !== concept.id)
    .map(link => ({ source: concept.id, target: link.to, label: link.type })))
  let included = new Set(concepts.length <= 12 ? conceptsById.keys() : [center])
  for (let level = 0; concepts.length > 12 && level < depth; level++) {
    const expanded = new Set(included)
    for (const link of links) {
      if (included.has(link.source)) expanded.add(link.target)
      if (included.has(link.target)) expanded.add(link.source)
    }
    included = expanded
  }
  const layout = new dagre.graphlib.Graph()
  layout.setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 56, acyclicer: 'greedy' })
  layout.setDefaultEdgeLabel(() => ({}))
  for (const id of included) layout.setNode(id, { width: 156, height: 48 })
  const edges: Edge[] = []
  const seen = new Set<string>()
  for (const link of links) {
    const id = JSON.stringify([link.source, link.target, link.label])
    if (!included.has(link.source) || !included.has(link.target) || seen.has(id)) continue
    seen.add(id)
    layout.setEdge(link.source, link.target)
    edges.push({ ...link, id, type: 'relationship', markerEnd: { type: MarkerType.ArrowClosed, color: '#496656' } })
  }
  dagre.layout(layout)
  const nodes: GraphNode[] = Array.from(included).flatMap(id => {
    const concept = conceptsById.get(id)
    const point = layout.node(id)
    if (!concept || !point) return []
    return [{ id, type: 'concept', ariaLabel: concept.title, data: { label: concept.title, selected: false },
      position: { x: point.x - 78, y: point.y - 24 } }]
  })
  return { nodes, edges }
}

function GraphCanvas({ concepts, selected, center, depth, onSelect }: {
  concepts: Concept[]; selected: string; center: string; depth: number; onSelect: (id: string) => void
}) {
  const graph = useMemo(() => graphOf(concepts, center, depth), [concepts, center, depth])
  const nodes = useMemo(() => graph.nodes.map(node => ({ ...node, data: { ...node.data, selected: node.id === selected } })), [graph, selected])
  const flow = useReactFlow()
  useEffect(() => { const frame = requestAnimationFrame(() => { void flow.fitView({ padding: 0.16, maxZoom: 1.2 }) }); return () => cancelAnimationFrame(frame) }, [flow, graph])
  return <div className="graph-canvas">
    <ReactFlow nodes={nodes} edges={graph.edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.2 }}
      nodesDraggable={false} nodesConnectable={false} minZoom={0.12} maxZoom={2} onNodeClick={(_, node) => onSelect(node.id)}
      onSelectionChange={({ nodes: picked }) => { if (picked[0]) onSelect(picked[0].id) }}
      ariaLabelConfig={{ 'node.a11yDescription.default': '按回车键选择概念。', 'controls.ariaLabel': '图谱控制' }}>
      <Background gap={19} size={1} color="var(--line)" />
    </ReactFlow>
    <div className="map-tools" aria-label="图谱操作">
      <button className="icon-btn" aria-label="放大图谱" onClick={() => void flow.zoomIn()}><Plus size={17} /></button>
      <button className="icon-btn" aria-label="缩小图谱" onClick={() => void flow.zoomOut()}><Minus size={17} /></button>
      <button className="icon-btn" aria-label="查看全图" onClick={() => void flow.fitView({ padding: 0.16, maxZoom: 1.2 })}><Focus size={17} /></button>
    </div>
  </div>
}


export default function ConceptGraph(props: Parameters<typeof GraphCanvas>[0]) {
  return <ReactFlowProvider><GraphCanvas {...props} /></ReactFlowProvider>
}
