import { useEffect, useMemo, useState } from 'react'
import { Focus, Minus, Plus } from 'lucide-react'
import { Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, getBezierPath, useReactFlow } from '@xyflow/react'
import type { Edge, EdgeProps, Node as FlowNode, NodeProps } from '@xyflow/react'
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

type Point = { x: number; y: number }
const positions = new Map<string, Point[]>()
function useLayout(concepts: Concept[], links: GraphRelationship[]) {
  const key = useMemo(() => JSON.stringify({ ids: concepts.map(c => c.id), pairs: links.map(l => [l.source, l.target]) }), [concepts, links])
  const [result, setResult] = useState<{ key: string; points?: Point[] }>()
  useEffect(() => {
    const cached = positions.get(key)
    if (cached) { setResult({ key, points: cached }); return }
    if (!concepts.length) return
    let worker: Worker
    try {
      worker = new Worker(new URL('./reading/graph-worker.ts', import.meta.url), { type: 'module' })
    } catch { setResult({ key }); return }
    worker.onmessage = ({ data }: MessageEvent<Point[]>) => {
      if (positions.size >= 12) positions.delete(positions.keys().next().value!)
      positions.set(key, data)
      setResult({ key, points: data })
      worker.terminate()
    }
    worker.onerror = () => { setResult({ key }); worker.terminate() }
    worker.postMessage(JSON.parse(key))
    return () => worker.terminate()
  }, [key, concepts.length])
  return result?.key === key ? result : undefined
}

function GraphCanvas({ concepts, links, selected, onSelect, onEdge }: {
  concepts: Concept[]; links: GraphRelationship[]; selected: string
  onSelect: (id: string) => void; onEdge: (id: string) => void
}) {
  const result = useLayout(concepts, links)
  const points = result?.points
  const nodes = useMemo<GraphNode[]>(() => points ? concepts.map(({ id, title }, i) => ({
    id, type: 'concept', ariaLabel: title, data: { label: title, selected: id === selected }, position: points[i],
  })) : [], [points, concepts, selected])
  const edges = useMemo<Edge[]>(() => links.map(link => ({
    id: link.id, source: link.source, target: link.target, label: link.label, type: 'relationship',
    markerEnd: link.directed ? { type: MarkerType.ArrowClosed, color: '#496656' } : undefined,
  })), [links])
  const flow = useReactFlow()
  useEffect(() => { const frame = requestAnimationFrame(() => { void flow.fitView({ padding: 0.16, maxZoom: 1.2 }) }); return () => cancelAnimationFrame(frame) }, [flow, points])
  if (!concepts.length) return <p className="dialog-empty">筛选后没有概念。</p>
  if (!points) return <p className="dialog-empty" role="status">{result ? "图谱布局失败，请切换至概念列表。" : "正在排布概念…"}</p>
  return <div className="graph-canvas">
    <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.2 }}
      nodesDraggable={false} nodesConnectable={false} minZoom={0.015} maxZoom={2} onNodeClick={(_, node) => onSelect(node.id)}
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
