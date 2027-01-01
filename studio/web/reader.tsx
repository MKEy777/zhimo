import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { createPortal } from 'react-dom'
import type { AppDestination, RewritePreview, RewriteResult } from '../shared/workbench'
import { ArrowLeft, ArrowUpRight, BookMarked, BookOpen, Check, ChevronRight, GitBranch, List, Network, PanelLeftClose, Send, Sparkles, Type, Undo2, NotebookPen, Search, Highlighter } from 'lucide-react'
import type { Chapter, Paragraph, Passage, ReaderGroup, ReadingPosition } from '../shared/types'
import { readingWidth } from '../shared/backup'
import { useAgent } from './agent-state'
import { api, change, groupApi, messageOf } from './api'
import { ConceptIndex, ConceptPeek, SourceView } from './concepts'
import type { ConceptPlace, Peek } from './concepts'
import { Brand, Dialog, Trouble } from './ui'
import { Markdown } from './markdown'
import { ReadingControls, SettingsButton, SettingsDialog } from './settings'
import { SampleSources } from './sample-sources'
import type { Preferences, SettingsProps } from './settings'
import { chapterCount, chapterLabel } from './volume'
import type { CommissionSeed } from './commission-files'
import { align, readingAnchor, selectionIn } from './reading/navigation'
import { useHighlights } from './reading/highlights'
import { blockKey, fragments, indexMarks, type Hit } from './reading/ranges'
import { validRange, type NotebookProps, type NoteTarget, type ReaderMark, type ReadingTarget } from '../shared/location'
import type { ResearchFocus } from './research-archive'
import { fetchMarks } from './annotations/api'
import { deferredComponent } from './deferred-component'
import './reading/reading.css'
import { ResearchGaps, ResearchTopics } from './research-progress'

const localProgress = new Map<string, ReadingPosition>()
const AgentPanel = deferredComponent(async () => ({ default: (await import('./agent')).AgentPanel }), '精读 Agent')
const Notebook = deferredComponent(async () => ({ default: (await import('./annotations')).Notebook }), '笔记与划线')
const SearchPanel = deferredComponent(async () => ({ default: (await import('./search')).SearchPanel }), '全文检索')
const ResearchArchivePanel = deferredComponent(async () => ({ default: (await import('./research-archive')).ResearchArchivePanel }), '研究资料')
const ReportGraphView = deferredComponent(async () => ({ default: (await import('./workbench/report-graph')).ReportGraphView }), '报告主干图')
const BackupDialog = lazy(() => import('./backup').then(module => ({ default: module.BackupDialog })))
const progressWrites = new Map<string, Promise<unknown>>()
const narrowReader = '(max-width: 860px)'

function restoreFocus(target: HTMLElement | null, fallback?: HTMLElement | null) {
  const destination = target?.isConnected && !target.closest('[hidden], [inert]') && target.getClientRects().length ? target : fallback
  destination?.focus({ preventScroll: true })
}

function saveProgress(groupId: string, position: ReadingPosition, sampledAt: number) {
  const previous = progressWrites.get(groupId) || Promise.resolve()
  const write = previous.catch(() => undefined).then(() => change<ReadingPosition>(`${groupApi(groupId)}/progress`, 'PUT', { ...position, sampledAt }, { keepalive: true }))
  progressWrites.set(groupId, write)
  void write.finally(() => { if (progressWrites.get(groupId) === write) progressWrites.delete(groupId) }).catch(() => undefined)
  return write
}

function samePlace(left?: ReadingPosition, right?: ReadingPosition) {
  return left?.chapterId === right?.chapterId && left?.blockId === right?.blockId && left?.offset === right?.offset &&
    left?.percent === right?.percent && left?.relativeTop === right?.relativeTop
}

const ParagraphView = memo(function ParagraphView({ block, chapterId, located, citations, onConcept, onSource, onUndo,
  hit, marks, onMarks, onBlockNote, quotes }: {
  block: Paragraph; chapterId: string; located: boolean; citations: Record<string, number>; onConcept: (peek: Peek) => void;
  onSource: (id: string) => void; onUndo: (chapterId: string, block: Paragraph) => void
  hit?: Hit; marks?: ReaderMark[]; onMarks: (ids: string[]) => void; onBlockNote?: (target: NoteTarget) => void
  quotes: ReaderGroup['citations']
}) {
  const endMarks = marks?.filter(mark => mark.atEnd)
  const inline = endMarks?.length ? marks?.filter(mark => !mark.atEnd) : marks
  const inlineIds = inline?.length ? [...new Set(inline.map(mark => mark.id))] : []
  function run(from: number, to: number, insideTerm = false) {
    if (from === to) return null
    if (!inline?.length && !hit) return block.text.slice(from, to)
    return fragments(from, to, inline ?? [], hit).map(piece => {
      const value = block.text.slice(piece.from, piece.to)
      if (!piece.marks.length && !piece.found) return value
      const clickable = !!piece.marks.length && !insideTerm
      const open = () => onMarks(piece.marks.map(mark => mark.id))
      return <mark key={piece.from} className={piece.found ? 'reading-hit' : 'reading-ink'}
        style={piece.found ? undefined : { '--ink-color': piece.marks[0].color } as React.CSSProperties}
        role={clickable ? 'button' : undefined} tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? () => { if (window.getSelection()?.isCollapsed) open() } : undefined}
        onKeyDown={clickable ? event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open() }
        } : undefined}>{value}</mark>
    })
  }
  let last = 0
  const terms = block.terms.map(term => {
    const before = run(last, term.from)
    const text = block.text.slice(term.from, term.to)
    last = term.to
    return <Fragment key={`${term.from}:${term.to}`}>{before}<button className="inline-term" onClick={event => {
      if (window.getSelection()?.isCollapsed) onConcept({ trigger: event.currentTarget, ids: term.ids, term: text })
    }} aria-haspopup="true">{run(term.from, term.to, true)}</button></Fragment>
  })
  const text = <span data-reading-text>{terms}{run(last, block.text.length)}</span>
  function placePreview(button: HTMLButtonElement) {
    const tooltip = button.nextElementSibling as HTMLElement | null
    if (!tooltip) return
    const rect = button.getBoundingClientRect()
    const width = Math.min(260, window.innerWidth * .55)
    tooltip.style.left = Math.max(10, Math.min(rect.left - width / 2, window.innerWidth - 10 - width)) + 'px'
    tooltip.style.top = (rect.top > 230 ? rect.top - 8 - tooltip.offsetHeight : rect.bottom + 8) + 'px'
  }
  const refs = block.citations.map(id => citations[id] && <sup key={id} className="reading-ref">
    <button className="citation" onFocus={e => placePreview(e.currentTarget)} onMouseEnter={e => placePreview(e.currentTarget)}
      aria-label={`核验引文 ${citations[id]}`} onClick={() => onSource(id)}>{citations[id]}</button>
    {quotes[id] && <span className="ref-preview" role="tooltip" aria-hidden="true" data-quote={quotes[id].quote} data-label={quotes[id].label} />}
  </sup>)
  const rich = block.markdown && block.markdown !== block.text && (!terms.length || block.kind === 'table' || block.kind === 'list')
  return <div className={`reader-block block-${block.kind}${located ? ' located' : ''}`} data-reading-block={block.id} data-chapter={chapterId} data-kind={rich ? 'rich' : block.kind} tabIndex={-1}>
    {rich ? <><Markdown content={block.markdown || ''} />{refs}</>
      : block.kind === 'h2' ? <h3>{text}{refs}</h3>
      : block.kind === 'h3' ? <h4>{text}{refs}</h4>
      : block.kind === 'quote' ? <blockquote>{text}{refs}</blockquote>
      : <p>{text}{refs}</p>}
    {!!inlineIds.length && <button className="reading-marks" onClick={() => onMarks(inlineIds)}
      aria-label={`查看本段 ${inlineIds.length} 条划线和笔记`}><NotebookPen size={14} />{inlineIds.length}</button>}
    {!!endMarks?.length && <button className="quiet end-marks" onClick={() => onMarks(endMarks.map(mark => mark.id))}>
      <NotebookPen size={14} />{(['note', 'highlight'] as const).flatMap(kind => {
        const count = new Set(endMarks.filter(mark => mark.kind === kind).map(mark => mark.id)).size
        return count ? [count + (kind === 'note' ? ' 条笔记' : ' 处划线')] : []
      }).join(' · ')}
    </button>}
    {rich && onBlockNote && <button className="quiet" onClick={() => onBlockNote({ kind: 'block', chapterId, blockId: block.id })}>给本段记笔记</button>}
    {(block.edited || block.rewriteId) && <button className="quiet undo-button" onClick={() => onUndo(chapterId, block)}><Undo2 size={14} />撤销改写</button>}
  </div>
})

type ReaderProps = { id: string; work: boolean; initialAgent: boolean; settings: SettingsProps;
  offline: boolean; light?: boolean; onCommission?: (seed: CommissionSeed) => void; onTasks?: () => void;
  onWork: () => void; onRead: () => void; onProgress: (id: string, position: ReadingPosition) => void }

export function ReaderSpace(props: ReaderProps) {
  const [group, setGroup] = useState<ReaderGroup & { light?: boolean }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<ReaderGroup & { light?: boolean }>(groupApi(props.id), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setGroup({ ...data, progress: localProgress.get(props.id) || data.progress }) })
      .catch(error => { if (!controller.signal.aborted) setError(messageOf(error)) })
    return () => controller.abort()
  }, [props.id, retry])
  if (!group) return <div className="loading-screen"><header className="topbar"><Brand /></header><div className="loading-body">
    {error ? <Trouble retry={() => setRetry(value => value + 1)}>{error}</Trouble> : <p role="status">正在打开读本…</p>}
    <a className="quiet" href="#"><ArrowLeft size={16} />返回书架</a>
  </div></div>
  return <Reader {...props} group={group} setGroup={setGroup} />
}

function Reader({ id, group, setGroup, work, initialAgent, settings, onWork, onRead, onProgress, onCommission, onTasks, light, offline }:
  ReaderProps & { group: ReaderGroup & { light?: boolean }; setGroup: React.Dispatch<React.SetStateAction<(ReaderGroup & { light?: boolean }) | undefined>> }) {
  const { main, prefs, onPrefs } = settings
  const [settingsOpen, setSettingsOpen] = useState<'codex' | 'model'>()
  const [reportOpen, setReportOpen] = useState(false)
  const [backup, setBackup] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const agent = useAgent(id, settings.agent.value, settings.models.value, Boolean(group.workbench), settings.codex)
  const [side, setSide] = useState(initialAgent || work)
  const [sideOpenOnMobile, setSideOpenOnMobile] = useState(initialAgent)
  const [toc, setToc] = useState(true)
  const [mobileToc, setMobileToc] = useState(false)
  const [readerPrefs, setReaderPrefs] = useState(false)
  const [index, setIndex] = useState<{ id?: string }>()
  const [peek, setPeek] = useState<Peek>()
  const [citationId, setCitationId] = useState('')
  const [sourceHit, setSourceHit] = useState<ReaderGroup['citations'][string]>()
  const [panel, setPanel] = useState<'notes' | 'search' | 'research'>()
  const currentPanel = useRef(panel)
  currentPanel.current = panel
  const [searchUsed, setSearchUsed] = useState(false)
  const [researchUsed, setResearchUsed] = useState(false)
  const [researchFocus, setResearchFocus] = useState<ResearchFocus>()
  const highlights = useHighlights(id)
  const [notesUsed, setNotesUsed] = useState(!!highlights.next)
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowReader).matches)
  const [noteIntent, setNoteIntent] = useState<NotebookProps['intent']>()
  const [marks, setMarks] = useState<ReaderMark[]>([])
  const marksByBlock = useMemo(() => indexMarks(marks), [marks])
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => setRevision(n => n + 1), [])
  const marksRequest = useRef<AbortController>(null)
  const marksSignature = useRef('[]')
  const [indexHidden, setIndexHidden] = useState(false)
  const [preview, setPreview] = useState<ConceptPlace & { hit?: Hit }>()
  const origin = useRef<ReturnType<typeof readingAnchor>>(undefined)
  const focusBeforeLookup = useRef<HTMLElement | null>(null)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const notesTrigger = useRef<HTMLButtonElement>(null)
  const researchTrigger = useRef<HTMLButtonElement>(null)
  const panelOpener = useRef<HTMLElement | null>(null)
  const fromSearch = useRef(false)
  const [selected, setSelected] = useState<ReturnType<typeof selectionIn>>()
  const [focusMark, setFocusMark] = useState<ConceptPlace>()
  const [active, setActive] = useState(group.progress?.chapterId || group.chapters[0]?.id)
  const [percent, setPercent] = useState(Math.round(group.progress?.percent || 0))
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(group.progressAdjusted ? '原阅读位置已变化，已定位到可读位置。' : '')
  const [progressError, setProgressError] = useState(false)
  const scroller = useRef<HTMLElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const agentTrigger = useRef<HTMLButtonElement>(null)
  const sideClose = useRef<HTMLButtonElement>(null)
  const workClose = useRef<HTMLButtonElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const focusComposerWhenReady = useRef(false)
  const focusAgent = useCallback(() => {
    const requested = focusComposerWhenReady.current
    focusComposerWhenReady.current = false
    if (document.querySelector('dialog[open]')) return
    if (workClose.current) workClose.current.focus({ preventScroll: true })
    else if (document.activeElement === document.body || document.activeElement === agentTrigger.current ||
      (requested && document.activeElement === scroller.current)) {
      composer.current?.focus({ preventScroll: true })
    }
  }, [])
  const chapterTrigger = useRef<HTMLButtonElement>(null)
  const progress = useRef(group.progress)
  const sampledAt = useRef(Date.now())
  const lastSaved = useRef(group.progress)
  const queued = useRef<ReadingPosition>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const frame = useRef(0)
  const writing = useRef(false)
  const initialized = useRef(false)
  const lastLayout = useRef<ReturnType<typeof readingAnchor>>(undefined)
  const wasWork = useRef(work)
  const refreshPosition = useRef<() => void>(() => undefined)
  const updateMarks = useCallback((next: ReaderMark[]) => {
    const signature = JSON.stringify(next)
    if (marksSignature.current === signature) return
    marksSignature.current = signature
    if (scroller.current) lastLayout.current = readingAnchor(scroller.current, progress.current)
    setMarks(next)
  }, [])
  useEffect(() => {
    const media = window.matchMedia(narrowReader)
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!offline) return
    const controller = new AbortController()
    marksRequest.current = controller
    void fetchMarks(id, controller.signal).then(result => {
      if (!controller.signal.aborted) updateMarks(result.marks)
    }).catch(() => undefined)
    return () => controller.abort()
  }, [id, offline, group.chapters, updateMarks])
  const receiveMarks = useCallback((next: ReaderMark[]) => {
    marksRequest.current?.abort()
    updateMarks(next)
  }, [updateMarks])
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
  const openSource = useCallback((id: string) => { setSelected(undefined); setSourceHit(undefined); setCitationId(id) }, [])
  const openPeek = useCallback((peek: Peek) => { setSelected(undefined); setPeek(current => current?.trigger === peek.trigger ? undefined : peek) }, [])
  const notifyProgress = useRef(onProgress)
  notifyProgress.current = onProgress
  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const candidate = progress.current
    if (!candidate || samePlace(lastSaved.current, candidate) || samePlace(queued.current, candidate)) return
    queued.current = candidate
    void saveProgress(id, candidate, sampledAt.current).then(() => {
      if (localProgress.get(id) === candidate) localProgress.delete(id)
      lastSaved.current = candidate
      setProgressError(false)
    })
      .catch(() => setProgressError(true)).finally(() => { if (queued.current === candidate) queued.current = undefined })
  }, [id])

  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || initialized.current) return
    initialized.current = true
    if (group.progress?.percent === 100) box.scrollTop = box.scrollHeight
    else if (group.progress && (group.progress.relativeTop !== undefined || group.progress.percent > 0 || group.progress.offset > 0 || group.progress.chapterId !== group.chapters[0]?.id || group.progress.blockId !== group.chapters[0]?.blocks[0]?.id)) {
      const target = getBlock(group.progress)
      if (target) align(box, target, group.progress.offset, group.progress.relativeTop)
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
  }, [prefs, side, toc, panel, marks])

  refreshPosition.current = () => {
    const box = scroller.current
    if (!box || origin.current || document.visibilityState === 'hidden') return
    const position = readingAnchor(box, progress.current)?.position
    if (!position) return
    if (samePlace(progress.current, position)) return
    sampledAt.current = Date.now()
    progress.current = position
    localProgress.set(id, position)
    notifyProgress.current(id, position)
    setActive(position.chapterId)
    setPercent(position.percent)
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 350)
  }
  useEffect(() => {
    const restoreOnResize = () => {
      const box = scroller.current
      const anchor = progress.current
      if (!box || !anchor || origin.current || !box.clientHeight || !box.scrollTop) return
      if (anchor.percent === 100) box.scrollTop = box.scrollHeight
      else {
        const block = getBlock(anchor)
        if (block) align(box, block, anchor.offset, anchor.relativeTop)
      }
    }
    window.addEventListener('resize', restoreOnResize)
    const saveIfHidden = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', saveIfHidden)
    return () => {
      window.removeEventListener('resize', restoreOnResize)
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
    function update() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!scroller.current || work) return
        setSelected(selectionIn(scroller.current, group))
      })
    }
    document.addEventListener('selectionchange', update)
    return () => { document.removeEventListener('selectionchange', update); cancelAnimationFrame(frame) }
  }, [work, group])
  useLayoutEffect(() => {
    const element = menu.current
    if (!element || !selected) return
    let current = true
    const rect = selected.rect
    void computePosition({ getBoundingClientRect: () => rect }, element, {
      strategy: 'fixed', placement: 'top-start', middleware: [offset(8), flip(), shift({ padding: 8, crossAxis: true })],
    }).then(({ x, y }) => {
      if (current) Object.assign(element.style, { left: x + 'px', top: y + 'px', visibility: 'visible' })
    })
    return () => { current = false }
  }, [selected])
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
  function panelVisibility(next?: 'notes' | 'search' | 'research') {
    keepLayout()
    if (next === 'search') setSearchUsed(true)
    if (next === 'notes') setNotesUsed(true)
    if (next === 'research') setResearchUsed(true)
    setPanel(next)
    setReaderPrefs(false)
    setPeek(undefined)
    setSelected(undefined)
  }
  function togglePanel(next: 'notes' | 'search' | 'research') {
    if (origin.current) leavePreview(false)
    if (next === panel) return closePanel()
    fromSearch.current = false
    panelOpener.current = next === 'search' ? searchTrigger.current : next === 'research' ? researchTrigger.current : notesTrigger.current
    panelVisibility(next)
  }
  function openResearchPanel(focus: Omit<ResearchFocus, 'serial'>) {
    if (origin.current) leavePreview(false)
    if (currentPanel.current === 'search') fromSearch.current = true
    else if (currentPanel.current !== 'research') {
      panelOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : researchTrigger.current
    }
    setResearchFocus(current => ({ ...focus, serial: (current?.serial ?? 0) + 1 }))
    panelVisibility('research')
  }
  function closePanel() {
    if (origin.current) leavePreview(false)
    if ((panel === 'notes' || panel === 'research') && fromSearch.current) {
      fromSearch.current = false
      panelVisibility('search')
      return
    }
    panelVisibility()
    const button = panel === 'search' ? searchTrigger : panel === 'research' ? researchTrigger : notesTrigger
    const opener = panelOpener.current
    panelOpener.current = null
    requestAnimationFrame(() => restoreFocus(opener, button.current ?? scroller.current))
  }
  function leavePreview(continueHere: boolean) {
    const start = origin.current
    origin.current = undefined
    setPreview(undefined)
    setIndexHidden(false)
    if (continueHere) setIndex(undefined)
    setFocusMark(undefined)
    if (!start) return
    if (continueHere) {
      keepLayout()
      setPanel(undefined)
      fromSearch.current = false
      panelOpener.current = null
      requestAnimationFrame(() => { restoreFocus(getBlock(preview ?? start.position) ?? null, scroller.current); refreshPosition.current(); flush() })
    } else {
      const box = scroller.current
      const before = getBlock(start.position)
      if (box && before) {
        if (start.scrollTop === 0) box.scrollTop = 0
        else if (start.position.percent === 100) box.scrollTop = box.scrollHeight
        else align(box, before, start.position.offset, start.relativeTop)
      }
      requestAnimationFrame(() => restoreFocus(focusBeforeLookup.current, scroller.current))
    }
  }
  const exitLookup = useRef(leavePreview)
  exitLookup.current = leavePreview
  const editNote = useCallback((target?: NoteTarget, ids?: string[], targets?: NoteTarget[]) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (origin.current) exitLookup.current(false)
    if (scroller.current) lastLayout.current = readingAnchor(scroller.current, progress.current)
    setSelected(undefined)
    window.getSelection()?.removeAllRanges()
    setSourceHit(undefined)
    setCitationId('')
    setIndex(undefined)
    setIndexHidden(false)
    setPeek(undefined)
    setNotesUsed(true)
    if (currentPanel.current === 'search') fromSearch.current = true
    else if (currentPanel.current !== 'notes') panelOpener.current = opener
    setPanel('notes')
    setNoteIntent(last => ({ action: ids ? 'open' : 'note', ids, target, targets, serial: (last?.serial ?? 0) + 1 }))
  }, [])
  const openMarks = useCallback((ids: string[]) => editNote(undefined, ids), [editNote])
  function annotate(highlight: boolean) {
    if (!selected) return
    if (selected.parts.length > 64) {
      setNotice('一次最多标记 64 段，请分次划选。')
      return
    }
    const target = selected.targets[0]
    const targets = selected.targets.length > 1 ? selected.targets : undefined
    if (!highlight) return editNote(target, undefined, targets)
    setNotesUsed(true)
    highlights.add(target, targets)
    setSelected(undefined)
    window.getSelection()?.removeAllRanges()
  }
  function visit(target: ReadingTarget) {
    if (target.kind === 'note') return openMarks([target.id])
    if (target.kind === 'concept') {
      if (!group.concepts.some(item => item.id === target.conceptId)) return setError('该词义目前无法定位。')
      setIndex({ id: target.conceptId })
      return
    }
    if (target.kind === 'research') {
      if (!group.hasResearch) return setError('这份书组没有研究资料。')
      openResearchPanel({ entryId: target.entryId, researchKind: target.researchKind })
      return
    }
    if (target.kind === 'source') {
      setSourceHit({ sourceId: target.sourceId, block: target.block, quote: target.text, offset: target.from,
        id: 'local-hit', bookId: '', label: '原著' })
      return
    }
    const block = group.chapters.find(item => item.id === target.chapterId)?.blocks.find(item => item.id === target.blockId)
    if (!block || (target.kind === 'reader' && !validRange(block.text, target.from, target.to, target.text))) {
      setError('原位置已变化，请刷新后重新定位。')
      return
    }
    if (!scroller.current) return
    if (!origin.current) {
      origin.current = readingAnchor(scroller.current, progress.current)
      focusBeforeLookup.current = document.activeElement as HTMLElement | null
      flush()
    }
    const hit = target.kind === 'reader' ? { from: target.from, to: target.to } : undefined
    setPreview({ chapterId: target.chapterId, blockId: target.blockId, hit })
    jump(target, hit?.from)
  }
  function chapter(chapter: Chapter) {
    if (origin.current) leavePreview(true)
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
  function showAgent(passage?: Passage, rewrite = false) {
    if (passage && selected && selected.parts.length > (rewrite ? 64 : 200)) {
      setNotice(rewrite ? '一次最多改写 64 段，请缩小选区。' : '一次最多发送 200 段，请缩小选区。')
      return
    }
    if (passage && selected && selected.length > 12000) {
      setNotice('选区超过 12,000 字符，请分段发送到对话。')
      return
    }
    if (origin.current) leavePreview(false)
    setIndex(undefined)
    setPanel(undefined)
    if (passage) {
      agent.attach(passage, group.workbench && selected ? { parts: selected.parts } : undefined)
      if (rewrite) agent.setIntent('rewrite')
      setSelected(undefined)
      window.getSelection()?.removeAllRanges()
    }
    if (!side) keepLayout()
    setSide(true)
    setSideOpenOnMobile(true)
    focusComposerWhenReady.current = true
    requestAnimationFrame(() => {
      if (!focusComposerWhenReady.current || !composer.current) return
      focusComposerWhenReady.current = false
      composer.current.focus({ preventScroll: true })
    })
  }
  function closeSide() {
    focusComposerWhenReady.current = false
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
      if (document.querySelector('dialog[open]') || event.defaultPrevented || event.isComposing) return
      if (offline && !work && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        togglePanel('search')
        return
      }
      if (event.key === 'Escape') {
        if (work) returnToReader()
        else if (peek) setPeek(undefined)
        else if (readerPrefs) { setReaderPrefs(false); settingsTrigger.current?.focus() }
        else if (selected) { setSelected(undefined); window.getSelection()?.removeAllRanges() }
        else if (origin.current) leavePreview(false)
        else if (panel) closePanel()
        else if (side && (!narrow || sideOpenOnMobile)) closeSide()
        else return
        event.preventDefault()
      }
      if (selected?.canSend && event.ctrlKey && event.key === 'Enter') { event.preventDefault(); showAgent(selected.passage) }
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
      changed()
    } finally { writing.current = false }
  }, [id, setGroup, changed])
  function replace(passage: Passage, replacement: string) {
    const block = groupRef.current.chapters.find(chapter => chapter.id === passage.chapterId)?.blocks.find(part => part.id === passage.blockId)
    if (!block || block.text.slice(passage.from, passage.to) !== passage.text) throw new Error('原段已变化，请重新划选后生成预览。')
    return edit('replace', passage.chapterId, block, block.text.slice(0, passage.from) + replacement + block.text.slice(passage.to))
  }
  const pendingEdits = useRef(new Map<string, string>())
  const applyRevision = useCallback(async (key: string, operation: 'apply' | 'undo') => {
    if (writing.current) throw new Error('正在保存另一个改写，请稍候。')
    writing.current = true
    setError('')
    const path = groupApi(id) + '/rewrites/' + encodeURIComponent(key) + '/' + operation
    const opId = pendingEdits.current.get(path) ?? crypto.randomUUID()
    pendingEdits.current.set(path, opId)
    try {
      flush()
      await progressWrites.get(id)
      const before = groupRef.current
      const result = await change<RewriteResult>(path, 'POST', { opId })
      pendingEdits.current.delete(path)
      if (before.id !== groupRef.current.id) return
      const updated = result.group
      localProgress.delete(id)
      progress.current = lastSaved.current = updated.progress
      if (updated.progress) {
        setActive(updated.progress.chapterId)
        setPercent(updated.progress.percent)
        notifyProgress.current(id, updated.progress)
      }
      origin.current = undefined
      setPreview(undefined)
      setSelected(undefined)
      setFocusMark(undefined)
      setGroup(updated)
      setNotice(operation === 'apply' ? '已采纳改写' : '已恢复原文与批注位置')
      changed()
    } finally { writing.current = false }
  }, [id, setGroup, changed, flush])
  const undo = useCallback((chapterId: string, block: Paragraph) => {
    const action = block.rewriteId ? applyRevision(block.rewriteId, 'undo') : edit('undo', chapterId, block)
    void action.catch(failure => setError(messageOf(failure)))
  }, [edit, applyRevision])
  const refreshAgentData = useCallback(() => {
    const prior = groupRef.current
    changed()
    void api<ReaderGroup>(groupApi(id)).then(updated => {
      setGroup(current => current === prior ? updated : current)
    }).catch(error => setError(messageOf(error)))
  }, [id, changed, setGroup])
  function destination(dest: AppDestination) {
    if (dest === 'settings') return openSettings()
    if (dest === 'backup') return setBackup(true)
    if (dest === 'commission') { flush(); return onCommission?.({ fromGroupId: id, fromGroupTitle: group.title }) }
    if (dest === 'tasks') { flush(); return onTasks?.() }
    if (dest === 'graph') return group.format === 'report' ? setReportOpen(true) : setIndex({})
    if (work) onRead()
    panelOpener.current = dest === 'search' ? searchTrigger.current : notesTrigger.current
    panelVisibility(dest)
  }

  const volume = { ...group, light: group.light ?? light }
  const graphTitle = group.sample && group.format !== 'report' ? '试读卷主干图' : '报告主干图'
  const chapterNumber = (index: number) => {
    const label = chapterLabel(volume, index)
    return label === group.chapters[index].title ? null : <span>{label}</span>
  }
  const tocList = <nav className="chapter-nav" aria-label="正文目录">{group.chapters.map((item, index) => <button key={item.id} aria-current={active === item.id ? 'location' : undefined} onClick={() => chapter(item)}>
    {chapterNumber(index)}{item.title}</button>)}</nav>
  const changePrefs = (next: Preferences) => { keepLayout(); onPrefs(next) }
  function openSettings(section: 'codex' | 'model' = settings.codex ? 'codex' : 'model') {
    if (frame.current) refreshPosition.current()
    setReaderPrefs(false)
    setPeek(undefined)
    setSettingsOpen(section)
  }
  const toggleToc = () => { keepLayout(); setToc(value => !value) }
  const commonAgent = { group, refreshModels: settings.models.retry, model: main.value, modelError: settings.models.error || main.error || settings.agent.error, state: agent, chapterId: active, onExpand: onWork, onSettings: openSettings, onSource: openSource, onReady: focusAgent,
    onCommission: onCommission && ((seed: CommissionSeed) => { flush(); onCommission(seed) }),
    onTasks: onTasks && (() => { flush(); onTasks() }),
    onReplace: replace, onRead: (passage: Passage) => jump(passage, passage.from),
    onDestination: destination, onApply: (preview: RewritePreview) => applyRevision(preview.id, 'apply'),
    onChanged: refreshAgentData, onVisit: (target: ReadingTarget) => {
      if (target.kind === 'note' && work) onRead()
      visit(target)
    } }
  return <div className={`reader-screen${work ? ' work-mode' : ''}`} style={{
    '--reading-size': `${prefs.size}px`,
    '--reading-width': `${prefs.widthPercent ?? readingWidth.default}%`,
  } as React.CSSProperties}>
    <div className="reader-frame" inert={work}>
      <header className="topbar reader-topbar">
        <div className="reader-breadcrumb"><Brand /><span className="crumb-divider" /><a className="quiet shelf-return" aria-label="书架" href="#" onClick={flush}><ArrowLeft size={16} /><span>书架</span></a><ChevronRight className="crumb-chevron" size={14} /><span className="crumb-title" title={group.title}>{group.title}</span></div>
        <div className="reader-tools">
          <button className="quiet toc-toggle" ref={chapterTrigger} onClick={() => { if (narrow) setMobileToc(true); else toggleToc() }} aria-label="目录"><List size={18} /><span>目录</span></button>
          {offline && <>
            <button className="quiet" ref={searchTrigger} aria-label="全文检索" aria-expanded={panel === 'search'}
              title="全文检索 (Ctrl+Shift+F)" onClick={() => togglePanel('search')}><Search size={18} /><span>搜索</span></button>
            <button className="quiet" ref={notesTrigger} aria-label="笔记与划线" aria-expanded={panel === 'notes'}
              onClick={() => togglePanel('notes')}><NotebookPen size={18} /><span>笔记</span></button>
          </>}
          {group.hasResearch && <button className="quiet" ref={researchTrigger} aria-label="研究资料" aria-expanded={panel === 'research'}
            onClick={() => togglePanel('research')}><BookMarked size={18} /><span>资料</span></button>}
          {group.workbench && (group.sample || group.format === 'report') && <button className="quiet" onClick={() => setReportOpen(true)}
            aria-haspopup="dialog" aria-label={graphTitle} title={graphTitle}><GitBranch size={18} /><span>主干图</span></button>}
          {(group.format !== 'report' || group.workbench) && group.concepts.length > 0 && <button className="quiet" onClick={() => { setIndex({}); setPeek(undefined) }} aria-haspopup="dialog" aria-label="概念索引"><Network size={18} /><span>概念</span></button>}
          <div className="settings-anchor"><button className="quiet" ref={settingsTrigger} aria-expanded={readerPrefs} aria-label="阅读设置" onClick={() => setReaderPrefs(value => !value)}><Type size={19} /><span>排版</span></button>
            {readerPrefs && <div className="read-settings" role="group" aria-label="阅读设置">
              <ReadingControls prefs={prefs} onPrefs={changePrefs} />
            </div>}
          </div>
          <button className="quiet agent-toggle" ref={agentTrigger} aria-label="打开精读 Agent" aria-expanded={side && !panel && (!narrow || sideOpenOnMobile)} onClick={() => !panel && side && (sideOpenOnMobile || !narrow) ? closeSide() : showAgent()}><Sparkles size={17} /><span>精读 Agent</span></button>
          <SettingsButton onClick={() => openSettings()} />
        </div>
      </header>
      <div className={`reader-grid${toc ? ' has-toc' : ''}${side || panel ? ' has-agent' : ''}${preview ? ' is-preview' : ''}`}>
        {toc && <aside className="reader-toc"><div className="toc-heading"><h2>目录</h2><button className="icon-btn small" aria-label="收起目录" onClick={() => { toggleToc(); chapterTrigger.current?.focus() }}><PanelLeftClose size={16} /></button></div>{tocList}
          <div className="toc-progress"><div><span>阅读进度</span><strong>{percent}%</strong></div><progress max={100} value={percent} aria-label="阅读进度" />{progressError && <button className="quiet" onClick={flush}>进度保存失败 · 重试</button>}</div>
        </aside>}
        <main ref={scroller} className="reading-scroll" onScroll={scroll} tabIndex={0} aria-label="读本正文"
          inert={narrow && !preview && (!!panel || (side && sideOpenOnMobile))}>
          <article className="reading-article">
            <div className="reading-title"><div className="eyebrow"><BookOpen size={15} />{group.sample ? '试读卷' : group.format === 'report' ? '研究报告' : '综合读本'}</div><h1>{group.title}</h1><p>{group.description}</p>
              <div className="reading-meta">{group.sample ? group.books.map(item => `${item.author}《${item.title}》`).join(' × ') : `据 ${group.books.length} 部原著编排`}<span /><span>{chapterCount(volume)}</span></div>
              {group.sample && <details className="reading-sample-sources"><summary>试读卷来源</summary><SampleSources /></details>}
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
                  <ParagraphView key={block.id} block={block} chapterId={part.id} located={focusMark?.chapterId === part.id && focusMark.blockId === block.id}
                    quotes={group.citations} marks={marksByBlock.get(blockKey(part.id, block.id))} onMarks={openMarks}
                    onBlockNote={offline ? editNote : undefined} hit={preview?.chapterId === part.id && preview.blockId === block.id ? preview.hit : undefined}
                    citations={citations} onConcept={openPeek} onSource={openSource} onUndo={undo} />)}
              </section>
            })}
            <footer className="reading-end"><span>卷末</span><a className="quiet" href="#" onClick={flush}>返回书架<ArrowUpRight size={15} /></a></footer>
          </article>
        </main>
        {side && !work && <div hidden={!!panel} className={`side-frame${sideOpenOnMobile ? ' side-mobile-open' : ''}`}>
          <AgentPanel {...commonAgent} kind="side" onClose={closeSide} closeRef={sideClose} composerRef={composer}
            loadFrame={status => <div className="deferred-agent">{status}<button className="quiet" onClick={closeSide}>收起 Agent</button></div>} />
        </div>}
        {(offline || group.hasResearch) && <div className="side-frame reading-tools-panel side-mobile-open" hidden={!panel}>
          {offline && searchUsed && <div hidden={panel !== 'search'}><SearchPanel group={group} revision={revision} visible={panel === 'search'}
            onClose={closePanel} onVisit={visit} /></div>}
          {group.hasResearch && researchUsed && <div hidden={panel !== 'research'}><ResearchArchivePanel group={group} visible={panel === 'research'}
            focus={researchFocus} onClose={closePanel} onVisit={visit} onSource={openSource}
            onOpenConcept={id => setIndex({ id })}
            loadFrame={status => panel === 'research' ? status : null} /></div>}
          {offline && notesUsed && <div hidden={panel !== 'notes'}><Notebook group={group} intent={noteIntent} onMarks={receiveMarks} onChanged={changed}
            highlight={highlights.next} onHighlightDone={highlights.done}
            onSource={openSource} onAttach={group.workbench ? noteId => { showAgent(); agent.attachNote(noteId) } : undefined}
            visible={panel === 'notes'} onClose={closePanel} onVisit={visit}
            loadFrame={status => panel === 'notes' ? status : highlights.next ?
              createPortal(<div className="action-notice">{status}</div>, document.body) : null} /></div>}
        </div>}
      </div>
      {preview && <div className="reading-preview-controls" aria-label="临时查阅">
        <button className="quiet" onClick={() => leavePreview(false)}><ArrowLeft size={15} />返回{indexHidden ? '概念索引' : panel === 'search' ? '搜索' : panel === 'notes' ? '笔记' : panel === 'research' ? '研究资料' : '原位置'}</button>
        <button className="solid" onClick={() => leavePreview(true)}>从这里继续读</button>
      </div>}
    </div>
    {work && <AgentPanel {...commonAgent} kind="work" onClose={returnToReader} closeRef={workClose}
      loadFrame={status => <div className="agent-work deferred-agent">{status}<button className="quiet" onClick={returnToReader}>返回精读</button></div>} />}
    {reportOpen && <ReportGraphView groupId={id} heading={graphTitle} onVisit={target => { setReportOpen(false); visit(target) }}
      onSource={openSource} onClose={() => setReportOpen(false)}
      loadFrame={status => <Dialog title={graphTitle} onClose={() => setReportOpen(false)}>{status}</Dialog>} />}
    {backup && <Suspense fallback={<p role="status">正在打开数据与备份…</p>}><BackupDialog onClose={() => setBackup(false)} /></Suspense>}
    {settingsOpen && <SettingsDialog {...settings} initial={settingsOpen} onPrefs={changePrefs} onClose={() => setSettingsOpen(undefined)} />}
    {!work && selected && (offline || selected.canSend) && !peek && !index && !citationId && !sourceHit &&
      <div ref={menu} className="selection-menu" onPointerDown={event => event.preventDefault()} style={{ visibility: 'hidden' }}>
        {offline && <>
          {selected.targets.every(target => target.kind === 'reader') && <button className="quiet" onClick={() => annotate(true)}><Highlighter size={15} />划线</button>}
          <button className="quiet" onClick={() => annotate(false)}><NotebookPen size={15} />记笔记</button>
        </>}
        {group.workbench && selected.canSend && <button className="quiet" onClick={() => showAgent(selected.passage, true)}>改写</button>}
        {selected.canSend && <button className="solid" onClick={() => showAgent(selected.passage)} title="Ctrl + Enter"><Send size={15} />发送到对话</button>}
      </div>}
    {!work && peek && <ConceptPeek key={peek.ids.join('|')} peek={peek} onNote={offline ? editNote : undefined}
      onResearch={group.hasResearch ? concept => openResearchPanel({ conceptId: concept.id, conceptTitle: concept.title, researchKind: 'concept' }) : undefined}
      group={group} onSource={openSource} onClose={() => setPeek(undefined)} onIndex={id => setIndex({ id })} />}
    {mobileToc && <Dialog title="目录" onClose={() => setMobileToc(false)} className="mobile-toc-dialog">{tocList}<p className="subtle toc-mobile-progress">阅读进度 {percent}%</p></Dialog>}
    {index && <ConceptIndex group={group} suspended={indexHidden} onNote={offline ? editNote : undefined}
      onResearch={group.hasResearch ? concept => openResearchPanel({ conceptId: concept.id, conceptTitle: concept.title, researchKind: 'concept' }) : undefined}
      initial={index.id} places={positions} onClose={() => setIndex(undefined)} onSource={openSource} onJump={place => {
      if (!offline) { setIndex(undefined); jump(place); return }
      setIndexHidden(true)
      visit({ kind: 'block', ...place })
    }} />}
    {(sourceHit || group.citations[citationId]) && <SourceView key={citationId || sourceHit?.id} group={group}
      citation={sourceHit ?? group.citations[citationId]} fromLookup={Boolean(peek || index || sourceHit || panel === 'research' || panel === 'search' || panel === 'notes')}
      onNote={offline ? editNote : undefined} onClose={() => { setSourceHit(undefined); setCitationId('') }} />}
    {(error || notice) && <aside className="action-notice">{error ? <Trouble>{error}</Trouble> : <span role="status"><Check size={17} />{notice}</span>}<button className="quiet" onClick={() => { setNotice(''); setError('') }}>关闭</button></aside>}
  </div>
}
