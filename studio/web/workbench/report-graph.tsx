import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, BookOpen, GitBranch, Network } from 'lucide-react'
import type { ReadingTarget } from '../../shared/location'
import type { ReportGraph } from '../../shared/workbench'
import { messageOf } from '../api'
import { Dialog, Trouble } from '../ui'
import { fetchReportGraph } from './api'
import './workbench.css'

const ArtifactGraphCanvas = lazy(() => import('./graph-canvas'))

export interface ReportGraphViewProps {
  groupId: string
  onVisit: (target: ReadingTarget) => void
  onSource: (id: string) => void
  onClose: () => void
}

export function ReportGraphView({ groupId, onVisit, onSource, onClose }: ReportGraphViewProps) {
  const [loaded, setLoaded] = useState<{ groupId: string; graph: ReportGraph }>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const [onlyGaps, setOnlyGaps] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void fetchReportGraph(groupId, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return
        setLoaded({ groupId, graph: data })
        setSelectedId(data.nodes[0]?.id || '')
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [groupId, attempt])

  const graph = loaded?.groupId === groupId ? loaded.graph : undefined
  const gapCount = useMemo(
    () => (graph?.nodes ?? []).filter(n => n.id.startsWith('gap:') || n.label.startsWith('缺口：')).length,
    [graph],
  )

  const filteredGraph = useMemo<ReportGraph | undefined>(() => {
    if (!graph || !onlyGaps) return graph
    const gapNodes = new Set(
      graph.nodes
        .filter(n => n.id.startsWith('gap:') || n.label.startsWith('缺口：'))
        .map(n => n.id),
    )
    const keepIds = new Set<string>(['report-root', ...gapNodes])
    for (const edge of graph.edges) {
      if (gapNodes.has(edge.to)) keepIds.add(edge.from)
    }
    return {
      title: graph.title,
      nodes: graph.nodes.filter(n => keepIds.has(n.id)),
      edges: graph.edges.filter(e => keepIds.has(e.from) && keepIds.has(e.to)),
    }
  }, [graph, onlyGaps])

  const activeNode =
    filteredGraph?.nodes.find(n => n.id === selectedId) ?? filteredGraph?.nodes[0]

  const relatedEdges = useMemo(() => {
    if (!filteredGraph || !activeNode) return []
    const byId = new Map(filteredGraph.nodes.map(n => [n.id, n]))
    return filteredGraph.edges
      .filter(e => e.from === activeNode.id || e.to === activeNode.id)
      .map(e => ({
        direction: e.from === activeNode.id ? 'out' : 'in',
        label: e.label || '关联',
        other: byId.get(e.from === activeNode.id ? e.to : e.from),
      }))
      .filter(item => Boolean(item.other))
  }, [filteredGraph, activeNode])

  return (
    <Dialog
      title={graph?.title ? `报告主干图 · ${graph.title}` : '报告主干图'}
      className="concept-dialog wb-report-graph-dialog"
      onClose={onClose}
    >
      {loading && <p className="dialog-empty" role="status">正在生成报告主干图…</p>}
      {error && (
        <div className="wb-dialog-pad">
          <Trouble retry={() => setAttempt(n => n + 1)}>{error}</Trouble>
        </div>
      )}
      {filteredGraph && !loading && (
        <>
          <div className="index-toolbar wb-rg-toolbar">
            <div className="wb-rg-meta">
              <span>
                <Network size={14} /> {graph?.nodes.length ?? 0} 个节点 · {graph?.edges.length ?? 0} 条关联
              </span>
              {gapCount > 0 && <span className="wb-badge wb-badge-gap">含 {gapCount} 处缺口</span>}
            </div>
            {gapCount > 0 && (
              <div className="segmented" aria-label="主干图筛选">
                <button
                  type="button"
                  className="quiet"
                  aria-pressed={!onlyGaps}
                  onClick={() => setOnlyGaps(false)}
                >
                  完整主干
                </button>
                <button
                  type="button"
                  className="quiet"
                  aria-pressed={onlyGaps}
                  onClick={() => setOnlyGaps(true)}
                >
                  仅看缺口
                </button>
              </div>
            )}
          </div>

          <div className="index-body wb-rg-body">
            <div className="wb-rg-stage">
              <Suspense fallback={<p className="dialog-empty" role="status">正在排布主干图…</p>}>
                <ArtifactGraphCanvas
                  graph={filteredGraph}
                  selectedId={activeNode?.id}
                  onSelect={setSelectedId}
                  ariaLabel="报告主干图画布"
                />
              </Suspense>
            </div>
            <section className="index-detail wb-rg-detail" aria-label="主干图节点详情">
              {activeNode ? (
                <div className="wb-rg-node-card">
                  <span className="eyebrow">
                    <GitBranch size={13} />
                    {activeNode.id.startsWith('gap:') || activeNode.label.startsWith('缺口：')
                      ? '待核实缺口'
                      : activeNode.citationId
                        ? '原著证据'
                        : activeNode.id.startsWith('chapter:')
                          ? '报告章节'
                          : activeNode.id === 'report-root'
                            ? '报告主题'
                            : '正文论点'}
                  </span>
                  <h3>{activeNode.label}</h3>
                  <div className="wb-action-btns">
                    {activeNode.citationId && (
                      <button
                        type="button"
                        className="solid wb-mini-btn"
                        onClick={() => onSource(activeNode.citationId!)}
                      >
                        <BookOpen size={14} />
                        <span>核验原文出处</span>
                      </button>
                    )}
                    {activeNode.target && (
                      <button
                        type="button"
                        className="outline wb-mini-btn"
                        onClick={() => onVisit(activeNode.target!)}
                      >
                        <ArrowUpRight size={14} />
                        <span>跳转到对应位置</span>
                      </button>
                    )}
                  </div>
                  {relatedEdges.length > 0 && (
                    <div className="wb-rg-relations">
                      <h4>关联节点</h4>
                      <ul>
                        {relatedEdges.map((item, index) => (
                          <li key={index}>
                            <button
                              type="button"
                              className="quiet wb-rg-rel-btn"
                              onClick={() => setSelectedId(item.other!.id)}
                            >
                              <small>{item.direction === 'out' ? `${item.label} →` : `← ${item.label}`}</small>
                              <span>{item.other!.label}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : (
                <p className="subtle">点击图中节点查看论点与原著证据。</p>
              )}

              <details className="wb-rg-nodelist">
                <summary>全部节点目录（{filteredGraph.nodes.length}）</summary>
                <ul>
                  {filteredGraph.nodes.map(node => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className={`quiet wb-rg-list-btn${node.id === activeNode?.id ? ' is-selected' : ''}`}
                        onClick={() => setSelectedId(node.id)}
                      >
                        {node.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            </section>
          </div>
        </>
      )}
    </Dialog>
  )
}
