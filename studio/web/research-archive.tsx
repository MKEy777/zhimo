import { useEffect, useRef, useState } from 'react'
import { BookMarked, X } from 'lucide-react'
import type { ResearchDetail, ResearchIndex, ResearchKind } from '../shared/archive'
import type { ReadingTarget } from '../shared/location'
import type { ReaderGroup } from '../shared/types'
import { messageOf } from './api'
import { downloadResearch, fetchResearchDetail, fetchResearchIndex } from './research-archive-api'
import { resolveConceptEntry, senseIdsOf } from './research-archive-model'
import { ResearchArchiveView } from './research-archive-view'
import { Trouble } from './ui'
import './research-archive.css'

export interface ResearchFocus {
  serial: number
  entryId?: string
  researchKind?: ResearchKind
  conceptId?: string
  conceptTitle?: string
}

function cacheKey(kind: ResearchKind, id: string) {
  return `${kind}:${id}`
}

export function ResearchArchivePanel({ group, visible, onClose, onVisit, onSource, onOpenConcept, focus }: {
  group: ReaderGroup
  visible: boolean
  onClose(): void
  onVisit(target: ReadingTarget): void
  onSource(id: string): void
  onOpenConcept?(id: string): void
  focus?: ResearchFocus
}) {
  const [index, setIndex] = useState<ResearchIndex | null>(null)
  const [indexError, setIndexError] = useState('')
  const [loading, setLoading] = useState(false)
  const [kind, setKind] = useState<ResearchKind>('overview')
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<ResearchDetail | null>(null)
  const [detailError, setDetailError] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailAttempt, setDetailAttempt] = useState(0)
  const [findingId, setFindingId] = useState('')
  const [downloading, setDownloading] = useState<'' | 'all' | 'one'>('')
  const [downloadError, setDownloadError] = useState('')
  const [notice, setNotice] = useState('')
  const [indexAttempt, setIndexAttempt] = useState(0)
  const cache = useRef(new Map<string, ResearchDetail>())
  const heading = useRef<HTMLHeadingElement>(null)
  const loadedKey = useRef('')
  const focusRef = useRef(focus)
  focusRef.current = focus

  useEffect(() => {
    if (!visible) return
    const key = `${group.id}:${indexAttempt}`
    if (loadedKey.current === key) return
    const controller = new AbortController()
    if (!loadedKey.current.startsWith(`${group.id}:`)) setIndex(null)
    setLoading(true)
    setIndexError('')
    fetchResearchIndex(group.id, controller.signal).then(data => {
      if (controller.signal.aborted) return
      loadedKey.current = key
      cache.current.clear()
      setIndex(data)
      const current = focusRef.current
      if (!current?.entryId && !current?.conceptId) {
        setKind(current?.researchKind ?? 'overview')
        setSelectedId(data.entries.find(entry => entry.kind === 'overview')?.id ?? '')
      }
      setLoading(false)
    }).catch(error => {
      if (controller.signal.aborted) return
      setIndex(null)
      setIndexError(messageOf(error))
      setLoading(false)
    })
    return () => controller.abort()
  }, [visible, group.id, indexAttempt])

  useEffect(() => {
    if (!focus || !index) return
    let cancelled = false
    if (focus.entryId) {
      const entry = index.entries.find(item => item.id === focus.entryId)
      if (!entry) { setNotice('未找到这条研究资料。'); return }
      setNotice('')
      setKind(entry.kind)
      setSelectedId(entry.id)
      return
    }
    if (!focus.conceptId) {
      if (focus.researchKind) setKind(focus.researchKind)
      return
    }
    const concept = { id: focus.conceptId, title: focus.conceptTitle ?? '' }
    setKind('concept')
    setNotice('')
    void resolveConceptEntry(index.entries, concept, async id => {
      const meta = index.entries.find(item => item.id === id)
      if (!meta) return null
      const key = cacheKey(meta.kind, id)
      const cached = cache.current.get(key)
      const loaded = cached ?? await fetchResearchDetail(group.id, meta.kind, id)
      cache.current.set(key, loaded)
      return { senseIds: senseIdsOf(loaded.entry) }
    }).then(id => {
      if (cancelled) return
      if (id) setSelectedId(id)
      else setNotice(concept.title ? `没有与「${concept.title}」对应的唯一概念研究。` : '没有对应的概念研究。')
    }).catch(error => { if (!cancelled) setNotice(messageOf(error)) })
    return () => { cancelled = true }
  }, [focus, index, group.id])

  useEffect(() => {
    if (!index || !selectedId) { setDetail(null); return }
    const entry = index.entries.find(item => item.id === selectedId)
    if (!entry) { setDetail(null); setDetailError('未找到这条研究资料。'); return }
    const key = cacheKey(entry.kind, entry.id)
    const cached = cache.current.get(key)
    if (cached) { setDetail(cached); setDetailError(''); setDetailLoading(false); return }
    const controller = new AbortController()
    setDetailLoading(true)
    setDetailError('')
    fetchResearchDetail(group.id, entry.kind, entry.id, controller.signal).then(data => {
      cache.current.set(key, data)
      setDetail(data)
      setDetailLoading(false)
    }).catch(error => {
      if (controller.signal.aborted) return
      setDetailError(messageOf(error))
      setDetailLoading(false)
    })
    return () => controller.abort()
  }, [index, selectedId, group.id, detailAttempt])

  useEffect(() => {
    if (!visible) return
    heading.current?.focus({ preventScroll: true })
  }, [visible, group.id])

  function changeKind(next: ResearchKind) {
    setKind(next)
    if (!index) return
    if (next === 'overview') {
      setSelectedId(index.entries.find(entry => entry.kind === 'overview')?.id ?? '')
      return
    }
    const current = index.entries.find(entry => entry.id === selectedId)
    if (current?.kind === next) return
    setSelectedId(index.entries.find(entry => entry.kind === next)?.id ?? '')
  }

  function selectEntry(id: string) {
    const entry = index?.entries.find(item => item.id === id)
    if (!entry) return
    setKind(entry.kind)
    setSelectedId(id)
    setNotice('')
  }

  async function download(scope: 'all' | 'one') {
    const entry = index?.entries.find(item => item.id === selectedId)
    if (scope === 'one' && !entry) return
    setDownloading(scope)
    setDownloadError('')
    try {
      await downloadResearch(group.id, scope === 'one' && entry ? { kind: entry.kind, id: entry.id, title: entry.title } : undefined)
    } catch (error) {
      setDownloadError(messageOf(error))
    } finally {
      setDownloading('')
    }
  }

  return <section className="ra-panel" aria-label="研究资料" hidden={!visible} aria-hidden={!visible || undefined}>
    <header className="ra-header">
      <div className="ra-heading">
        <h2 ref={heading} tabIndex={-1}><BookMarked size={16} aria-hidden="true" /> 研究资料</h2>
        <p title={group.title}>{group.title}</p>
      </div>
      <button type="button" className="icon-btn" aria-label="关闭研究资料" onClick={onClose}><X size={18} /></button>
    </header>
    {loading && <p className="ra-scroll" role="status">正在读取研究资料…</p>}
    {indexError && <div className="ra-scroll"><Trouble retry={() => setIndexAttempt(value => value + 1)}>{indexError}</Trouble></div>}
    {index && <ResearchArchiveView group={group} index={index} kind={kind} onKind={changeKind} selectedId={selectedId}
      onSelect={selectEntry} detail={detail} detailLoading={detailLoading} detailError={detailError}
      onRetryDetail={() => setDetailAttempt(value => value + 1)} onVisit={onVisit} onSource={onSource}
      onOpenConcept={onOpenConcept} onDownloadAll={() => void download('all')} onDownloadOne={() => void download('one')}
      downloading={downloading} findingId={findingId} onFinding={setFindingId}
      notice={[notice, downloadError].filter(Boolean).join(' ')} />}
  </section>
}
