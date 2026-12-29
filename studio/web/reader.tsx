import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, BookOpen, Check, ChevronRight, List, Network, PanelLeftClose, Send, Sparkles, Type, Undo2 } from 'lucide-react'
import type { Chapter, Paragraph, Passage, ReaderGroup, ReadingPosition } from '../shared/types'
import { AgentPanel, useAgent } from './agent'
import { api, change, groupApi, messageOf } from './api'
import { ConceptIndex, ConceptPeek, SourceView } from './concepts'
import type { ConceptPlace, Peek } from './concepts'
import { Brand, Dialog, Trouble } from './ui'
import { Markdown } from './markdown'
import { ReadingControls, SettingsButton, SettingsDialog } from './settings'
import type { Preferences, SettingsProps } from './settings'
import { chapterCount, chapterLabel } from './volume'
import type { CommissionSeed } from './commission-files'
import { ResearchGaps, ResearchTopics } from './research-progress'

const localProgress = new Map<string, ReadingPosition>()
const progressWrites = new Map<string, Promise<unknown>>()

function saveProgress(groupId: string, position: ReadingPosition) {
  const previous = progressWrites.get(groupId) || Promise.resolve()
  const write = previous.catch(() => undefined).then(() => change<ReadingPosition>(`${groupApi(groupId)}/progress`, 'PUT', position, { keepalive: true }))
  progressWrites.set(groupId, write)
  void write.finally(() => { if (progressWrites.get(groupId) === write) progressWrites.delete(groupId) }).catch(() => undefined)
  return write
}

function samePlace(left?: ReadingPosition, right?: ReadingPosition) {
  return left?.chapterId === right?.chapterId && left?.blockId === right?.blockId && left?.offset === right?.offset && left?.percent === right?.percent
}

function readingText(node: Node | null) {
  return (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-reading-text]')
}

function withinText(element: HTMLElement, node: Node, offset: number) {
  const range = document.createRange()
  range.setStart(element, 0)
  range.setEnd(node, offset)
  return range.toString().length
}

function charRect(element: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node) {
    const length = node.textContent?.length ?? 0
    if (offset < length) {
      const range = document.createRange()
      range.setStart(node, offset)
      range.setEnd(node, Math.min(length, offset + 1))
      return range.getBoundingClientRect()
    }
    offset -= length
    node = walker.nextNode()
  }
  return element.getBoundingClientRect()
}

function align(scroller: HTMLElement, target: HTMLElement, offset: number, relativeTop = 24) {
  const text = target.querySelector<HTMLElement>('[data-reading-text]')
  const rect = text && offset > 0 ? charRect(text, offset) : target.getBoundingClientRect()
  scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - relativeTop
}

function readingAnchor(box: HTMLElement, previous?: ReadingPosition) {
  const blocks = box.querySelectorAll<HTMLElement>('[data-reading-block]')
  if (!blocks.length) return
  const frame = box.getBoundingClientRect()
  const top = frame.top + 25
  let low = 0
  let high = blocks.length - 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (blocks[middle].getBoundingClientRect().bottom <= top) low = middle + 1
    else high = middle
  }
  const maximum = Math.max(0, box.scrollHeight - box.clientHeight)
  const atEnd = maximum > 2 && maximum - box.scrollTop < 1
  const percent = atEnd ? 100 : Math.min(99, Math.max(0, Math.floor(box.scrollTop / Math.max(maximum, 1) * 100)))
  const block = atEnd ? blocks[blocks.length - 1] : blocks[low]
  const text = block.querySelector<HTMLElement>('[data-reading-text]')
  const textRect = text?.getBoundingClientRect()
  let offset = atEnd ? text?.textContent?.length || 0 : 0
  if (!atEnd && text && textRect && textRect.top < top && top < textRect.bottom) {
    const caret = document.caretRangeFromPoint?.(textRect.left + 2, top)
    if (caret && text.contains(caret.startContainer)) {
      offset = withinText(text, caret.startContainer, caret.startOffset)
    } else if (previous && previous.blockId === block.dataset.readingBlock && previous.chapterId === block.dataset.chapter) {
      // A modal or the workbench prevents hit testing the text behind it.
      offset = Math.min(previous.offset, text.textContent?.length ?? 0)
    }
  }
  const rect = text && offset ? charRect(text, offset) : block.getBoundingClientRect()
  return { position: { chapterId: block.dataset.chapter || '', blockId: block.dataset.readingBlock || '', offset, percent },
    relativeTop: rect.top - frame.top, scrollTop: box.scrollTop }
}

function selectionIn(scroller: HTMLElement) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  const text = readingText(range.startContainer)
  if (!text || text !== readingText(range.endContainer) || !scroller.contains(text)) return
  const block = text.closest<HTMLElement>('[data-reading-block]')
  if (!block?.dataset.chapter || !block.dataset.readingBlock || block.dataset.kind !== 'p') return
  const from = withinText(text, range.startContainer, range.startOffset)
  const to = withinText(text, range.endContainer, range.endOffset)
  const fragment = text.textContent?.slice(from, to) || ''
  if (!fragment.trim()) return
  const rect = range.getBoundingClientRect()
  return { passage: { chapterId: block.dataset.chapter, blockId: block.dataset.readingBlock, from, to, text: fragment }, rect }
}

const ParagraphView = memo(function ParagraphView({ block, chapterId, located, citations, onConcept, onSource, onUndo }: {
  block: Paragraph; chapterId: string; located: boolean; citations: Record<string, number>; onConcept: (peek: Peek) => void;
  onSource: (id: string) => void; onUndo: (chapterId: string, block: Paragraph) => void
}) {
  let last = 0
  const terms = block.terms.map(term => {
    const before = block.text.slice(last, term.from)
    const text = block.text.slice(term.from, term.to)
    last = term.to
    return <Fragment key={`${term.from}:${term.to}`}>{before}<button className="inline-term" onClick={event => onConcept({ trigger: event.currentTarget, ids: term.ids, term: text })} aria-haspopup="true">{text}</button></Fragment>
  })
  const text = <span data-reading-text>{terms}{block.text.slice(last)}</span>
  const refs = block.citations.map(id => citations[id] && <sup key={id}><button className="citation" aria-label={`核验引文 ${citations[id]}`} onClick={() => onSource(id)}>{citations[id]}</button></sup>)
  const rich = block.markdown && block.markdown !== block.text && (!terms.length || block.kind === 'table' || block.kind === 'list')
  return <div className={`reader-block block-${block.kind}${located ? ' located' : ''}`} data-reading-block={block.id} data-chapter={chapterId} data-kind={rich ? 'rich' : block.kind} tabIndex={-1}>
    {rich ? <><Markdown content={block.markdown || ''} />{refs}</>
      : block.kind === 'h2' ? <h3>{text}{refs}</h3>
      : block.kind === 'h3' ? <h4>{text}{refs}</h4>
      : block.kind === 'quote' ? <blockquote>{text}{refs}</blockquote>
      : <p>{text}{refs}</p>}
    {block.edited && <button className="quiet undo-button" onClick={() => onUndo(chapterId, block)}><Undo2 size={14} />撤销改写</button>}
  </div>
})

type ReaderProps = { id: string; work: boolean; initialAgent: boolean; settings: SettingsProps;
  light?: boolean; onCommission?: (seed: CommissionSeed) => void; onTasks?: () => void;
  onWork: () => void; onRead: () => void; onProgress: (id: string, position: ReadingPosition) => void }

export function ReaderSpace(props: ReaderProps) {
  const [group, setGroup] = useState<ReaderGroup & { light?: boolean }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<ReaderGroup & { light?: boolean }>(groupApi(props.id), { signal: controller.signal })
      .then(data => setGroup({ ...data, progress: localProgress.get(props.id) || data.progress }))
      .catch(error => { if (!controller.signal.aborted) setError(messageOf(error)) })
    return () => controller.abort()
  }, [props.id, retry])
  if (!group) return <div className="loading-screen"><header className="topbar"><Brand /></header><div className="loading-body">
    {error ? <Trouble retry={() => setRetry(value => value + 1)}>{error}</Trouble> : <p role="status">正在打开读本…</p>}
    <a className="quiet" href="#"><ArrowLeft size={16} />返回书架</a>
  </div></div>
  return <Reader {...props} group={group} setGroup={setGroup} />
}

function Reader({ id, group, setGroup, work, initialAgent, settings, onWork, onRead, onProgress, onCommission, onTasks, light }:
  ReaderProps & { group: ReaderGroup & { light?: boolean }; setGroup: React.Dispatch<React.SetStateAction<(ReaderGroup & { light?: boolean }) | undefined>> }) {
  const { main, prefs, onPrefs } = settings
  const [settingsOpen, setSettingsOpen] = useState(false)
  const agent = useAgent(id, settings.agent.value, settings.models.value, Boolean(onCommission))
  const [side, setSide] = useState(initialAgent || work)
  const [sideOpenOnMobile, setSideOpenOnMobile] = useState(initialAgent)
  const [toc, setToc] = useState(true)
  const [mobileToc, setMobileToc] = useState(false)
  const [readerPrefs, setReaderPrefs] = useState(false)
  const [index, setIndex] = useState<{ id?: string }>()
  const [peek, setPeek] = useState<Peek>()
  const [citationId, setCitationId] = useState('')
  const [selected, setSelected] = useState<ReturnType<typeof selectionIn>>()
  const [focusMark, setFocusMark] = useState<ConceptPlace>()
  const [active, setActive] = useState(group.progress?.chapterId || group.chapters[0]?.id)
  const [percent, setPercent] = useState(Math.round(group.progress?.percent || 0))
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [progressError, setProgressError] = useState(false)
  const scroller = useRef<HTMLElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const agentTrigger = useRef<HTMLButtonElement>(null)
  const sideClose = useRef<HTMLButtonElement>(null)
  const workClose = useRef<HTMLButtonElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const chapterTrigger = useRef<HTMLButtonElement>(null)
  const progress = useRef(group.progress)
  const lastSaved = useRef(group.progress)
  const queued = useRef<ReadingPosition>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const frame = useRef(0)
  const writing = useRef(false)
  const initialized = useRef(false)
  const lastLayout = useRef<ReturnType<typeof readingAnchor>>(undefined)
  const wasWork = useRef(work)
  const refreshPosition = useRef<() => void>(() => undefined)
  const getBlock = (portion: ConceptPlace) => scroller.current?.querySelector<HTMLElement>(`[data-chapter="${CSS.escape(portion.chapterId)}"][data-reading-block="${CSS.escape(portion.blockId)}"]`)
  const positions = useMemo(() => {
    const places = new Map<string, ConceptPlace>()
    for (const chapter of group.chapters) for (const block of chapter.blocks) for (const term of block.terms) for (const id of term.ids) {
      if (!places.has(id)) places.set(id, { chapterId: chapter.id, blockId: block.id })
    }
    return places
  }, [group.chapters])
  const citations = useMemo(() => {
    const order = new Set(group.chapters.flatMap(chapter => chapter.blocks.flatMap(block => block.citations)).filter(id => group.citations[id]))
    return Object.fromEntries(Array.from(order, (id, index) => [id, index + 1]))
  }, [group.chapters, group.citations])
  const openSource = useCallback((id: string) => { setSelected(undefined); setCitationId(id) }, [])
  const openPeek = useCallback((peek: Peek) => { setSelected(undefined); setPeek(current => current?.trigger === peek.trigger ? undefined : peek) }, [])
  const notifyProgress = useRef(onProgress)
  notifyProgress.current = onProgress
  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const candidate = progress.current
    if (!candidate || samePlace(lastSaved.current, candidate) || samePlace(queued.current, candidate)) return
    queued.current = candidate
    void saveProgress(id, candidate).then(() => { lastSaved.current = candidate; setProgressError(false) })
      .catch(() => setProgressError(true)).finally(() => { if (queued.current === candidate) queued.current = undefined })
  }, [id])

  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || initialized.current) return
    initialized.current = true
    if (group.progress?.percent === 100) box.scrollTop = box.scrollHeight
    else if (group.progress && (group.progress.percent > 0 || group.progress.offset > 0 || group.progress.chapterId !== group.chapters[0]?.id || group.progress.blockId !== group.chapters[0]?.blocks[0]?.id)) {
      const target = getBlock(group.progress)
      if (target) align(box, target, group.progress.offset)
    }
  }, [group])

  function keepLayout() {
    if (scroller.current) lastLayout.current = readingAnchor(scroller.current, progress.current)
  }
  useLayoutEffect(() => {
    const saved = lastLayout.current
    const box = scroller.current
    lastLayout.current = undefined
    if (!saved || !box) return
    if (saved.position.percent === 100) box.scrollTop = box.scrollHeight
    else if (saved.scrollTop === 0) box.scrollTop = 0
    else {
      const target = getBlock(saved.position)
      if (target) align(box, target, saved.position.offset, saved.relativeTop)
    }
  }, [prefs, side, toc])

  refreshPosition.current = () => {
    const box = scroller.current
    if (!box) return
    const position = readingAnchor(box, progress.current)?.position
    if (!position) return
    if (samePlace(progress.current, position)) return
    progress.current = position
    localProgress.set(id, position)
    notifyProgress.current(id, position)
    setActive(position.chapterId)
    setPercent(position.percent)
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 350)
  }
  useEffect(() => {
    const saveIfHidden = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', saveIfHidden)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', saveIfHidden)
      if (frame.current) refreshPosition.current()
      cancelAnimationFrame(frame.current)
      flush()
    }
  }, [flush])
  function scroll() {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => { frame.current = 0; refreshPosition.current() })
    setSelected(undefined)
  }

  useEffect(() => {
    let frame = 0
    const update = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { if (scroller.current && !work) setSelected(selectionIn(scroller.current)) }) }
    document.addEventListener('selectionchange', update)
    return () => { document.removeEventListener('selectionchange', update); cancelAnimationFrame(frame) }
  }, [work])
  useEffect(() => {
    document.title = `知墨 · ${work ? 'Agent 工作台' : group.title}`
    if (work) { workClose.current?.focus({ preventScroll: true }); flush() }
    else if (wasWork.current) (sideClose.current || scroller.current)?.focus({ preventScroll: true })
    wasWork.current = work
  }, [work, group.title, flush])
  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timeout)
  }, [notice])

  function jump(target: ConceptPlace, offset = 0) {
    setIndex(undefined)
    setPeek(undefined)
    setFocusMark(target)
    if (work) onRead()
    if (sideOpenOnMobile) setSideOpenOnMobile(false)
    requestAnimationFrame(() => {
      const block = getBlock(target)
      if (block && scroller.current) {
        block.focus({ preventScroll: true })
        align(scroller.current, block, offset, 65)
      }
    })
  }
  function chapter(chapter: Chapter) {
    const box = scroller.current
    const section = box?.querySelector<HTMLElement>(`[data-chapter-heading="${CSS.escape(chapter.id)}"]`)
    if (!box || !section) return
    setMobileToc(false)
    setFocusMark(undefined)
    requestAnimationFrame(() => {
      section.focus({ preventScroll: true })
      if (chapter.id === group.chapters[0]?.id) box.scrollTop = 0
      else align(box, section, 0, 18)
      setActive(chapter.id)
    })
  }
  function showAgent(passage?: Passage) {
    if (passage) {
      agent.attach(passage)
      setSelected(undefined)
      window.getSelection()?.removeAllRanges()
    }
    if (!side) keepLayout()
    setSide(true)
    setSideOpenOnMobile(true)
    requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }))
  }
  function closeSide() {
    keepLayout()
    setSide(false)
    setSideOpenOnMobile(false)
    requestAnimationFrame(() => agentTrigger.current?.focus({ preventScroll: true }))
  }
  function returnToReader() {
    if (!side) keepLayout()
    setSide(true)
    setSideOpenOnMobile(true)
    onRead()
    requestAnimationFrame(() => sideClose.current?.focus({ preventScroll: true }))
  }
  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return
      if (event.key === 'Escape') {
        if (work) returnToReader()
        else if (peek) setPeek(undefined)
        else if (readerPrefs) { setReaderPrefs(false); settingsTrigger.current?.focus() }
        else if (selected) { setSelected(undefined); window.getSelection()?.removeAllRanges() }
        else if (side) closeSide()
        else return
        event.preventDefault()
      }
      if (selected && event.ctrlKey && event.key === 'Enter') { event.preventDefault(); showAgent(selected.passage) }
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  })

  const groupRef = useRef(group)
  groupRef.current = group
  const edit = useCallback(async (operation: 'replace' | 'undo', chapterId: string, block: Paragraph, replacement?: string) => {
    if (writing.current) throw new Error('正在保存另一个改写，请稍候。')
    writing.current = true
    setError('')
    setNotice('')
    try {
      const updated = await change<Paragraph>(`${groupApi(id)}/${operation}`, 'POST', { chapterId, blockId: block.id, original: block.text, replacement })
      setGroup(current => current && ({ ...current, chapters: current.chapters.map(chapter => chapter.id === chapterId
        ? { ...chapter, blocks: chapter.blocks.map(block => block.id === updated.id ? updated : block) } : chapter) }))
      setNotice(operation === 'replace' ? '已采纳改写' : '已恢复原段')
    } finally { writing.current = false }
  }, [id, setGroup])
  function replace(passage: Passage, replacement: string) {
    const block = groupRef.current.chapters.find(chapter => chapter.id === passage.chapterId)?.blocks.find(part => part.id === passage.blockId)
    if (!block || block.text.slice(passage.from, passage.to) !== passage.text) throw new Error('原段已变化，请重新划选后生成预览。')
    return edit('replace', passage.chapterId, block, block.text.slice(0, passage.from) + replacement + block.text.slice(passage.to))
  }
  const undo = useCallback((chapterId: string, block: Paragraph) => { void edit('undo', chapterId, block).catch(failure => setError(messageOf(failure))) }, [edit])

  const volume = { ...group, light: group.light ?? light }
  const chapterNumber = (index: number) => {
    const label = chapterLabel(volume, index)
    return label === group.chapters[index].title ? null : <span>{label}</span>
  }
  const tocList = <nav className="chapter-nav" aria-label="正文目录">{group.chapters.map((item, index) => <button key={item.id} aria-current={active === item.id ? 'location' : undefined} onClick={() => chapter(item)}>
    {chapterNumber(index)}{item.title}</button>)}</nav>
  const changePrefs = (next: Preferences) => { keepLayout(); onPrefs(next) }
  function openSettings() {
    if (frame.current) refreshPosition.current()
    setReaderPrefs(false)
    setPeek(undefined)
    setSettingsOpen(true)
  }
  const toggleToc = () => { keepLayout(); setToc(value => !value) }
  const commonAgent = { group, model: main.value, modelError: settings.models.error || main.error || settings.agent.error, state: agent, chapterId: active, onExpand: onWork, onSettings: openSettings, onSource: openSource, onCommission, onTasks,
    onReplace: replace, onRead: (passage: Passage) => jump(passage, passage.from) }
  return <div className={`reader-screen${work ? ' work-mode' : ''}`} style={{ '--reading-size': `${prefs.size}px` } as React.CSSProperties}>
    <div className="reader-frame" inert={work}>
      <header className="topbar reader-topbar">
        <div className="reader-breadcrumb"><Brand /><span className="crumb-divider" /><a className="quiet shelf-return" href="#" onClick={flush}><ArrowLeft size={16} /><span>书架</span></a><ChevronRight className="crumb-chevron" size={14} /><span className="crumb-title">{group.title}</span></div>
        <div className="reader-tools">
          <button className="quiet toc-toggle" ref={chapterTrigger} onClick={() => { if (window.matchMedia('(max-width: 860px)').matches) setMobileToc(true); else toggleToc() }} aria-label="目录"><List size={18} /><span>目录</span></button>
          {group.format !== 'report' && <button className="quiet" onClick={() => { setIndex({}); setPeek(undefined) }} aria-haspopup="dialog" aria-label="概念索引"><Network size={18} /><span>概念</span></button>}
          <div className="settings-anchor"><button className="quiet" ref={settingsTrigger} aria-expanded={readerPrefs} aria-label="阅读设置" onClick={() => setReaderPrefs(value => !value)}><Type size={19} /><span>排版</span></button>
            {readerPrefs && <div className="read-settings" role="group" aria-label="阅读设置">
              <ReadingControls prefs={prefs} onPrefs={changePrefs} />
            </div>}
          </div>
          <button className="quiet agent-toggle" ref={agentTrigger} aria-label="打开精读 Agent" aria-expanded={side} onClick={() => side && (sideOpenOnMobile || !window.matchMedia('(max-width: 860px)').matches) ? closeSide() : showAgent()}><Sparkles size={17} /><span>精读 Agent</span></button>
          <SettingsButton onClick={openSettings} />
        </div>
      </header>
      <div className={`reader-grid${toc ? ' has-toc' : ''}${side ? ' has-agent' : ''}`}>
        {toc && <aside className="reader-toc"><div className="toc-heading"><h2>目录</h2><button className="icon-btn small" aria-label="收起目录" onClick={() => { toggleToc(); chapterTrigger.current?.focus() }}><PanelLeftClose size={16} /></button></div>{tocList}
          <div className="toc-progress"><div><span>阅读进度</span><strong>{percent}%</strong></div><progress max={100} value={percent} aria-label="阅读进度" />{progressError && <button className="quiet" onClick={flush}>进度保存失败 · 重试</button>}</div>
        </aside>}
        <main ref={scroller} className="reading-scroll" onScroll={scroll} tabIndex={0} aria-label="读本正文">
          <article className="reading-article">
            <div className="reading-title"><div className="eyebrow"><BookOpen size={15} />{group.sample ? '试读卷' : group.format === 'report' ? '研究报告' : '综合读本'}</div><h1>{group.title}</h1><p>{group.description}</p>
              <div className="reading-meta">{group.sample ? group.books.map(item => `${item.author}《${item.title}》`).join(' × ') : `据 ${group.books.length} 部原著编排`}<span /><span>{chapterCount(volume)}</span></div>
            </div>
            <ResearchTopics topics={group.topics} jump={jump} />
            {group.incomplete && <ResearchGaps gaps={group.gaps} />}
            {group.chapters.map((part, index) => {
              const first = part.blocks[0]
              // Keep the original reading position addressable when the
              // opening subheading simply repeats the chapter title.
              const same = first?.kind === 'h3' && first.text === part.title && !first.markdown &&
                !first.terms.length && !first.citations.length
              return <section className="reading-chapter" key={part.id}>
                <h2 data-chapter-heading={part.id} tabIndex={-1} data-reading-block={same ? first.id : undefined}
                  data-chapter={same ? part.id : undefined} data-kind={same ? first.kind : undefined}>
                  {chapterNumber(index)}{same ? <b data-reading-text>{part.title}</b> : part.title}
                </h2>
                {part.blocks.map((block, position) => same && position === 0 ? null :
                  <ParagraphView key={block.id} block={block} chapterId={part.id} located={focusMark?.chapterId === part.id && focusMark.blockId === block.id} citations={citations} onConcept={openPeek} onSource={openSource} onUndo={undo} />)}
              </section>
            })}
            <footer className="reading-end"><span>卷末</span><a className="quiet" href="#" onClick={flush}>返回书架<ArrowUpRight size={15} /></a></footer>
          </article>
        </main>
        {side && <div className={`side-frame${sideOpenOnMobile ? ' side-mobile-open' : ''}`}><AgentPanel {...commonAgent} kind="side" onClose={closeSide} closeRef={sideClose} composerRef={composer} /></div>}
      </div>
    </div>
    {work && <AgentPanel {...commonAgent} kind="work" onClose={returnToReader} closeRef={workClose} />}
    {settingsOpen && <SettingsDialog {...settings} onPrefs={changePrefs} onClose={() => setSettingsOpen(false)} />}
    {!work && selected && !peek && !index && !citationId && <div className="selection-menu" style={{ left: Math.max(10, Math.min(selected.rect.left, window.innerWidth - 160)), top: selected.rect.top > 115 ? selected.rect.top - 44 : selected.rect.bottom + 8 }}>
      <button className="solid" onPointerDown={event => event.preventDefault()} onClick={() => showAgent(selected.passage)} title="Ctrl + Enter"><Send size={15} />发送到对话</button></div>}
    {!work && peek && <ConceptPeek key={peek.ids.join('|')} peek={peek} group={group} onSource={openSource} onClose={() => setPeek(undefined)} onIndex={id => setIndex({ id })} />}
    {mobileToc && <Dialog title="目录" onClose={() => setMobileToc(false)} className="mobile-toc-dialog">{tocList}<p className="subtle toc-mobile-progress">阅读进度 {percent}%</p></Dialog>}
    {index && <ConceptIndex group={group} initial={index.id} places={positions} onClose={() => setIndex(undefined)} onSource={openSource} onJump={jump} />}
    {group.citations[citationId] && <SourceView key={citationId} group={group} citation={group.citations[citationId]} fromLookup={Boolean(peek || index)} onClose={() => setCitationId('')} />}
    {(error || notice) && <aside className="action-notice">{error ? <Trouble>{error}</Trouble> : <span role="status"><Check size={17} />{notice}</span>}<button className="quiet" onClick={() => { setNotice(''); setError('') }}>关闭</button></aside>}
  </div>
}
