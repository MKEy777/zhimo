import dagre from '@dagrejs/dagre'

self.onmessage = ({ data }: MessageEvent<{ ids: string[]; pairs: [string, string][] }>) => {
  const layout = new dagre.graphlib.Graph()
  layout.setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 56, acyclicer: 'greedy' })
  layout.setDefaultEdgeLabel(() => ({}))
  for (const id of data.ids) layout.setNode(id, { width: 156, height: 48 })
  for (const [source, target] of data.pairs) layout.setEdge(source, target)
  dagre.layout(layout)
  self.postMessage(data.ids.map(id => {
    const { x, y } = layout.node(id)
    return { x: x - 78, y: y - 24 }
  }))
}
