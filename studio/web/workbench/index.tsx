import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, BookOpen, Check, Copy, Download, FileSpreadsheet, GitBranch, Network } from 'lucide-react'
import { tableDataToCSV, tableDataToMarkdown } from 'streamdown/core'
import { safeSliceText } from '../../shared/annotations'
import type { ReadingTarget } from '../../shared/location'
import type { ReaderGroup } from '../../shared/types'
import type {
  AgentAction,
  AppDestination,
  Artifact,
  EvidenceLink,
  PassageRange,
  ReportGraph,
  RewritePreview,
} from '../../shared/workbench'
import { messageOf } from '../api'
import { CitationLinks } from '../concepts'
import { Markdown } from '../markdown'
import { Dialog, Trouble } from '../ui'
import { ActionList } from './action-bar'
import { fetchArtifact, fetchReportGraph } from './api'
import { IllustrationView } from './illustration'
import { copyText, downloadCsv, renderKatexSafe } from './sanitize'
import { ArtifactSaveBar } from './save-bar'
import './workbench.css'

const MermaidView = lazy(() => import('./mermaid-view'))
const ArtifactGraphCanvas = lazy(() => import('./graph-canvas'))

export { ActionList } from './action-bar'
export { ArtifactSaveBar } from './save-bar'
export { ContextWorkbenchDialog, type ContextDialogTab } from './context-panel'

export const destinationLabel: Record<AppDestination, string> = {
  settings: '设置',
  commission: '新建书组委托',
  tasks: '编书委托',
  notes: '笔记与划线',
  search: '全文检索',
  graph: '概念与主干图',
  backup: '数据与备份',
}

export function passageRangeSummary(range?: PassageRange): string {
  if (!range?.parts.length) return ''
  if (range.parts.length === 1) return range.parts[0].text
  const first = safeSliceText(range.parts[0].text, 34)
  const last = safeSliceText(range.parts[range.parts.length - 1].text, 34)
  return `${first} … ${last}（共 ${range.parts.length} 段）`
}

export function EvidenceList({
  evidence,
  onVisit,
  onReadFallback,
}: {
  evidence: EvidenceLink[]
  onVisit?: (target: ReadingTarget) => void
  onReadFallback?: (target: Extract<ReadingTarget, { kind: 'reader' }>) => void
}) {
  if (!evidence.length) return null
  return (
    <div className="wb-evidence" aria-label="核验证据">
      <h4 className="wb-subhead">核验证据</h4>
      <div className="wb-evidence-list">
        {evidence.map((item, idx) => (
          <button
            type="button"
            key={`${item.label}:${idx}`}
            className="reference-link wb-evidence-link"
            onClick={() => {
              if (onVisit) onVisit(item.target)
              else if (item.target.kind === 'reader' && onReadFallback) onReadFallback(item.target)
            }}
          >
            <BookOpen size={14} />
            <span>{item.label}</span>
            <ArrowUpRight size={13} />
          </button>
        ))}
      </div>
    </div>
  )
}

export interface ArtifactViewProps {
  groupId: string
  artifact: Artifact
  onVisit?: (target: ReadingTarget) => void
  onSource?: (id: string) => void
  group?: ReaderGroup
  onChanged?: () => void
  onSavedAction?: (action: AgentAction) => void
  onAttach?: (artifact: Artifact) => void
  compact?: boolean
  showSave?: boolean
}

function TableArtifact({
  title,
  columns,
  rows,
}: {
  title: string
  columns: string[]
  rows: string[][]
}) {
  const [status, setStatus] = useState('')
  const data = useMemo(() => ({ headers: columns, rows }), [columns, rows])

  async function copy(kind: 'md' | 'csv') {
    const text = kind === 'csv' ? tableDataToCSV(data) : tableDataToMarkdown(data)
    const ok = await copyText(text)
    if (ok) {
      setStatus(kind === 'csv' ? '已复制 CSV' : '已复制表格')
      setTimeout(() => setStatus(''), 1800)
    }
  }

  return (
    <div className="wb-table-artifact">
      <div className="wb-table-tools">
        <button type="button" className="quiet wb-mini-btn" onClick={() => void copy('md')}>
          <Copy size={13} />
          <span>复制表格</span>
        </button>
        <button type="button" className="quiet wb-mini-btn" onClick={() => void copy('csv')}>
          <FileSpreadsheet size={13} />
          <span>复制 CSV</span>
        </button>
        <button
          type="button"
          className="quiet wb-mini-btn"
          onClick={() => downloadCsv(tableDataToCSV(data), title || 'table')}
        >
          <Download size={13} />
          <span>导出 CSV</span>
        </button>
        {status && (
          <span className="wb-inline-status" role="status">
            <Check size={12} />
            {status}
          </span>
        )}
      </div>
      <div className="table-scroll" tabIndex={0} role="region" aria-label={title || '对比表'}>
        <table className="wb-table">
          <thead>
            <tr>
              {columns.map((col, idx) => (
                <th key={idx} scope="col">{col}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                {columns.map((_, colIdx) => (
                  <td key={colIdx}>{row[colIdx] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function MathArtifact({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const html = useMemo(() => renderKatexSafe(text, true), [text])

  async function handleCopy() {
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  return (
    <div className="wb-math-artifact">
      <div className="wb-math-tools">
        <span className="wb-mermaid-tag">KaTeX 公式</span>
        <button type="button" className="quiet wb-mini-btn" onClick={() => void handleCopy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? '已复制公式' : '复制公式'}</span>
        </button>
      </div>
      <div className="wb-math-render" dangerouslySetInnerHTML={{ __html: html }} />
      <details className="wb-source-details">
        <summary>查看公式源码</summary>
        <pre className="wb-code-pre">{text}</pre>
      </details>
    </div>
  )
}

function GraphArtifact({
  title,
  graph,
  onVisit,
  onSource,
}: {
  title: string
  graph: Extract<Artifact['content'], { kind: 'graph' }>['graph']
  onVisit?: (target: ReadingTarget) => void
  onSource?: (id: string) => void
}) {
  const [selectedId, setSelectedId] = useState(graph.nodes[0]?.id || '')
  const selectedNode = graph.nodes.find(node => node.id === selectedId) ?? graph.nodes[0]

  return (
    <div className="wb-graph-artifact">
      <div className="wb-graph-stage">
        <Suspense fallback={<p className="subtle" role="status">正在排布图示节点…</p>}>
          <ArtifactGraphCanvas
            graph={graph}
            selectedId={selectedNode?.id}
            onSelect={setSelectedId}
            ariaLabel={title || '概念与论证图'}
          />
        </Suspense>
      </div>
      {selectedNode && (
        <div className="wb-graph-inspector" role="region" aria-label="所选节点">
          <strong>{selectedNode.label}</strong>
          <div className="wb-action-btns">
            {selectedNode.citationId && onSource && (
              <button
                type="button"
                className="quiet wb-mini-btn"
                onClick={() => onSource(selectedNode.citationId!)}
              >
                <BookOpen size={13} />
                <span>核验原文</span>
              </button>
            )}
            {selectedNode.target && onVisit && (
              <button
                type="button"
                className="quiet wb-mini-btn"
                onClick={() => onVisit(selectedNode.target!)}
              >
                <ArrowUpRight size={13} />
                <span>跳转定位</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function ArtifactView({
  groupId,
  artifact,
  onVisit,
  onSource,
  group,
  onChanged,
  onSavedAction,
  onAttach,
  compact = false,
  showSave = false,
}: ArtifactViewProps) {
  const [copiedMd, setCopiedMd] = useState(false)
  const { content } = artifact

  async function copyMarkdown() {
    if (content.kind !== 'markdown') return
    if (await copyText(content.text)) {
      setCopiedMd(true)
      setTimeout(() => setCopiedMd(false), 1800)
    }
  }

  return (
    <article className={`wb-artifact${compact ? ' is-compact' : ''}`} aria-label={artifact.title || '展示对象'}>
      <header className="wb-artifact-head">
        <h4>{artifact.title}</h4>
        {content.kind === 'markdown' && (
          <button type="button" className="quiet wb-mini-btn" onClick={() => void copyMarkdown()}>
            {copiedMd ? <Check size={13} /> : <Copy size={13} />}
            <span>{copiedMd ? '已复制' : '复制全文'}</span>
          </button>
        )}
      </header>

      <div className="wb-artifact-body">
        {content.kind === 'markdown' && <Markdown content={content.text} rich />}
        {content.kind === 'math' && <MathArtifact text={content.text} />}
        {content.kind === 'mermaid' && (
          <Suspense fallback={<p className="subtle" role="status">正在加载流程图组件…</p>}>
            <MermaidView code={content.text} title={artifact.title} />
          </Suspense>
        )}
        {content.kind === 'table' && (
          <TableArtifact title={artifact.title} columns={content.columns} rows={content.rows} />
        )}
        {content.kind === 'graph' && (
          <GraphArtifact
            title={artifact.title}
            graph={content.graph}
            onVisit={onVisit}
            onSource={onSource}
          />
        )}
        {content.kind === 'image' && (
          <IllustrationView groupId={groupId} image={content.image} title={artifact.title} />
        )}
      </div>

      {artifact.range?.parts.length ? (
        <div className="wb-artifact-range">
          <button
            type="button"
            className="quiet wb-mini-btn"
            onClick={() => {
              const first = artifact.range?.parts[0]
              if (first && onVisit) onVisit({ kind: 'reader', ...first })
            }}
            disabled={!onVisit}
          >
            <BookOpen size={13} />
            <span>{passageRangeSummary(artifact.range)}</span>
          </button>
        </div>
      ) : null}

      {artifact.citations.length > 0 && onSource && (
        <div className="wb-artifact-refs">
          {group ? (
            <CitationLinks ids={artifact.citations} group={group} onSource={onSource} />
          ) : (
            <div className="wb-ref-chips">
              {artifact.citations.map(cid => (
                <button
                  type="button"
                  key={cid}
                  className="reference-link"
                  onClick={() => onSource(cid)}
                >
                  <BookOpen size={14} />
                  <span>查看出处 {cid}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {showSave && (
        <ArtifactSaveBar
          groupId={groupId}
          artifactId={artifact.id}
          defaultTitle={artifact.title}
          range={artifact.range}
          onSavedAction={onSavedAction}
          onVisit={onVisit}
          onChanged={onChanged}
          onAttach={onAttach ? () => onAttach(artifact) : undefined}
          compact={compact}
        />
      )}
    </article>
  )
}

export interface SavedArtifactProps {
  groupId: string
  id: string
  onVisit?: (target: ReadingTarget) => void
  onSource?: (id: string) => void
  group?: ReaderGroup
  compact?: boolean
}

export function SavedArtifact({
  groupId,
  id,
  onVisit,
  onSource,
  group,
  compact = true,
}: SavedArtifactProps) {
  const [loaded, setLoaded] = useState<{ groupId: string; id: string; artifact: Artifact }>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void fetchArtifact(groupId, id, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setLoaded({ groupId, id, artifact: data })
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [groupId, id, attempt])

  const artifact = loaded?.groupId === groupId && loaded.id === id ? loaded.artifact : undefined
  if (error) {
    return <Trouble retry={() => setAttempt(n => n + 1)}>{error}</Trouble>
  }
  if (loading && !artifact) {
    return <p className="subtle" role="status">正在加载已保存展示…</p>
  }
  if (!artifact) return null

  return (
    <ArtifactView
      groupId={groupId}
      artifact={artifact}
      onVisit={onVisit}
      onSource={onSource}
      group={group}
      compact={compact}
      showSave={false}
    />
  )
}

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

export interface WorkbenchCanvasProps {
  group: ReaderGroup
  artifacts: Artifact[]
  actions: AgentAction[]
  evidence: EvidenceLink[]
  citations: string[]
  preview?: RewritePreview
  legacyCompare?: React.ReactNode
  previewCompare?: React.ReactNode
  onSource: (id: string) => void
  onVisit?: (target: ReadingTarget) => void
  onReadFallback?: (target: Extract<ReadingTarget, { kind: 'reader' }>) => void
  onActionUpdated?: (action: AgentAction) => void
  onSavedAction?: (action: AgentAction) => void
  onChanged?: () => void
  onAttachArtifact?: (artifact: Artifact) => void
}

export function WorkbenchCanvas({
  group,
  artifacts,
  actions,
  evidence,
  citations,
  preview,
  legacyCompare,
  previewCompare,
  onSource,
  onVisit,
  onReadFallback,
  onActionUpdated,
  onSavedAction,
  onChanged,
  onAttachArtifact,
}: WorkbenchCanvasProps) {
  const [selectedArtifactId, setSelectedArtifactId] = useState('')
  const activeArtifact =
    artifacts.find(item => item.id === selectedArtifactId) ?? artifacts[0]
  const hasMaterial = Boolean(
    artifacts.length ||
      actions.length ||
      evidence.length ||
      citations.length ||
      preview ||
      legacyCompare ||
      previewCompare,
  )

  return (
    <aside className="work-canvas wb-canvas" aria-label="读本材料" id="agent-material" tabIndex={-1}>
      <h3>读本材料</h3>
      {!hasMaterial ? (
        <>
          <p className="subtle">查看回复中的图表、展示对象、原文引用、操作回执与改写对比。</p>
          <div className="material-books">
            {group.books.map(book => (
              <div key={book.id}>
                <BookOpen size={15} />
                <span>{book.title}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="wb-canvas-stack">
          {artifacts.length > 0 && (
            <section className="wb-canvas-section" aria-label="展示画布">
              {artifacts.length > 1 && (
                <div className="wb-artifact-tabs" role="tablist" aria-label="切换展示对象">
                  {artifacts.map(item => (
                    <button
                      type="button"
                      key={item.id}
                      role="tab"
                      className="wb-artifact-tab"
                      aria-selected={item.id === activeArtifact?.id}
                      onClick={() => setSelectedArtifactId(item.id)}
                    >
                      {item.title}
                    </button>
                  ))}
                </div>
              )}
              {activeArtifact && (
                <ArtifactView
                  key={activeArtifact.id}
                  groupId={group.id}
                  artifact={activeArtifact}
                  group={group}
                  onVisit={onVisit}
                  onSource={onSource}
                  onChanged={onChanged}
                  onSavedAction={onSavedAction}
                  onAttach={group.workbench ? onAttachArtifact : undefined}
                  showSave={Boolean(group.workbench)}
                />
              )}
            </section>
          )}

          {previewCompare}
          {legacyCompare}

          {actions.length > 0 && (
            <ActionList
              groupId={group.id}
              actions={actions}
              onActionUpdated={onActionUpdated}
              onVisit={onVisit}
              onChanged={onChanged}
              heading="操作回执"
            />
          )}

          {evidence.length > 0 && (
            <EvidenceList
              evidence={evidence}
              onVisit={onVisit}
              onReadFallback={onReadFallback}
            />
          )}

          {citations.length > 0 && (
            <div className="canvas-citations">
              <h4>引用原文</h4>
              {citations.map(id => {
                const ref = group.citations[id]
                return (
                  ref && (
                    <section key={id}>
                      <CitationLinks ids={[id]} group={group} onSource={onSource} />
                      <blockquote>{ref.quote}</blockquote>
                    </section>
                  )
                )
              })}
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
