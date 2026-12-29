import { useEffect, useMemo } from 'react'
import { Focus, Minus, Plus } from 'lucide-react'
import { Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, getBezierPath, useReactFlow } from '@xyflow/react'
import type { Edge, EdgeProps, Node as FlowNode, NodeProps } from '@xyflow/react'
import dagre from '@dagrejs/dagre'
import type { Concept } from '../shared/types'
import type { GraphRelationship } from './graph-scope'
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

function graphOf(concepts: Concept[], links: GraphRelationship[]) {
  const layout = new dagre.graphlib.Graph()
  layout.setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 56, acyclicer: 'greedy' })
  layout.setDefaultEdgeLabel(() => ({}))
  for (const { id } of concepts) layout.setNode(id, { width: 156, height: 48 })
  const edges: Edge[] = links.map(link => {
    layout.setEdge(link.source, link.target)
    return {
      id: link.id, source: link.source, target: link.target, label: link.label, type: 'relationship',
      markerEnd: link.directed ? { type: MarkerType.ArrowClosed, color: '#496656' } : undefined,
    }
  })
  dagre.layout(layout)
  const nodes: GraphNode[] = concepts.map(concept => {
    const { id } = concept
    const point = layout.node(id)
    return { id, type: 'concept', ariaLabel: concept.title, data: { label: concept.title, selected: false },
      position: { x: point.x - 78, y: point.y - 24 } }
  })
  return { nodes, edges }
}

function GraphCanvas({ concepts, links, selected, onSelect, onEdge }: {
  concepts: Concept[]; links: GraphRelationship[]; selected: string
  onSelect: (id: string) => void; onEdge: (id: string) => void
}) {
  const graph = useMemo(() => graphOf(concepts, links), [concepts, links])
  const nodes = useMemo(() => graph.nodes.map(node => ({ ...node, data: { ...node.data, selected: node.id === selected } })), [graph, selected])
  const flow = useReactFlow()
  useEffect(() => { const frame = requestAnimationFrame(() => { void flow.fitView({ padding: 0.16, maxZoom: 1.2 }) }); return () => cancelAnimationFrame(frame) }, [flow, graph])
  return <div className="graph-canvas">
    <ReactFlow nodes={nodes} edges={graph.edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.2 }}
      nodesDraggable={false} nodesConnectable={false} minZoom={0.12} maxZoom={2} onNodeClick={(_, node) => onSelect(node.id)}
      onEdgeClick={(_, edge) => onEdge(edge.id)}
      onSelectionChange={({ nodes: picked, edges }) => { if (picked[0]) onSelect(picked[0].id); else if (edges[0]) onEdge(edges[0].id) }}
      ariaLabelConfig={{ 'node.a11yDescription.default': '按回车键选择概念。', 'edge.a11yDescription.default': '按回车键查看关系依据。', 'controls.ariaLabel': '图谱控制' }}>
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
