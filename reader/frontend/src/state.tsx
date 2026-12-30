import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, RequestError } from './api'
import { clearNoteConflict, onFlush, saveAll, writeRecord } from './writes'
import {
  addPersonalTasks, courseRounds, defaults, idsOf, newNote, referenceTarget, relocate, today, type Claim, type Destination, type Library,
  type Note, type Panel, type Place, type Popup, type Preferences, type Progress, type Review, type Session,
  type Snapshot, type SelectionInfo, type SearchResult, type ClaimView,
} from './model'

export const notice = (message: string) => window.dispatchEvent(new CustomEvent('reader-notice', { detail: message }))
export const fail = (e: unknown) => notice(e instanceof Error ? e.message : '操作未完成，请稍后重试。')
type IndexView = {
  word?: string; matrix?: number; caseId?:string
  tab:string; term:string; level:string; section:string; source:string; theme:string; scroll:number
  graph?:{center:string;depth:string;filter:string;topic:string;books:boolean}
}
type PreviewSource='search'|'claims'|'summary'|IndexView

function useReadingTime(id: string, cursor: React.RefObject<Place>, distance: React.RefObject<number>) {
  const sessions = useRef(new Map<string, Session>())
  useEffect(() => {
    let last = Date.now()
    let activeAt = last
    let previous = distance.current
    let day = today()
    let key = crypto.randomUUID()
    let foreground = !document.hidden && document.hasFocus()
    const touch = () => { activeAt = Date.now() }
    function persist() {
      const s = sessions.current.get(key)
      if (s && s.seconds >= 1) {
        void writeRecord('/api/sessions', { ...s, seconds: Math.round(s.seconds) }, 'POST').catch(fail)
      }
    }
    function record() {
      const now = Date.now()
      const elapsed = Math.min(now, activeAt + 300000) - last
      if (foreground && elapsed > 0 && now-last < 30000) {
        const session = sessions.current.get(key) || { id:key, doc:id, date:day, seconds:0, chars:0 }
        session.seconds += elapsed / 1000
        session.chars += Math.min(1200, Math.max(0, distance.current-previous))
        if (cursor.current.doc === id) session.pos = cursor.current
        sessions.current.set(key, session)
      }
      previous = distance.current
      last = now
      if (day !== today()) {
        persist()
        key = crypto.randomUUID()
        day = today()
      }
    }
    function flush() { record(); persist() }
    function visibility() {
      record()
      foreground = !document.hidden && document.hasFocus()
      if (foreground) touch()
      else persist()
    }
    const tick = setInterval(record, 2000)
    const timer = setInterval(persist, 25000)
    const listeners = ['keydown','wheel','pointerdown','touchstart']
    listeners.forEach(n => window.addEventListener(n,touch,{passive:true}))
    const detach = onFlush(flush)
    window.addEventListener('pagehide',flush)
    window.addEventListener('focus',visibility)
    window.addEventListener('blur',visibility)
    document.addEventListener('visibilitychange',visibility)
    return () => {
      flush()
      detach()
      listeners.forEach(n => window.removeEventListener(n,touch))
      clearInterval(tick)
      clearInterval(timer)
      window.removeEventListener('pagehide',flush)
      window.removeEventListener('focus',visibility)
      window.removeEventListener('blur',visibility)
      document.removeEventListener('visibilitychange',visibility)
    }
  }, [id,cursor,distance])
  return sessions
}
export function useReaderModel(source: Library, initial: Snapshot) {
  const [reference]=useState(()=>referenceTarget(source))
  const [prefs, setPrefs] = useState<Preferences>({...defaults, ...initial.settings,
    ...(reference ? {lastDoc:reference.doc, panel:null, left:false, page:'scroll' as const}: {})})
  const lib = useMemo(() => addPersonalTasks(source, prefs.custom), [source, prefs.custom])
  const readingRounds = useMemo(()=>courseRounds(lib,prefs.conceptOrder),[lib,prefs.conceptOrder])
  const [progress, setProgress] = useState(initial.progress)
  const [notes, setNotes] = useState(initial.notes)
  const [reviews, setReviews] = useState(initial.reviews)
  const [claims, setClaims] = useState<Claim[]>([])
  const first = lib.docs[prefs.lastDoc]?.id || 'ch00'
  const [active, setActive] = useState(first)
  const doc = lib.docs[active]
  const [target, setTarget] = useState<Destination>({doc:first, i:0, ...(reference || initial.progress[first]?.pos), serial:0})
  const serial = useRef(0)
  const [preview, setPreview] = useState<Place | undefined>(prefs.reference ?? undefined)
  const [compare, setCompare] = useState<Place | undefined>(prefs.compare ?? undefined)
  const [trail, setTrail] = useState<{place:Place;source?:PreviewSource}[]>([])
  const [panel, setPanel] = useState<Panel | null>(prefs.panel || null)
  const [focus, setFocus] = useState(false)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [tab, setTab] = useState('')
  const [term, setTerm] = useState('')
  const [scope, setScope] = useState('all')
  const [searchResult, setSearchResult] = useState<SearchResult>()
  const [claimView, setClaimView] = useState<ClaimView>()
  const indexView=useRef<IndexView | undefined>(undefined)
  const [previewSource,setPreviewSource] = useState<PreviewSource>()
  const [summaryView,setSummaryView] = useState<{doc:string;scrollTop:number;expanded:string[]}>()
  const [draft, setDraft] = useState<Note>()
  const [table, setTable] = useState('')
  const [selection, setSelection] = useState<SelectionInfo>()
  const [mentor, setMentor] = useState({text:'',seed:'',doc:first,passage:''})
  const [percent, setPercent] = useState(progress[first]?.percent ?? 0)
  const [currentIndex, setCurrentIndex] = useState(target.i)
  const [backStack, setBackStack] = useState<Place[]>([])
  const cursor = useRef<Place>(target)
  const charPos = useRef<number | undefined>(undefined)
  const distance = useRef(0)
  const sessions = useReadingTime(active, cursor, distance)
  const [round, setRound] = useState(doc.round || prefs.round || 1)
  const sequence = useMemo(() => {
    const r = lib.docs[active].round
    return r ? idsOf(readingRounds[r-1]) : [active]
  }, [active, lib, readingRounds])
  const progressRef = useRef(progress)
  const positionTimer = useRef<number>(0)
  const unsaved = useRef<{pos:Place; percent:number} | null>(null)
  const settingsTimer = useRef(0)
  const settingsPatch = useRef<Partial<Preferences>>({})

  const flushSettings = useCallback(() => {
    clearTimeout(settingsTimer.current)
    const patch = settingsPatch.current
    if (!Object.keys(patch).length) return
    settingsPatch.current = {}
    void writeRecord('/api/settings', patch, 'PATCH').catch(e => {
      settingsPatch.current = {...patch, ...settingsPatch.current}
      fail(e)
    })
  }, [])
  const configure = useCallback((patch: Partial<Preferences>) => {
    setPrefs(prev => ({...prev, ...patch}))
    const persisted = {...patch}
    if (reference) {
      for(const key of ['lastDoc','left','round','panel','reference','compare','compareNote','page'] as const) delete persisted[key]
    }
    Object.assign(settingsPatch.current, persisted)
    clearTimeout(settingsTimer.current)
    settingsTimer.current = window.setTimeout(flushSettings, 220)
  }, [flushSettings,reference])

  const updateProgress = useCallback((id: string, patch: Progress) => {
    const next = {...progressRef.current, [id]:{...progressRef.current[id], ...patch, updated:Date.now()}}
    progressRef.current = next
    setProgress(next)
    void writeRecord('/api/progress/'+id, patch).catch(fail)
  }, [])
  const flush = useCallback(() => {
    clearTimeout(positionTimer.current)
    const saved = unsaved.current
    if (saved) {
      unsaved.current = null
      if(reference) void writeRecord('/api/progress/'+saved.pos.doc,{referencePos:saved.pos}).catch(fail)
      else updateProgress(saved.pos.doc, saved)
    }
    flushSettings()
  }, [flushSettings, updateProgress,reference])
  useEffect(() => {
    const hide = () => { if(document.hidden) flush() }
    const detach = onFlush(flush)
    window.addEventListener('pagehide',flush)
    document.addEventListener('visibilitychange',hide)
    return () => {
      flush()
      detach()
      window.removeEventListener('pagehide',flush)
      document.removeEventListener('visibilitychange',hide)
    }
  }, [flush])
  useEffect(() => {
    void api<Claim[]>('/api/claims').then(setClaims).catch(fail)
  }, [])

  const go = useCallback((place: string | Place, record=true) => {
    const id = typeof place === 'string' ? place : place.doc
    if (!lib.docs[id] && !id.startsWith('custom')) { notice('该资料暂未收录'); return }
    flush()
    const previous = cursor.current
    if (record && previous.doc) setBackStack(prev => [...prev.slice(-29), previous])
    const pos:Place = typeof place === 'string' ? (progressRef.current[id]?.pos || {doc:id,i:0}) : place
    setTarget({...pos, serial:++serial.current})
    setActive(id)
    setRound(lib.docs[id]?.round || (lib.docs[id]?.kind==='term'?2:id.startsWith('custom') ? 4 : 3))
    cursor.current = pos
    charPos.current = undefined
    setCurrentIndex(pos.i)
    setPercent(progressRef.current[id]?.percent || 0)
    setPopup(null)
    setSelection(undefined)
    setPanel(null)
    setPreview(undefined)
    setPreviewSource(undefined)
    setCompare(undefined)
    setTrail([])
    configure({lastDoc:id, panel:null, reference:null, compare:null, compareNote:null})
    if (window.innerWidth < 950) configure({left:false})
  }, [configure, flush, lib])
  const goBack = useCallback(() => {
    const item = backStack.at(-1)
    if (item) {
      setBackStack(b => b.slice(0,-1))
      go(item,false)
    }
  }, [go, backStack])
  const onCursor = useCallback((pos:Place, pct:number, chars:number) => {
    if (cursor.current.doc !== pos.doc) {
      flush()
      setActive(pos.doc)
      configure({lastDoc:pos.doc})
    } else if (charPos.current !== undefined) {
      distance.current += Math.max(0,chars-charPos.current)
    }
    cursor.current = pos
    charPos.current = chars
    setCurrentIndex(pos.i)
    setPercent(pct)
    unsaved.current = {pos,percent:pct}
    clearTimeout(positionTimer.current)
    positionTimer.current = window.setTimeout(flush, 460)
  }, [flush, configure])

  const open = (p: Popup, page='', restoring=false) => {
    if (p==='knowledge' && !restoring) indexView.current=undefined
    if (p==='summary' && !restoring) setSummaryView(undefined)
    setTab(page)
    setPopup(p)
    setSelection(undefined)
  }
  const show = (p: Panel | null) => {
    setPanel(p)
    setPopup(null)
    setFocus(false)
    setSelection(undefined)
    configure({panel:p})
  }
  const inspect = (place?: Place, push=true, origin?: 'search' | ClaimView) => {
    if (place && !lib.docs[place.doc]) return
    if (push && place && !reference && lib.docs[place.doc].kind==='term') {
      const previous=progressRef.current[place.doc]
      const now=Date.now()
      if (now-(previous?.lastLookup || 0)>60_000)
        updateProgress(place.doc,{lookups:(previous?.lookups || 0)+1,lastLookup:now})
    }
    if (origin && origin!=='search') setClaimView(origin)
    if (popup==='summary' && place) {
      const body=document.querySelector('.dialog-summary .modal-body')
      const expanded=Array.from(body?.querySelectorAll<HTMLElement>('.claim[open]') || [],el=>el.dataset.claim!)
      setSummaryView({doc:tab||active,scrollTop:body?.scrollTop || 0,expanded})
      setPreviewSource('summary')
    } else if (popup==='knowledge' && place && !origin && indexView.current) {
      setPreviewSource({...indexView.current,scroll:document.querySelector('.dialog-knowledge .modal-body')?.scrollTop || 0})
    } else if (push || !place) setPreviewSource(origin==='search'?'search':origin?'claims':undefined)
    if (push && panel==='lookup' && preview && place) {
      setTrail(items => [...items.slice(-20), {place:preview,source:previewSource}])
    } else if(!place || push) setTrail([])
    setPreview(place)
    configure({reference:place ? {...place,snippet:undefined} : null})
    show('lookup')
  }
  const previewBack = () => {
    const previous=trail.at(-1)
    inspect(previous?.place,false)
    setPreviewSource(previous?.source)
    setTrail(trail.slice(0,-1))
    if (previewSource==='search') open('search')
    if (previewSource==='claims') open('knowledge','claims')
    if (previewSource==='summary' && summaryView) open('summary',summaryView.doc,true)
    if (typeof previewSource==='object') {
      indexView.current=previewSource
      open('knowledge',previewSource.tab,true)
    }
  }
  const split = (place?: Place, text='', noteId?: string) => {
    setTerm(text)
    setCompare(place)
    show('compare')
    configure({compare:place ?? null,compareNote:noteId ?? null})
  }
  const ask = (seed='', text='', id=active) => {
    const passage=preview?.doc===id && lib.docs[id]?.kind==='term' ? preview.snippet || '' : ''
    setMentor({text,seed,doc:id,passage})
    show('tutor')
  }
  const search = (query='', area='all') => {
    setSearchResult(undefined)
    setTerm(query)
    setScope(area)
    open('search')
  }
  const edit = (note:Note = newNote(active,'note')) => {
    setDraft(note)
    open('editor')
  }
  const pendingNotes=useRef(new Map<string,Note>())
  const noteVersion=useRef(0)
  const touched=useRef(new Set<string>())
  const saveNote = useCallback(async (note:Note) => {
    noteVersion.current++
    touched.current.add(note.id)
    const replace=(next:Note)=>setNotes(items=>[next,...items.filter(x=>x.id!==next.id)])
    pendingNotes.current.set(note.id,note)
    const {saveState,...data}=note
    replace({...data,saveState:'pending'})
    try {
      const saved = await writeRecord<Note>('/api/notes/'+encodeURIComponent(note.id),data)
      if (pendingNotes.current.get(note.id)===note) {
        pendingNotes.current.delete(note.id)
        replace(saved)
      }
      return saved
    } catch (error) {
      if (pendingNotes.current.get(note.id)===note) replace({...data,
        saveState:error instanceof RequestError && error.status===409?'conflict':'failed'})
      throw error
    }
  }, [])
  const copying=useRef(new Set<string>())
  const preserveDraft=useCallback(async (note:Note)=>{
    const before=pendingNotes.current.get(note.id)
    if(!before || copying.current.has(note.id)) return false
    copying.current.add(note.id)
    try {
      const result=await writeRecord<{current:Note;copy:Note}>('/api/note-copies/'+encodeURIComponent(note.id),note)
      noteVersion.current++
      const resolved=pendingNotes.current.get(note.id)===before
      if (resolved) {
        pendingNotes.current.delete(note.id)
        clearNoteConflict(note.id)
      }
      setNotes(items=>resolved?[result.copy,result.current,...items.filter(x=>x.id!==note.id)]:[result.copy,...items])
      notice(resolved?'草稿已另存为私密副本，原笔记已更新。':'草稿已另存。请检查后续修改。')
      return resolved
    } finally {
      copying.current.delete(note.id)
    }
  },[])
  const reloadNotes=useCallback(async ()=>{
    await saveAll()
    const before=noteVersion.current
    const list=await api<Note[]>('/api/notes')
    if (pendingNotes.current.size || before!==noteVersion.current) {
      throw new Error('有笔记正在保存，请稍后刷新列表。')
    }
    setNotes(list)
  },[])
  useEffect(()=>{
    // Match the entire selection before attaching it to a changed document.
    // Ambiguous records keep the old fingerprint in the relocation list.
    let cancelled=false
    async function refreshNotes() {
      for (const n of initial.notes) {
        const d=source.docs[n.doc]
        if (cancelled) return
        if (!d || n.deleted || !n.loc?.version || n.loc.version===d.version) continue
        const match=await relocate(n.loc,n.parts)
        if (!cancelled && match.exact && !touched.current.has(n.id)) {
          await saveNote({...n,loc:match.loc,parts:match.parts})
        }
      }
    }
    void refreshNotes().catch(fail)
    return ()=>{cancelled=true}
  },[initial,source,saveNote])
  const mark = async (kind: string, info=selection) => {
    const item = newNote(info?.loc.doc || active,kind,info)
    if (!info) item.loc = cursor.current
    setSelection(undefined)
    window.getSelection()?.removeAllRanges()
    if (['note','correction','question'].includes(kind)) { edit(item); return }
    await saveNote(item)
    notice(kind === 'bookmark' ? '已添加书签' : '已保存到笔记')
  }
  const review = async (id: string, stage=0, enabled=true) => {
    const days = prefs.reviewDays[Math.min(stage, prefs.reviewDays.length-1)]
    const updated = await writeRecord<Review>('/api/reviews/'+id, {stage, enabled, completed:stage>0, due:Date.now()+days*86400000,snoozeUntil:0})
    setReviews(prev => ({...prev,[id]:updated}))
    notice(enabled ? '已加入复习，'+days+' 天后提醒' : '已移出复习')
  }
  const snooze = async (id:string) => {
    const later = new Date()
    later.setHours(24,0,0,0)
    const updated=await writeRecord<Review>('/api/reviews/'+id,{snoozeUntil:later.getTime()})
    setReviews(prev=>({...prev,[id]:updated}))
    notice('已推迟到明天')
  }
  const assessTerm = (id:string,correct:boolean) => {
    if(lib.docs[id]?.kind==='term') updateProgress(id,{needsPractice:!correct})
  }
  const reviewList = useMemo(() => {
    const due = Object.values(reviews).filter(x => x.enabled && x.due <= Date.now()).sort((a,b) => a.due-b.due)
    const practice=Object.keys(progress).filter(id=>progress[id].needsPractice)
    const repeated=Object.keys(progress).filter(id=>lib.docs[id]?.kind==='term' && (progress[id].lookups||0)>=3
      && progress[id].mastery!=='已经掌握' && progress[id].needsPractice!==false)
      .sort((a,b)=>(progress[b].lastLookup||0)-(progress[a].lastLookup||0))
    const questions=Object.keys(progress).filter(id=>progress[id].mastery==='尚有疑问')
    const difficult=new Set([...practice,...questions])
    const prerequisites=Object.values(lib.docs).filter(d=>d.kind==='term' && progress[d.id]?.mastery!=='已经掌握'
      && d.links?.some(link=>difficult.has(link.to) && /^(前提|是前提|形成|决定|构成|支撑|产生|解释)/.test(link.type))).map(d=>d.id)
    const ids = [
      ...notes.filter(n => n.kind === 'question' && !n.deleted && !n.tags?.includes('已解决')).map(n => n.doc),
      ...questions.filter(id => lib.docs[id]?.kind==='term'),
      ...practice,
      ...Object.keys(progress).filter(id => progress[id].reread),
      ...questions.filter(id => lib.docs[id]?.kind!=='term'),
      ...repeated,
      ...due.map(x => x.doc),
      ...prerequisites,
    ]
    return [...new Set(ids)].filter(id => lib.docs[id] && (!reviews[id]?.enabled || reviews[id].due <= Date.now())
      && (reviews[id]?.snoozeUntil || 0)<=Date.now())
  }, [notes,reviews,progress,lib])
  const allSessions = [...initial.sessions,...sessions.current.values()]
  const past = [...allSessions].sort((a,b) => b.date.localeCompare(a.date)).slice(0,60)
  const seconds = past.reduce((a,s) => a+s.seconds,0)
  const speed = seconds >= 180 ? Math.max(100,Math.min(1000,
    Math.round(60*past.reduce((a,s) => a+s.chars,0)/seconds))) : 350
  return {
    lib,prefs,configure,progress,updateProgress,assessTerm,notes,saveNote,preserveDraft,reloadNotes,mark,reviews,review,reviewList,snooze,
    sessions:allSessions,speed,doc,active,target,cursor,currentIndex,percent,onCursor,go,goBack,backStack,
    sequence,popup,open,setPopup,tab,panel,show,preview,inspect,previewBack,split,compare,trail,
    claims,focus,setFocus,term,scope,search,edit,draft,table,setTable,selection,setSelection,mentor,ask,
    round,setRound,readingRounds,flush,searchResult,setSearchResult,reference,claimView,previewSource,summaryView,indexView,
  }
}
export type ReaderModel = ReturnType<typeof useReaderModel>
export const Model = createContext<ReaderModel | null>(null)
export function useReader() {
  const model = useContext(Model)
  if (!model) throw new Error('阅读器尚未加载')
  return model
}
