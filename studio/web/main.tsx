import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowRight, ArrowUpRight, LibraryBig, Sparkles } from 'lucide-react'
import type { AgentPreferences, GroupSummary, ModelCatalog, ModelInfo, OcrInfo, ReadingPosition } from '../shared/types'
import { api, configured, messageOf } from './api'
import { SettingsButton, SettingsDialog, useSetting } from './settings'
import type { Preferences, SettingsProps } from './settings'
import { Brand, Trouble } from './ui'
import { chapterCount } from './volume'
import './styles.css'

const ReaderSpace = lazy(() => import('./reader').then(module => ({ default: module.ReaderSpace })))
const preferences: Preferences = { size: 19, theme: 'paper' }

type Route = { id: string; work: boolean }
function activeRoute(): Route | undefined {
  const match = window.location.hash.match(/^#(read|work)\/([^/]+)$/)
  if (match) try { return { id: decodeURIComponent(match[2]), work: match[1] === 'work' } } catch { return undefined }
}
const readerHref = (id: string) => `#read/${encodeURIComponent(id)}`
const workspaceHref = (id: string) => `#work/${encodeURIComponent(id)}`
function stored<T,>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) || 'null') as T ?? fallback } catch { return fallback }
}
function store(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* User preferences remain in this tab. */ }
}

function Cover({ group }: { group: GroupSummary }) {
  const sample = group.sample
  const economics = group.title === '政治经济学十书'
  return <div className={`cover-window ${sample ? 'window-red' : 'window-green'}`} aria-hidden="true">
    <div className="book-object">
      <div className="book-pages" />
      <div className="book-cover">
        <div className="book-border" />
        <div className="cover-series">知 墨 精 读</div>
        <div className="cover-title">
          {sample && group.title === '自学时，为什么还要请教别人？' ? <><span>自学时，</span><span>为什么还要</span><span>请教别人？</span></>
            : economics ? <><span>政治经济学</span><strong>十书</strong></> : group.title}
        </div>
        <div className="cover-engraving">{Array.from({ length: 10 }, (_, index) => <i key={index} style={{ '--line-index': index } as React.CSSProperties} />)}</div>
        <div className="cover-credit">{sample ? group.books.map(book => book.author).filter(Boolean).join('  ·  ') : '多 著 作 精 读'}</div>
      </div>
    </div>
  </div>
}

function Shelf({ groups, loading, error, retry, settings, onAgent, local }: {
  groups: GroupSummary[]; loading: boolean; error: string; retry: () => void;
  settings: SettingsProps; onAgent: () => void; local: boolean;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const model = settings.main.value
  useEffect(() => { document.title = '知墨 · 书架' }, [])
  return <div className="shelf-screen">
    <header className="topbar shelf-topbar"><div className="shelf-wrap topbar-inner"><Brand />
      <SettingsButton onClick={() => setSettingsOpen(true)} /></div></header>
    <main className="shelf-wrap shelf-main">
      <div className="shelf-intro"><div><h1>书架</h1><p>{loading ? '正在整理本机读本…' : `${groups.length} 部读本`}</p></div>
        {local && <span className="local-library"><LibraryBig size={16} />本机书库</span>}</div>
      {error && <Trouble retry={retry}>{error}</Trouble>}
      <div className="bookshelf">{groups.map(group => {
        const progress = Math.round(group.progress?.percent ?? 0)
        const started = Boolean(group.progress)
        const lastChapter = group.chapters.find(chapter => chapter.id === group.progress?.chapterId)
        return <article className="book-card" key={group.id}>
          <a className="cover-link" href={readerHref(group.id)} aria-label={`打开《${group.title}》`}><Cover group={group} /></a>
          <div className="book-info">
            <div className="book-meta"><span>{group.sample ? '公版试读' : '综合读本'}</span><span>{group.books.length} 部原著 <i /> {chapterCount(group)}</span></div>
            <h2>{group.title}</h2>
            <div className="book-progress"><div><span>{started ? lastChapter?.title || '已开始阅读' : '未开始'}</span><strong>{progress}%</strong></div>
              <progress max={100} value={progress} aria-label={`${group.title}阅读进度`} /></div>
            <a className="book-read" href={readerHref(group.id)}>{started ? '继续阅读' : group.sample ? '开始试读' : '开始阅读'}<ArrowUpRight size={17} /></a>
          </div>
        </article>
      })}</div>
      {!loading && !error && groups.length === 0 && <p className="dialog-empty">书架上暂无读本。</p>}
    </main>
    {groups.length > 0 && <div className="shelf-agent-wrap"><div className="shelf-wrap"><aside className="shelf-agent">
      <span className="agent-symbol"><Sparkles size={20} /></span><div><h2>精读 Agent</h2><p>{configured(model) ? '打开会话，讨论当前读本。' : '配置主模型后，可以就读本提问或改写选段。'}</p></div>
      {!configured(model) && <button className="quiet shelf-config" onClick={() => setSettingsOpen(true)}>配置主模型</button>}
      <button className="quiet shelf-agent-open" onClick={onAgent}>{configured(model) ? '打开对话' : '打开 Agent'}<ArrowRight size={17} /></button>
    </aside></div></div>}
    {settingsOpen && <SettingsDialog {...settings} onClose={() => setSettingsOpen(false)} />}
  </div>
}

function App() {
  const [route, setRoute] = useState(activeRoute)
  const [groups, setGroups] = useState<GroupSummary[]>([])
  const [libraryLoading, setLibraryLoading] = useState(true)
  const [libraryError, setLibraryError] = useState('')
  const [retry, setRetry] = useState(0)
  const [local, setLocal] = useState(false)
  const main = useSetting<ModelInfo>('/api/model')
  const models = useSetting<ModelCatalog>('/api/models')
  const ocr = useSetting<OcrInfo>('/api/ocr')
  const agent = useSetting<AgentPreferences>('/api/agent/preferences')
  const [startAgent, setStartAgent] = useState<string>()
  const [recentGroup, setRecentGroup] = useState(() => stored('zhimo-recent-group', ''))
  const previousGroup = useRef(route?.id)
  const [prefs, setPrefs] = useState<Preferences>(() => {
    const saved = stored('zhimo-reading-preferences', preferences)
    return { size: Number.isInteger(saved?.size) ? Math.min(28, Math.max(15, saved.size)) : preferences.size,
      theme: saved?.theme === 'night' || saved?.theme === 'white' ? saved.theme : 'paper' }
  })
  useEffect(() => {
    const update = () => { const route = activeRoute(); setRoute(route); if (!route) setStartAgent(undefined) }
    window.addEventListener('hashchange', update)
    window.addEventListener('popstate', update)
    return () => { window.removeEventListener('hashchange', update); window.removeEventListener('popstate', update) }
  }, [])
  useEffect(() => {
    if (route?.id) { setRecentGroup(route.id); store('zhimo-recent-group', route.id) }
    else if (previousGroup.current) requestAnimationFrame(() => {
      const active = document.activeElement
      if (active === document.body) document.querySelector<HTMLElement>('.shelf-topbar .brand')?.focus({ preventScroll: true })
    })
    previousGroup.current = route?.id
  }, [route?.id])
  useEffect(() => { document.documentElement.dataset.theme = prefs.theme; store('zhimo-reading-preferences', prefs) }, [prefs])
  useEffect(() => {
    const controller = new AbortController()
    setLibraryLoading(true)
    setLibraryError('')
    const options = { signal: controller.signal }
    api<GroupSummary[]>('/api/groups', options).then(setGroups)
      .catch(error => { if (!controller.signal.aborted) setLibraryError(messageOf(error)) })
      .finally(() => { if (!controller.signal.aborted) setLibraryLoading(false) })
    api<{ app: string }>('/api/health', options).then(health => setLocal(health.app === 'zhimo-studio')).catch(() => undefined)
    return () => controller.abort()
  }, [retry])
  const onProgress = useCallback((id: string, progress: ReadingPosition) => setGroups(items => items.map(group => group.id === id ? { ...group, progress } : group)), [])
  function openAgent() {
    const group = groups.find(item => item.id === recentGroup) || groups.find(item => item.sample) || groups[0]
    if (group) { setStartAgent(group.id); window.location.hash = readerHref(group.id) }
  }
  function openWorkspace() {
    if (!route) return
    window.history.pushState({ fromReader: route.id }, '', workspaceHref(route.id))
    setRoute({ id: route.id, work: true })
  }
  function returnToReader() {
    if (!route) return
    if (window.history.state?.fromReader === route.id) window.history.back()
    else { window.history.replaceState(null, '', readerHref(route.id)); setRoute({ id: route.id, work: false }) }
  }
  const settings: SettingsProps = { main, models, ocr, agent, prefs, onPrefs: setPrefs }
  if (!route) return <Shelf groups={groups} settings={settings} loading={libraryLoading} error={libraryError}
    retry={() => setRetry(value => value + 1)} local={local} onAgent={openAgent} />
  return <Suspense fallback={<p className="loading-body" role="status">正在打开读本…</p>}>
    <ReaderSpace key={route.id} id={route.id} work={route.work} initialAgent={startAgent === route.id}
      settings={settings} onWork={openWorkspace} onRead={returnToReader} onProgress={onProgress} />
  </Suspense>
}

createRoot(document.getElementById('root')!).render(<App />)
