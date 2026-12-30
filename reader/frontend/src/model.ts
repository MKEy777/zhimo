import { api, send } from './api'

export interface Block {
  i: number
  refs?: Record<string,number>
  footnote?: boolean
  priorTips?: string[]
  sectionStart?: number
  hash: string
  text: string
  start: number
  line: number
  kind: string
  html?: string
  page?: number
  chapter?: number
  unit?: string
}
export interface Doc {
  id: string
  title: string
  kind: 'chapter' | 'concept' | 'term' | 'book' | 'note' | 'map' | 'method' | 'essay' | 'analysis'
  number?: number
  count: number
  version: string
  chars: number
  toc: { title: string; i: number; level: number }[]
  concepts?: string[]
  related?: string[]
  conflicts?: string[]
  upstream?: string[]
  downstream?: string[]
  evidence?: string[]
  terms?: string[]
  topics?: string[]
  senses?: string[]
  senseBook?: string
  example?: string
  distinction?: string
  question?: string
  answer?: string
  citations?: Array<Place & {quote:string}>
  links?: Array<{type:string;to:string}>
  challenge?: string
  mechanism?: string
  boundary?: string
  aliases?: string[]
  keywords?: string[]
  definition?: string
  sources?: { book: string; section: string; take: string }[]
  group?: string
  round?: number
  book?: string
  author?: string
  ref?: boolean
  hint?: string
  questions?: string[]
  recap?: string
  chapters?: string[]
  books?: string[]
  parent?: string
}
export interface Book {
  id: string
  author: string
  title: string
  docs: string[]
  ref: boolean
  chapters: string[]
  note: string
  hint: string
}
export interface Place {
  snippet?: string
  doc: string
  i: number
  unit?: string
  page?: number
  chapter?: number
  line?: number
  offset?: number
  quote?: string
  nth?: number
  hash?: string
  sample?: string
  before?: string
  after?: string
  version?: string
  dy?: number
  end?: boolean
  footer?: { dy:number; expanded:boolean }
}
export type Destination = Place & { serial: number }
export type Group = { title: string; ids: string[] }
export type Round = { name: string; groups: Group[] }
export type StudyRoute = { title:string; steps:string[] }
export type StudyCase = {
  id:string
  label:string
  question:string
  situation:string
  readings:{terms:string[]; explanation:string}[]
  conclusion:string
}
export interface Library {
  termCount: number
  study?: {routes:StudyRoute[]; cases:StudyCase[]}
  lexiconProblems: string[]
  revision: string
  docs: Record<string, Doc>
  books: Book[]
  rounds: Round[]
  claimCount: number
  anchorCount: number
}
export type Hit = Place & { title: string; text: string; kind: Doc['kind']; score?: number; noteId?: string; exactTerm?: boolean }
export type SearchResult = {
  term:string; scope:string; hybrid:boolean; mode:string; hits:Hit[]; scrollTop:number; opened:string
}
export type ClaimView = {term:string; book:string; expanded:string[]; scrollTop:number}
export type Anchor = { id: string; quote: string; section?: string; locations: Place[]; corrected?: boolean }
export type Claim = {
  terms?: string[]
  id: string; topic: string; proposition: string; premises: string[]; argument: string; scope: string
  counter: string; voice: string; book: string; anchors: Anchor[]; concepts: string[]
}
export type Progress = {
  needsPractice?: boolean; lookups?: number; lastLookup?: number
  doc?: string; pos?: Place; percent?: number; mastery?: string; done?: boolean; reread?: boolean; updated?: number
  referencePos?: Place
  unresolved?: Place | null
}
export type MarkPart = { i: number; hash: string; from: number; to: number; text: string }
export type Note = {
  id: string; doc: string; kind: string; title: string; text: string; quote: string; loc?: Place
  slot?: string
  saveState?: 'pending' | 'failed' | 'conflict'
  parts?: MarkPart[]; tags?: string[]; private?: boolean; deleted?: boolean; created?: number; updated?: number
}
export type Review = { doc: string; enabled: boolean; stage: number; due: number; history?: number[]; snoozeUntil?: number }
export type Session = { id: string; doc: string; date: string; seconds: number; chars: number; pos?: Place }
export type Snapshot = {
  settings: Partial<Preferences>; progress: Record<string, Progress>; notes: Note[]
  sessions: Session[]; reviews: Record<string, Review>
}
export type Panel = 'lookup' | 'notes' | 'tutor' | 'compare'
export type Popup = 'plan' | 'library' | 'knowledge' | 'notes' | 'stats' | 'search' | 'format'
  | 'settings' | 'outline' | 'summary' | 'raw' | 'editor' | 'table' | 'practice' | 'reading'
export type SelectionInfo = { loc: Place; quote: string; parts: MarkPart[]; x: number; y: number }
export type PageMode = 'scroll' | 'single' | 'double'
export type Preferences = {
  lastDoc: string; theme: string; font: string; size: number; leading: number; tracking: number
  spacing: number; width: number; indent: boolean; split: boolean; tips: boolean
  autoHide: boolean; page: PageMode; left: boolean; leftWidth: number; rightWidth: number
  reviewEnabled: boolean; reviewDays: number[]; recent: string[]; custom: string[]; noMotion: boolean
  panel?: Panel | null; reference?: Place | null; compare?: Place | null; round?: number
  compareNote?: string | null
  conceptOrder: 'guide' | 'topics'
}
export const defaults: Preferences = {
  lastDoc: 'ch00', theme: 'paper', font: 'serif', size: 20, leading: 1.95, tracking: 0.025,
  spacing: 0.85, width: 760, indent: true, split: false, tips: true, autoHide: false, page: 'scroll',
  left: true, leftWidth: 280, rightWidth: 360, reviewEnabled: true, reviewDays: [1, 3, 7, 14, 30],
  recent: [], custom: [], noMotion: false, conceptOrder:'guide',
}
export const kinds: Record<Doc['kind'], string> = {
  chapter: '综合读本', concept: '主题卡', term: '独立概念', book: '原著', note: '单书笔记', map: '跨书图',
  method: '核对方法', analysis: '跨书分析', essay: '独立分析',
}
export const noteKinds: Record<string, string> = {
  underline: '划线', double: '定义', question: '疑问', highlight: '重点', star: '收藏',
  bookmark: '书签', note: '批注', answer: '自测', essay: '独立分析', correction: '纠错',
}
export const numerals = '零一二三四五六七八九'
export const chapterLabel = (n: number) => n === 0 ? '导读' : '第' + (n < 10 ? numerals[n] : '十' + (n > 10 ? numerals[n-10] : '')) + '章'
export const roundLabel = (n: number) => '第' + numerals[n] + '轮'
export const pad = (n: number) => String(n).padStart(2, '0')
export const idsOf = (r: Round) => r.groups.flatMap(g => g.ids)

// Keep thematic classification independent of the order in 阅读顺序.md.
// Both views reference the same cards, notes and progress.
export function courseRounds(lib: Library, order: Preferences['conceptOrder']): Round[] {
  if(order==='topics') return lib.rounds
  const groups=idsOf(lib.rounds[0]).map(id=>lib.docs[id])
    .filter(d=>d.kind==='chapter' && d.concepts?.length)
    .map(d=>({title:pad(d.number!)+' · '+d.title, ids:d.concepts!}))
  return lib.rounds.map((r,n)=>n===1?{...r,groups}:r)
}
export const today = () => {
  const date = new Date()
  return [date.getFullYear(), pad(date.getMonth()+1), pad(date.getDate())].join('-')
}
export const dateLabel = (ms?: number) => ms ? new Date(ms).toLocaleDateString('zh-CN', {month:'short',day:'numeric'}) : ''
export const timeLabel = (seconds: number) => seconds >= 3600
  ? Math.floor(seconds/3600)+' 小时 '+ Math.floor(seconds%3600/60)+' 分钟'
  : seconds > 0 && seconds < 60 ? '不足 1 分钟' : Math.floor(seconds/60)+' 分钟'
export const titleOf = (doc?: Doc) => doc?.kind === 'note' ? doc.title+' · 单书笔记'
  : doc?.kind==='term' && doc.senses?.length ? doc.title+' · '+(doc.senseBook || doc.author) : doc?.title || '未定位资料'
export const sectionAt = (doc: Doc, i: number) => doc.toc.findLast(s => s.i <= i)?.title || ''
export const getBook = (lib: Library, id?: string) => lib.books.find(b => b.id === id)
export const estimate = (chars: number, speed=350) => Math.max(1, Math.round(chars/speed))
export const isMarked = (n: Note) => !n.deleted && n.parts?.length && n.kind !== 'bookmark'

export function openReference(place: Place) {
  const query = new URLSearchParams({read:place.doc,i:String(place.i)})
  if (place.quote) query.set('quote',place.quote.slice(0,480))
  if (place.nth) query.set('nth',String(place.nth))
  if (place.offset) query.set('offset',String(place.offset))
  window.open('/#'+query, '_blank', 'noopener,noreferrer')
}

export function referenceTarget(lib:Library): Place | undefined {
  const params=new URLSearchParams(location.hash.slice(1))
  const id=params.get('read') || ''
  if (!Object.hasOwn(lib.docs,id)) return
  const number=(key:string,max:number)=>Math.max(0,Math.min(max,Math.trunc(Number(params.get(key))||0)))
  return {doc:id,i:number('i',lib.docs[id].count-1),offset:number('offset',100000),
    quote:params.get('quote')?.slice(0,480),nth:number('nth',500)}
}

export function newNote(doc: string, kind: string, selection?: SelectionInfo): Note {
  return {
    id: crypto.randomUUID(), doc, kind, text: '', title: '', tags: [], quote: selection?.quote || '',
    loc: selection?.loc, parts: selection?.parts,
  }
}

export async function relocate(loc:Place, parts?:MarkPart[], candidate?:number) {
  const result = await send<{i:number;exact:boolean;loc:Place;parts:MarkPart[];alternatives?:number[]}>(
    '/api/locate',{...loc,parts,candidate})
  return {...result, loc:result.exact ? {...loc,...result.loc} : {...loc,i:result.i}}
}

export function addPersonalTasks(lib: Library, tasks: string[]): Library {
  const docs = { ...lib.docs }
  const groups = [lib.rounds[3].groups[0]]
  if (tasks.length) {
    const ids = tasks.map((title, n) => {
      const id = 'custom'+n
      docs[id] = { id,title,group:'我的问题',kind:'essay',round:4,chars:0,toc:[],count:1,version:id }
      return id
    })
    groups.push({ title: '我的问题', ids })
  }
  return { ...lib, docs, rounds: [...lib.rounds.slice(0,3), { ...lib.rounds[3], groups }] }
}

const cache = new Map<string, Promise<Block[]>>()
export const chunkSize = (d: Doc) => d.kind === 'book' ? 30 : 160

export function blocksFor(doc: Doc, from: number) {
  if (doc.id.startsWith('custom')) return Promise.resolve<Block[]>([{
    kind: 'p', text: '记录你的判断、支持它的原文证据，以及可能改变判断的反例。', line: 0, i: 0, start: 0, hash: doc.id,
  }])
  const key = [doc.id,doc.version,from].join('/')
  const existing = cache.get(key)
  if (existing) return existing
  const loading = api<Block[]>('/api/documents/'+doc.id+'/blocks?start='+from+'&limit='+chunkSize(doc))
    .catch(e => { cache.delete(key); throw e })
  cache.set(key, loading)
  if (cache.size > 72) cache.delete(cache.keys().next().value!)
  return loading
}
