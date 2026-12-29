import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ArrowLeft, ArrowRight, BookOpen, ChevronRight, List, Network, Search, X } from 'lucide-react'
import type { Citation, Concept, ReaderGroup } from '../shared/types'
import { api, groupApi, messageOf } from './api'
import { localConcepts, relationships, topicConcepts } from './graph-scope'
import type { SourcePage } from '../shared/types'
import { SourceImage } from './source-image'
import { Dialog, Trouble } from './ui'

const ConceptGraph = lazy(() => import('./graph'))

export type OpenCitation = (id: string) => void
export type ConceptPlace = { chapterId: string; blockId: string }

export function CitationLinks({ ids, group, onSource }: { ids: string[]; group: ReaderGroup; onSource: OpenCitation }) {
  const refs = ids.map(id => group.citations[id]).filter(Boolean)
  const common = refs.length > 1 && refs.every(ref => ref.label === refs[0].label)
  return <>{common && <div className="reference-source">{refs[0].label}</div>}
    {refs.map(ref => <button className="reference-link" key={ref.id} title={ref.quote} onClick={() => onSource(ref.id)}>
      <BookOpen size={15} /><span>{common ? ref.quote : ref.label}</span><ChevronRight size={14} />
    </button>)}
  </>
}

function ConceptText({ concept, group, onSource, onLocate, onOpen }: {
  concept: Concept; group: ReaderGroup; onSource: OpenCitation; onLocate?: () => void; onOpen?: (id: string) => void
}) {
  const book = group.books.find(entry => entry.id === concept.bookId)
  return <div className="concept-text">
    {book && <div className="concept-book">《{book.title}》{book.author && ` · ${book.author}`}</div>}
    <p>{concept.definition}</p>
    {concept.example && <p className="concept-note"><strong>例子</strong>{concept.example}</p>}
    {concept.distinction && <p className="concept-note"><strong>辨析</strong>{concept.distinction}</p>}
    {concept.citations.length > 0 && <div className="concept-refs"><h4>查原文</h4><CitationLinks ids={concept.citations} group={group} onSource={onSource} /></div>}
    {concept.aliases.length > 0 && <details className="concept-alias"><summary>其他名称与原文术语</summary>{concept.aliases.join('、')}</details>}
    {onLocate && <button className="quiet return-term" onClick={onLocate}><ArrowRight size={15} />在读本中查看</button>}
    {onOpen && concept.links.length > 0 && <div className="related-terms"><h4>相关概念</h4>{concept.links.map(link => {
      const other = group.concepts.find(entry => entry.id === link.to)
      return other && <button className="quiet" key={`${link.type}:${link.to}`} onClick={() => onOpen(other.id)}>{other.title}<span>{link.type}</span></button>
    })}</div>}
  </div>
}

export interface Peek {
  trigger: HTMLButtonElement
  ids: string[]
  term: string
}

export function ConceptPeek({ peek, group, onSource, onClose, onIndex }: {
  peek: Peek; group: ReaderGroup; onSource: OpenCitation; onClose: () => void; onIndex: (id: string) => void
}) {
  const choices = peek.ids.flatMap(id => group.concepts.find(concept => concept.id === id) ?? [])
  const [selected, setSelected] = useState(choices.length === 1 ? choices[0].id : '')
  const selectedConcept = choices.find(concept => concept.id === selected)
  const panel = useRef<HTMLElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    function place() {
      const element = panel.current
      if (!element) return
      const anchor = peek.trigger.getBoundingClientRect()
      const reading = peek.trigger.closest('.reading-scroll')?.getBoundingClientRect()
      if (reading && (anchor.bottom < reading.top || anchor.top > reading.bottom) && !document.querySelector('dialog[open]')) {
        close.current()
        return
      }
      const width = element.offsetWidth
      const left = anchor.left - width - 14
      const right = anchor.right + 14
      const bottom = window.innerHeight - 12
      const top = Math.max(12, (reading?.top || 0) + 8)
      const side = right + width <= window.innerWidth - 12 ? right : left >= 12 ? left : undefined
      const below = bottom - anchor.bottom - 8
      const above = anchor.top - top - 8
      const verticalRoom = Math.max(above, below)
      const beside = side !== undefined && Math.min(element.scrollHeight + 2, 640) > verticalRoom
      // Place tall cards beside the word. In a narrow window use the larger free half.
      const maxHeight = Math.min(640, beside ? bottom - top : Math.max(150, verticalRoom))
      element.style.maxHeight = maxHeight + 'px'
      const height = element.offsetHeight
      const x = beside ? side! : Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12))
      const y = beside ? anchor.top - 45 : below >= height || below >= above ? anchor.bottom + 8 : anchor.top - height - 8
      element.style.left = x + 'px'
      element.style.top = Math.max(12, Math.min(Math.max(y, top), bottom - height)) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    if (panel.current) observer.observe(panel.current)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [peek])
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || panel.current?.contains(event.target) || peek.trigger.contains(event.target)) return
      if (document.querySelector('dialog[open]')) return
      close.current()
    }
    document.addEventListener('pointerdown', dismiss)
    panel.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      if (document.activeElement === document.body || panel.current?.contains(document.activeElement)) peek.trigger.focus({ preventScroll: true })
    }
  }, [peek])
  return <aside className="term-peek" ref={panel} aria-label="概念词卡" data-peek>
    <div className="peek-top"><span>{choices.length > 1 ? '同词辨析' : '概念词卡'}</span><button className="icon-btn small" aria-label="关闭词卡" onClick={onClose}><X size={17} /></button></div>
    <h3>{selectedConcept?.title || peek.term}</h3>
    {choices.length > 1 && <div className="sense-list" aria-label="选择此处的词义">{choices.map(concept => {
      const book = group.books.find(entry => entry.id === concept.bookId)
      return <button key={concept.id} className={concept.id === selected ? 'chosen' : ''} aria-pressed={concept.id === selected} onClick={() => setSelected(concept.id)}>
        <span>{concept.title}</span><small>{book ? `《${book.title}》${book.author ? ` · ${book.author}` : ''}` : concept.definition.slice(0, 24)}</small>
      </button>
    })}</div>}
    {selectedConcept && <><ConceptText concept={selectedConcept} group={group} onSource={onSource} />
      <button className="quiet peek-index" onClick={() => onIndex(selectedConcept.id)}><Network size={15} />在概念图中查看</button></>}
  </aside>
}

export function ConceptIndex({ group, initial, onClose, onSource, onJump, places }: {
  group: ReaderGroup; initial?: string; onClose: () => void; onSource: OpenCitation;
  onJump: (place: ConceptPlace) => void; places: Map<string, ConceptPlace>
}) {
  const [tab, setTab] = useState<'list' | 'graph'>(initial ? 'graph' : 'list')
  const firstLinked = group.concepts.find(concept => concept.links.length)?.id || group.concepts[0]?.id || ''
  const [selected, setSelected] = useState(initial || firstLinked)
  const [center, setCenter] = useState(initial || firstLinked)
  const [depth, setDepth] = useState(1)
  const defaultLocal = group.format === 'reader' ? Boolean(initial) : group.concepts.length > 12
  const [scope, setScope] = useState<'global' | 'topic' | 'local'>(defaultLocal ? 'local' : 'global')
  const [topic, setTopic] = useState('')
  const [edgeId, setEdgeId] = useState('')
  const [query, setQuery] = useState('')
  const books = useMemo(() => new Map(group.books.map(book => [book.id, book])), [group.books])
  const links = useMemo(() => relationships(group.concepts), [group.concepts])
  const concepts = useMemo(() => new Map(group.concepts.map(concept => [concept.id, concept])), [group.concepts])
  const topics = useMemo(() => group.chapters.map(chapter => ({ id: chapter.id, title: chapter.title, concepts: topicConcepts(chapter) }))
    .filter(chapter => [...chapter.concepts].some(id => concepts.has(id))), [group.chapters, concepts])
  const selectedTopic = topics.find(item => item.id === topic) || topics[0]
  const graph = useMemo(() => {
    const included = scope === 'local' ? localConcepts(center, depth, links) : scope === 'topic' ? selectedTopic?.concepts : undefined
    return {
      concepts: included ? group.concepts.filter(concept => included.has(concept.id)) : group.concepts,
      links: included ? links.filter(link => included.has(link.source) && included.has(link.target)) : links,
    }
  }, [group.concepts, scope, center, depth, links, selectedTopic])
  const edge = graph.links.find(link => link.id === edgeId)
  const needle = query.trim().toLocaleLowerCase()
  const visible = group.concepts.filter(concept => [concept.title, ...concept.aliases, books.get(concept.bookId)?.title, books.get(concept.bookId)?.author]
    .some(value => value?.toLocaleLowerCase().includes(needle)))
  const concept = concepts.get(selected)
  const place = concept && places.get(concept.id)
  const select = (id: string) => { setSelected(id); setEdgeId('') }
  const open = (id: string) => { select(id); setCenter(id); setDepth(1) }
  const setView = (view: 'list' | 'graph') => { if (view === 'graph') setCenter(selected); setEdgeId(''); setTab(view) }
  const changeScope = (next: typeof scope) => {
    setScope(next); setEdgeId('')
    if (next === 'local') setCenter(selected)
    if (next === 'topic' && selectedTopic && !selectedTopic.concepts.has(selected)) {
      setSelected([...selectedTopic.concepts].find(id => concepts.has(id)) || '')
    }
  }
  function edgeTitle(link: typeof links[number]) {
    return `${concepts.get(link.source)?.title} ${link.directed ? '→' : '—'} ${concepts.get(link.target)?.title} · ${link.label}`
  }
  return <Dialog title="概念索引" className="concept-dialog" onClose={onClose}>
    {group.concepts.length === 0 ? <p className="dialog-empty">这部读本暂无概念卡。</p> : <>
      <div className="index-toolbar">
        <div className="segmented" aria-label="概念视图">
          <button className="quiet" aria-pressed={tab === 'list'} onClick={() => setView('list')}><List size={16} />概念列表</button>
          <button className="quiet" aria-pressed={tab === 'graph'} onClick={() => setView('graph')}><Network size={16} />关系图</button>
        </div>
        {tab === 'graph' && <div className="graph-scope">
          <label>图谱范围<select value={scope} onChange={event => changeScope(event.target.value as typeof scope)}>
            <option value="global">全局</option><option value="topic" disabled={!topics.length}>按主题</option><option value="local">局部</option>
          </select></label>
          {scope === 'topic' && selectedTopic && <label>主题<select value={selectedTopic.id} onChange={event => {
            const next = topics.find(item => item.id === event.target.value)
            setTopic(event.target.value); setEdgeId('')
            if (next && !next.concepts.has(selected)) setSelected([...next.concepts].find(id => concepts.has(id)) || '')
          }}>{topics.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>}
          {scope === 'local' && <>
            <button className="quiet scope-btn" onClick={() => { setCenter(selected); setDepth(depth === 1 ? 2 : 1); setEdgeId('') }}>
              {depth === 1 ? '展开两层关系' : '收起外围关系'}
            </button>
            {selected !== center && <button className="quiet scope-btn" onClick={() => { setCenter(selected); setEdgeId('') }}>以所选概念为中心</button>}
          </>}
        </div>}
      </div>
      <div className="index-body">
        {tab === 'list' ? <div className="index-list">
          <label className="search-box"><Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索概念、书名或作者" aria-label="搜索概念" /></label>
          <div className="term-results">{visible.length === 0 && <p className="dialog-empty">没有找到相关概念。</p>}
            {visible.map(item => <button key={item.id} aria-pressed={selected === item.id} onClick={() => open(item.id)}>
              <span>{item.title}</span><small>{books.get(item.bookId)?.title}</small><ChevronRight size={15} />
            </button>)}
          </div>
        </div> : <Suspense fallback={<p role="status">正在打开关系图…</p>}>
          <ConceptGraph concepts={graph.concepts} links={graph.links} selected={selected} onSelect={select} onEdge={setEdgeId} />
        </Suspense>}
        <section className="index-detail" aria-label={edge ? '关系依据' : '所选概念'}>
          {tab === 'graph' && graph.links.length > 0 && <label className="graph-relationship-picker">关系依据<select aria-label="关系依据" value={edge?.id ?? ''} onChange={event => setEdgeId(event.target.value)}>
            <option value="">选择一条关系</option>
            {graph.links.map(link => <option key={link.id} value={link.id}>{edgeTitle(link)}</option>)}
          </select></label>}
          {edge ? <div className="concept-text">
            <h3>{edgeTitle(edge)}</h3>
            {edge.explanation && <p>{edge.explanation}</p>}
            {edge.citations.some(id => group.citations[id])
              ? <div className="concept-refs"><h4>关系出处</h4><CitationLinks ids={edge.citations} group={group} onSource={onSource} /></div>
              : <p className="subtle">这条关系暂无可定位的原文出处。</p>}
          </div> : concept && <><h3>{concept.title}</h3>
            <ConceptText concept={concept} group={group} onSource={onSource} onLocate={place ? () => onJump(place) : undefined} onOpen={open} />
          </>}
        </section>
      </div>
    </>}
  </Dialog>
}

export function SourceView({ group, citation, fromLookup, onClose }: { group: ReaderGroup; citation: Citation; fromLookup: boolean; onClose: () => void }) {
  const [at, setAt] = useState(citation.block)
  const [pages, setPages] = useState<SourcePage[]>([])
  const [image, setImage] = useState<number>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)
  const [shown, setShown] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const highlight = useRef<HTMLElement>(null)
  const preserve = useRef<{ index: number; top: number } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setLoading(true)
    api<SourcePage>(`${groupApi(group.id)}/sources/${encodeURIComponent(citation.sourceId)}?at=${at}`, { signal: controller.signal })
      .then(page => setPages(current => [...current, page]))
      .catch(error => { if (!controller.signal.aborted) setError(messageOf(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [at, citation.sourceId, group.id, retry])
  useLayoutEffect(() => {
    const box = content.current
    if (!box || !pages.length) return
    if (preserve.current) {
      const anchor = box.querySelector(`[data-source-block="${preserve.current.index}"]`)
      if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - preserve.current.top
      preserve.current = null
    }
    if (!shown) {
      const target = highlight.current || box.querySelector<HTMLElement>(`[data-source-block="${citation.block}"]`)
      if (target) box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 100
      setShown(true)
    }
  }, [pages, shown, citation.block])
  const blocks = new Map<number, SourcePage['blocks'][number]>()
  pages.forEach(page => page.blocks.forEach((block, index) => blocks.set(page.start + index, block)))
  const ordered = [...blocks].sort(([a], [b]) => a - b)
  const first = ordered[0]?.[0] ?? 0
  const end = (ordered.at(-1)?.[0] ?? -1) + 1
  const page = pages[0]
  const book = group.books.find(item => item.id === citation.bookId)
  function loadEarlier() {
    const anchor = content.current?.querySelector(`[data-source-block="${first}"]`)
    if (anchor) preserve.current = { index: first, top: anchor.getBoundingClientRect().top }
    setAt(first - 1)
  }
  function textAt(index: number, value: string): ReactNode {
    if (citation.block !== index || !citation.quote) return value
    const matches = value.slice(citation.offset, citation.offset + citation.quote.length) === citation.quote
    const start = matches ? citation.offset : value.indexOf(citation.quote)
    if (start < 0) return value
    return <>{value.slice(0, start)}<mark ref={highlight}>{citation.quote}</mark>{value.slice(start + citation.quote.length)}</>
  }
  return <Dialog title="原文核验" className="source-dialog" onClose={onClose}>
    <div className="source-content" ref={content} tabIndex={0} aria-label="原文上下文">
      <div className="source-paper"><p className="eyebrow">{book?.author || '原著'}</p><h3>{page?.title || citation.label}</h3>
        {first > 0 && <button className="quiet source-more" disabled={loading} onClick={loadEarlier}>加载上文</button>}
        {ordered.map(([index, block]) => <div key={index} data-source-block={index} className={`source-block${citation.block === index ? ' source-target' : ''}`}>
          {(block.label || block.page || block.ocr) && <small>{[block.label, block.page && `第 ${block.page} 页`, block.ocr && 'OCR 识别'].filter(Boolean).join(' · ')}</small>}
          <p>{textAt(index, block.text)}</p>
          {block.page && <button className="quiet" onClick={() => setImage(block.page)}>看原页</button>}
        </div>)}
        {page && end < page.total && <button className="quiet source-more" disabled={loading} onClick={() => setAt(end)}>加载下文</button>}
        {loading && <p className="subtle" role="status">正在读取原文…</p>}
        {error && <Trouble retry={() => setRetry(value => value + 1)}>{error}</Trouble>}
      </div>
    </div>
    <footer className="source-footer"><button className="quiet" onClick={onClose}><ArrowLeft size={16} />返回{fromLookup ? '查阅' : '读本'}</button>{page && <small>原文第 {citation.block + 1} 段 / {page.total} 段</small>}</footer>
    {image !== undefined && <SourceImage id={group.id} bookId={group.format === 'reader' ? citation.sourceId : citation.bookId} page={image} onClose={() => setImage(undefined)} />}
  </Dialog>
}
