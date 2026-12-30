import type { KeyboardEvent } from 'react'
import { Download } from 'lucide-react'
import type { ResearchDetail, ResearchEntry, ResearchIndex, ResearchKind } from '../shared/archive'
import { RESEARCH_KIND_LABELS, RESEARCH_KINDS, researchSections } from '../shared/archive'
import type { ReadingTarget } from '../shared/location'
import type { Citation, ReaderGroup } from '../shared/types'
import {
  buildArchiveGraph,
  coverageItems,
  sectionHasLine,
  type ArchiveGraphFinding,
} from './research-archive-model'
import { Trouble } from './ui'

type EntryBody = ResearchEntry & {
  steps?: { text: string; citations: string[] }[]
  frameworks?: { name: string; text: string; citations: string[] }[]
  senseIds?: string[]
  findingIds?: string[]
}

interface ViewProps {
  group: ReaderGroup
  index: ResearchIndex
  kind: ResearchKind
  onKind(kind: ResearchKind): void
  selectedId: string
  onSelect(id: string): void
  detail: ResearchDetail | null
  detailLoading: boolean
  detailError: string
  onRetryDetail(): void
  onVisit(target: ReadingTarget): void
  onSource(id: string): void
  onOpenConcept?(id: string): void
  onDownloadAll(): void
  onDownloadOne(): void
  downloading: '' | 'all' | 'one'
  findingId: string
  onFinding(id: string): void
  notice: string
}

function citeOf(id: string, group: ReaderGroup, extra?: Record<string, Citation>) {
  return group.citations[id] ?? extra?.[id]
}

function CitationButton({ id, group, extra, onSource }: {
  id: string
  group: ReaderGroup
  extra?: Record<string, Citation>
  onSource(id: string): void
}) {
  const cite = citeOf(id, group, extra)
  if (!cite) return null
  const label = `${cite.label}：${cite.quote}`
  if (!group.citations[id]) {
    return <span className="ra-ref" title="这条出处还不能在原文视图中打开">{label}</span>
  }
  return <button type="button" className="ra-ref" onClick={() => onSource(id)}>{label}</button>
}

function FindingBlock({ finding, group, onSource, onSelect }: {
  finding: ArchiveGraphFinding
  group: ReaderGroup
  onSource(id: string): void
  onSelect(id: string): void
}) {
  return <div className="ra-finding" role="region" aria-label={`${finding.topicTitle}的${finding.type}`}>
    <p><span className={finding.adopted ? 'ra-badge' : 'ra-badge is-open'}>{finding.adopted ? '已采纳' : '未采纳'}</span>{finding.type} · {finding.explanation}</p>
    <div className="ra-refs">
      <CitationButton id={finding.leftRef} group={group} onSource={onSource} />
      {finding.rightRef !== finding.leftRef && <CitationButton id={finding.rightRef} group={group} onSource={onSource} />}
      <button type="button" className="quiet" onClick={() => onSelect(finding.topicId)}>打开专题</button>
    </div>
  </div>
}

export function ResearchArchiveView(props: ViewProps) {
  const {
    group, index, kind, onKind, selectedId, onSelect, detail, detailLoading, detailError, onRetryDetail,
    onVisit, onSource, onOpenConcept, onDownloadAll, onDownloadOne, downloading, findingId, onFinding, notice,
  } = props
  const graph = buildArchiveGraph(index, group.books, group.citations)
  const entries = index.entries.filter(entry => entry.kind === kind)
  const selected = index.entries.find(entry => entry.id === selectedId)
  const body = (detail?.entry.id === selectedId ? detail.entry : undefined) as EntryBody | undefined
  const topicFindings = selected?.kind === 'topic'
    ? graph.findings.filter(item => item.topicId === selected.id)
    : []

  function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
    const current = RESEARCH_KINDS.indexOf(kind)
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const step = event.key === 'ArrowRight' ? 1 : -1
    onKind(RESEARCH_KINDS[(current + step + RESEARCH_KINDS.length) % RESEARCH_KINDS.length])
  }

  return <>
    <div className="ra-tabs" role="tablist" aria-label="研究资料分类" onKeyDown={onTabKey}>
      {RESEARCH_KINDS.map(item => <button key={item} type="button" role="tab" id={`ra-tab-${item}`}
        aria-selected={item === kind} aria-controls="ra-browse" tabIndex={item === kind ? 0 : -1}
        onClick={() => onKind(item)}>{RESEARCH_KIND_LABELS[item]}</button>)}
    </div>
    <div className="ra-toolbar">
      <button type="button" className="quiet" onClick={onDownloadAll} disabled={downloading !== ''}>
        <Download size={15} />{downloading === 'all' ? '正在打包…' : '下载全部'}
      </button>
      <button type="button" className="quiet" onClick={onDownloadOne} disabled={!selected || downloading !== ''}>
        <Download size={15} />{downloading === 'one' ? '正在准备…' : '下载本条'}
      </button>
    </div>
    <div className="ra-scroll" id="ra-browse" role="tabpanel" aria-labelledby={`ra-tab-${kind}`} tabIndex={0}>
      {notice && <p className="ra-notice" role="status">{notice}</p>}
      {kind === 'overview' && <>
        <dl className="ra-coverage">
          {coverageItems(index.coverage).map(item => <div key={item.key}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
        </dl>
        <div className="ra-graph" role="group" aria-label="单书笔记与专题关系">
          {graph.overviewId && <button type="button" className="ra-node" aria-pressed={selectedId === graph.overviewId}
            onClick={() => onSelect(graph.overviewId!)}><small>总览</small><strong>{graph.overviewTitle}</strong></button>}
          {graph.books.length > 0 && <div className="ra-book-row" aria-label="原著">
            {graph.books.map(book => <button key={book.id} type="button" className="ra-node" disabled={!book.entryId}
              aria-pressed={book.entryId === selectedId} onClick={() => book.entryId && onSelect(book.entryId)}>
              <small>{book.author || '原著'}</small><strong>《{book.title}》</strong>
            </button>)}
          </div>}
          {graph.topics.map(topic => {
            const findings = graph.findings.filter(item => item.topicId === topic.id)
            const adopted = findings.filter(item => item.adopted).length
            return <article key={topic.id} className="ra-diagram">
              <header>
                <button type="button" className="ra-node ra-node-topic" aria-pressed={selectedId === topic.id} onClick={() => onSelect(topic.id)}>
                  <small>专题</small><strong>{topic.title}</strong>
                </button>
                <span>{adopted} 条已采纳 · {findings.length - adopted} 条未采纳</span>
              </header>
              <div className="ra-chip-row">
                {topic.bookIds.map(id => {
                  const book = graph.books.find(item => item.id === id)
                  return book ? <button key={id} type="button" className="quiet" disabled={!book.entryId}
                    onClick={() => book.entryId && onSelect(book.entryId)}>《{book.title}》</button> : null
                })}
              </div>
              <ul className="ra-findings">
                {findings.map(finding => <li key={finding.id}>
                  <button type="button" className={finding.adopted ? 'ra-edge is-adopted' : 'ra-edge'}
                    aria-pressed={findingId === finding.id}
                    aria-label={`${finding.topicTitle}：${finding.leftBookTitle ?? '一侧'}与${finding.rightBookTitle ?? '另一侧'}的${finding.type}，${finding.adopted ? '已采纳' : '未采纳'}。${finding.leftLabel ?? ''} ${finding.leftQuote ?? ''}；${finding.rightLabel ?? ''} ${finding.rightQuote ?? ''}`}
                    onClick={() => onFinding(finding.id)}>
                    <span>{finding.leftBookTitle ? `《${finding.leftBookTitle}》` : '一侧'}</span>
                    <strong>{finding.type}</strong>
                    <span>{finding.rightBookTitle ? `《${finding.rightBookTitle}》` : '另一侧'}</span>
                    <em>{finding.adopted ? '已采纳' : '未采纳'}</em>
                  </button>
                  {findingId === finding.id && <FindingBlock finding={finding} group={group} onSource={onSource} onSelect={onSelect} />}
                </li>)}
              </ul>
            </article>
          })}
          {!graph.topics.length && <p className="subtle">还没有可连成关系的专题。</p>}
        </div>
      </>}
      <div className="ra-columns">
        <ul className="ra-list" aria-label={`${RESEARCH_KIND_LABELS[kind]}条目`}>
          {entries.length === 0 && <li><p className="subtle">这一类还没有研究条目。</p></li>}
          {entries.map(entry => <li key={entry.id}>
            <button type="button" aria-current={entry.id === selectedId ? 'true' : undefined} onClick={() => onSelect(entry.id)}>
              <span>{entry.title}</span>
              <small>{entry.bookIds.map(id => group.books.find(book => book.id === id)?.title).filter(Boolean).join('、')}</small>
            </button>
          </li>)}
        </ul>
        <article className="ra-detail" aria-live="polite" aria-label="研究条目">
          {!selected && <p className="subtle">选择一条资料，查看论证、章节和原文。</p>}
          {selected && <>
            <p className="ra-kicker">{RESEARCH_KIND_LABELS[selected.kind]}</p>
            <h3 tabIndex={-1}>{selected.title}</h3>
            {detailLoading && <p className="subtle" role="status">正在读取这条资料…</p>}
            {detailError && <Trouble retry={onRetryDetail}>{detailError}</Trouble>}
            {body && <>
              {body.senseIds && body.senseIds.length > 0 && <div className="ra-section">
                <h4>对应词义</h4>
                <div className="ra-chip-row">{body.senseIds.map(id => {
                  const concept = group.concepts.find(item => item.id === id)
                  return concept && onOpenConcept
                    ? <button key={id} type="button" className="quiet" onClick={() => onOpenConcept(id)}>{concept.title}</button>
                    : <span key={id} className="subtle">{concept?.title ?? id}</span>
                })}</div>
              </div>}
              {researchSections(body, topicFindings).map((section, sectionIndex) => <section key={`${sectionIndex}:${section.title}`} className="ra-section">
                {section.title && <h4>{section.title}</h4>}
                {section.lines.map((line, index) => <div key={`${section.title}:${index}`} className={line.gap ? 'ra-gap' : 'ra-line'}>
                  {line.gap && <span className="ra-badge is-open">缺口</span>}
                  <p>{line.text}</p>
                  {line.citations.length > 0 && <div className="ra-refs">{line.citations.map(id =>
                    <CitationButton key={id} id={id} group={group} extra={detail?.citations} onSource={onSource} />)}</div>}
                </div>)}
              </section>)}
              {body.steps && body.steps.some(step => !sectionHasLine(body.sections, step.text)) && <section className="ra-section"><h4>论证</h4>
                {body.steps.filter(step => !sectionHasLine(body.sections, step.text)).map((step, index) => <div key={index} className="ra-line"><p>{step.text}</p>
                  <div className="ra-refs">{step.citations.map(id => <CitationButton key={id} id={id} group={group} extra={detail?.citations} onSource={onSource} />)}</div>
                </div>)}
              </section>}
              {body.frameworks && body.frameworks.some(frame => !sectionHasLine(body.sections, frame.text)) && <section className="ra-section"><h4>可复用框架</h4>
                {body.frameworks.filter(frame => !sectionHasLine(body.sections, frame.text)).map(frame => <div key={frame.name} className="ra-line"><p><strong>{frame.name}</strong> {frame.text}</p>
                  <div className="ra-refs">{frame.citations.map(id => <CitationButton key={id} id={id} group={group} extra={detail?.citations} onSource={onSource} />)}</div>
                </div>)}
              </section>}
              {topicFindings.length > 0 && <section className="ra-section"><h4>对照判断</h4>
                {topicFindings.map(finding => <FindingBlock key={finding.id} finding={finding} group={group} onSource={onSource} onSelect={onSelect} />)}
              </section>}
              {body.locations.length > 0 && <section className="ra-section"><h4>读本位置</h4>
                <div className="ra-refs">{body.locations.map(location => {
                  const chapter = group.chapters.find(item => item.id === location.chapterId)
                  const block = chapter?.blocks.find(item => item.id === location.blockId)
                  const preview = block?.text.slice(0, 28)
                  return <button key={`${location.chapterId}:${location.blockId}`} type="button" className="ra-link"
                    onClick={() => onVisit({ kind: 'block', chapterId: location.chapterId, blockId: location.blockId })}>
                    {chapter?.title ?? '章节'}{preview ? ` · ${preview}` : ''}
                  </button>
                })}</div>
              </section>}
              {selected.related.length > 0 && <section className="ra-section"><h4>相关条目</h4>
                <div className="ra-related">{selected.related.map(id => {
                  const related = index.entries.find(item => item.id === id)
                  return related && <button key={id} type="button" className="ra-link" onClick={() => onSelect(related.id)}>
                    {RESEARCH_KIND_LABELS[related.kind]} · {related.title}
                  </button>
                })}</div>
              </section>}
            </>}
          </>}
        </article>
      </div>
    </div>
  </>
}
