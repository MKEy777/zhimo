import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowRight, ArrowUpRight, Check, Info, LibraryBig, Plus, Sparkles, X } from 'lucide-react'
import type { AgentPreferences, ModelCatalog, ModelInfo, OcrInfo, ReadingPosition } from '../shared/types'
import type { Commission } from '../shared/commission'
import type { AgentSelection } from '../shared/agent-provider'
import { api, configured, messageOf } from './api'
import { CommissionDialog, readerHref, type CommissionScreen } from './commission'
import { CommissionContext, useCommissions } from './commission-api'
import { ShelfResearch } from './commission-summary'
import { ShelfAgent, type ShelfInput } from './shelf-agent'
import { allowBookDrop, filesFromDrop, type CommissionSeed } from './commission-files'
import { GroupManager } from './group-manager'
import { useReadingPreferences } from './reading/preferences'
import { SettingsButton, SettingsDialog, useSetting } from './settings'
import type { SettingsProps } from './settings'
import { Brand, Trouble } from './ui'
import { chapterCount, type LightGroup } from './volume'
import './styles.css'
const BackupDialog = lazy(() => import('./backup').then(m => ({ default: m.BackupDialog })))
const ReaderSpace = lazy(() => import('./reader').then(module => ({ default: module.ReaderSpace })))
const AboutDialog = lazy(() => import('./system').then(module => ({ default: module.AboutDialog })))
const DiagnosticsDialog = lazy(() => import('./system').then(module => ({ default: module.DiagnosticsDialog })))

type Route = { id: string; work: boolean }
function activeRoute(): Route | undefined {
  const match = window.location.hash.match(/^#(read|work)\/([^/]+)$/)
  if (match) try { return { id: decodeURIComponent(match[2]), work: match[1] === 'work' } } catch { return undefined }
}
const workspaceHref = (id: string) => `#work/${encodeURIComponent(id)}`
const launchView = () => new URLSearchParams(window.location.search).get('view')

function Cover({ group }: { group: LightGroup }) {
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
            : economics ? <><span>政治经济学</span><strong>十书</strong></> : <span className="cover-custom">{group.title}</span>}
        </div>
        <div className="cover-engraving">{Array.from({ length: 10 }, (_, index) => <i key={index} style={{ '--line-index': index } as React.CSSProperties} />)}</div>
        <div className="cover-credit">{sample ? group.books.map(book => book.author).filter(Boolean).join('  ·  ')
          : group.books.length === 1 ? group.books[0].author || '单 书 精 读' : '多 著 作 精 读'}</div>
      </div>
    </div>
  </div>
}

function Shelf({ groups, loading, error, retry, settings, onAgent, onAbout, local, commission, offline }: {
  offline: boolean
  groups: LightGroup[]; loading: boolean; error: string; retry: () => void;
  settings: SettingsProps; onAgent: () => void; onAbout: () => void; local: boolean
  commission?: { library: ReturnType<typeof useCommissions>; count: number; start: (seed?: CommissionSeed) => void; tasks: () => void; manage: () => void }
}) {
  const [settingsOpen, setSettingsOpen] = useState<'advanced' | 'model' | 'codex'>()
  const shelfInput = useRef<ShelfInput>(null)
  const [backup, setBackup] = useState(false)
  const model = settings.main.value
  useEffect(() => { document.title = '知墨 · 书架' }, [])
  return <div className="shelf-screen" onDragOver={commission ? allowBookDrop : undefined} onDrop={commission ? event => {
    const files = filesFromDrop(event)
    if (!files.length) return
    if (!shelfInput.current?.acceptDrop(files)) commission.start({ files })
  } : undefined}>
    <header className="topbar shelf-topbar"><div className="shelf-wrap topbar-inner"><Brand />
      <div className="shelf-topbar-actions">
        <button className="quiet" type="button" aria-haspopup="dialog" onClick={onAbout}><Info size={17} />关于</button>
        <SettingsButton onClick={() => setSettingsOpen('advanced')} />
      </div></div></header>
    <main className="shelf-wrap shelf-main">
      <div className="shelf-intro"><div><h1>书架</h1><p>{loading ? '正在整理本机读本…' : `${groups.length} 部读本`}</p></div>
        {local && <span className="local-library"><LibraryBig size={16} />本机书库</span>}</div>
      {commission && <div className="shelf-commission commission-actions">
        <button className="solid" onClick={() => commission.start()}><Plus size={16} />新建书组</button>
        <button className="outline" onClick={commission.tasks}>编书委托{commission.count > 0 && ` · ${commission.count}`}</button>
        <button className="quiet" onClick={commission.manage}>管理书组</button>
        {offline && <button className="quiet" onClick={() => setBackup(true)}>数据与备份</button>}
      </div>}
      {error && <Trouble retry={retry}>{error}</Trouble>}
      {commission && <ShelfResearch />}
      <div className="bookshelf">{groups.map(group => {
        const progress = Math.round(group.progress?.percent ?? 0)
        const started = Boolean(group.progress)
        const lastChapter = group.chapters.find(chapter => chapter.id === group.progress?.chapterId)
        return <article className={group.sample ? 'book-card sample-card' : 'book-card'} key={group.id}>
          <a className="cover-link" href={readerHref(group.id)} aria-label={`打开《${group.title}》`}><Cover group={group} /></a>
          <div className="book-info">
            <div className="book-meta"><span>{group.sample ? '公版试读' : group.format === 'report' ? '研究报告' : '综合读本'}</span><span>{group.books.length} 部原著 <i /> {chapterCount(group)}</span></div>
            <h2>{group.title}</h2>
            {group.sample && <p className="sample-card-summary subtle">离线读三节正文，随读查词、核对原句。</p>}
            {group.incomplete && <span className="shelf-gap">有缺口 · 草稿可读</span>}
            <div className="book-progress"><div><span>{started ? lastChapter?.title || '已开始阅读' : '未开始'}</span><strong>{progress}%</strong></div>
              <progress max={100} value={progress} aria-label={`${group.title}阅读进度`} /></div>
            <a className="book-read" href={readerHref(group.id)}>{started ? '继续阅读' : group.sample ? '开始试读' : '开始阅读'}<ArrowUpRight size={17} /></a>
            {commission && <button className="quiet shelf-reresearch" aria-label={`用《${group.title}》的原著新建委托`}
              onClick={() => commission.start({ fromGroupId: group.id, fromGroupTitle: group.title })}>{group.sample ? '沿用示例原著' : '沿用原著新建委托'}</button>}
          </div>
        </article>
      })}</div>
      {!loading && !error && groups.length === 0 && <p className="dialog-empty">书架上暂无读本。</p>}
    </main>
    {commission ? <ShelfAgent ref={shelfInput} settings={settings} library={commission.library} tasks={commission.tasks}
      onAdvanced={(section = 'model') => setSettingsOpen(section)} onAgent={groups.length ? onAgent : undefined} />
      : groups.length > 0 && <div className="shelf-agent-wrap"><div className="shelf-wrap"><aside className="shelf-agent">
      <span className="agent-symbol"><Sparkles size={20} /></span><div><h2>精读 Agent</h2><p>{configured(model) ? '可以讨论读本，也可以委托编书。' : '配置主模型后，可以就读本提问或改写选段。'}</p></div>
      {!configured(model) && <button className="quiet shelf-config" onClick={() => setSettingsOpen('model')}>前往 API 设置</button>}
      {groups.length > 0 && <button className="quiet shelf-agent-open" onClick={onAgent}>{configured(model) ? '打开对话' : '打开 Agent'}<ArrowRight size={17} /></button>}
    </aside></div></div>}
    {settingsOpen && <SettingsDialog {...settings}
      initial={settingsOpen === 'advanced' ? undefined : settingsOpen} onClose={() => setSettingsOpen(undefined)} />}

    {backup && <Suspense fallback={<p role="status">正在打开数据与备份…</p>}><BackupDialog onClose={() => setBackup(false)} /></Suspense>}
  </div>
}

function App() {
  const [route, setRoute] = useState(activeRoute)
  const [view, setView] = useState(launchView)
  const [about, setAbout] = useState(false)
  const [groups, setGroups] = useState<LightGroup[]>([])
  const [libraryLoading, setLibraryLoading] = useState(true)
  const [libraryError, setLibraryError] = useState('')
  const [retry, setRetry] = useState(0)
  const [local, setLocal] = useState(false)
  const [hasCommission, setHasCommission] = useState(false)
  const [codex, setCodex] = useState<SettingsProps['codex']>({})
  const [offline, setOffline] = useState(false)
  const [commissionScreen, setCommissionScreen] = useState<CommissionScreen>()
  const [manage, setManage] = useState(false)
  const [published, setPublished] = useState<Commission[]>([])
  const refreshGroups = useCallback(async () => {
    const next = await api<LightGroup[]>('/api/groups')
    setGroups(next)
  }, [])
  const commissioned = useCommissions(hasCommission, items => {
    setPublished(current => [...current, ...items.filter(item => !current.some(existing => existing.id === item.id))])
    void refreshGroups().catch(() => undefined)
  })
  const main = useSetting<ModelInfo>('/api/model')
  const models = useSetting<ModelCatalog>('/api/models')
  const ocr = useSetting<OcrInfo>('/api/ocr')
  const agent = useSetting<AgentPreferences>('/api/agent/preferences')
  const [startAgent, setStartAgent] = useState<string>()
  const { prefs, setPrefs, recentGroup } = useReadingPreferences(route?.id)
  const previousGroup = useRef(route?.id)
  useEffect(() => {
    if (!hasCommission) return
    const url = new URL(window.location.href)
    const taskId = url.searchParams.get('commission')
    if (!taskId || !/^[\da-f-]{36}$/i.test(taskId)) return
    setCommissionScreen({ kind: 'task', id: taskId })
    url.searchParams.delete('commission')
    window.history.replaceState(window.history.state, '', url)
  }, [hasCommission])
  useEffect(() => {
    const update = () => {
      const route = activeRoute()
      setRoute(route)
      setView(launchView())
      if (!route) setStartAgent(undefined)
    }
    window.addEventListener('hashchange', update)
    window.addEventListener('popstate', update)
    return () => { window.removeEventListener('hashchange', update); window.removeEventListener('popstate', update) }
  }, [])
  useEffect(() => {
    if (!route?.id && previousGroup.current) requestAnimationFrame(() => {
      const active = document.activeElement
      if (active === document.body) document.querySelector<HTMLElement>('.shelf-topbar .brand')?.focus({ preventScroll: true })
    })
    previousGroup.current = route?.id
  }, [route?.id])
  useEffect(() => {
    const controller = new AbortController()
    setLibraryLoading(true)
    setLibraryError('')
    const options = { signal: controller.signal }
    api<LightGroup[]>('/api/groups', options).then(setGroups)
      .catch(error => { if (!controller.signal.aborted) setLibraryError(messageOf(error)) })
      .finally(() => { if (!controller.signal.aborted) setLibraryLoading(false) })
    const preference = new AbortController()
    function saved(event: Event) {
      preference.abort()
      setCodex({ saved: (event as CustomEvent<AgentSelection>).detail })
    }
    window.addEventListener('zhimo:codex-saved', saved)
    api<{ app: string; commissions?: boolean; offlineReading?: boolean; shelfCodex?: boolean }>('/api/health', options).then(async health => {
      if (health.shelfCodex) {
        const choice = await api<{ saved?: AgentSelection }>('/api/agent/codex/selection', { signal: preference.signal })
          .catch(() => ({ issue: '无法读取 Codex 选择，请重新连接。' }))
        if (!preference.signal.aborted) setCodex(choice)
      } else if (!preference.signal.aborted) setCodex(undefined)
      if (controller.signal.aborted) return
      setLocal(health.app === 'zhimo-studio')
      setOffline(health.offlineReading === true)
      setHasCommission(health.commissions === true)
    }).catch(() => undefined)
    return () => {
      controller.abort()
      preference.abort()
      window.removeEventListener('zhimo:codex-saved', saved)
    }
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
  const settings: SettingsProps = { main, models, ocr, agent, codex, prefs, onPrefs: setPrefs }
  const startCommission = (seed?: CommissionSeed) => setCommissionScreen({ kind: 'new', seed })
  const showTasks = () => setCommissionScreen({ kind: 'list' })
  const commission = hasCommission ? {
    library: commissioned,
    count: commissioned.items.filter(item => !['published', 'cancelled'].includes(item.status)).length,
    start: startCommission, tasks: showTasks, manage: () => setManage(true),
  } : undefined
  const currentCommission = commissionScreen ?? (hasCommission && view === 'tasks' ? { kind: 'list' } as const : undefined)
  function updateView(next?: 'diagnostics') {
    const url = new URL(window.location.href)
    if (next) url.searchParams.set('view', next)
    else url.searchParams.delete('view')
    if (next) window.history.pushState(window.history.state, '', url)
    else window.history.replaceState(window.history.state, '', url)
    setView(next ?? null)
  }
  return <CommissionContext.Provider value={{ items: commissioned.items, upsert: commissioned.upsert,
    open: (id, confirmCancel) => setCommissionScreen({ kind: 'task', id, confirmCancel }) }}>
    {!route ? <Shelf groups={groups} settings={settings} loading={libraryLoading} error={libraryError} offline={offline}
      retry={() => setRetry(value => value + 1)} local={local} onAgent={openAgent} onAbout={() => setAbout(true)} commission={commission} />
      : <Suspense fallback={<p className="loading-body" role="status">正在打开读本…</p>}>
        <ReaderSpace key={route.id} id={route.id} offline={offline} light={groups.find(group => group.id === route.id)?.light} work={route.work} initialAgent={startAgent === route.id}
          settings={settings} onWork={openWorkspace} onRead={returnToReader} onProgress={onProgress}
          onCommission={commission?.start} onTasks={commission?.tasks} />
      </Suspense>}
    {published.length > 0 && <aside className="commission-notice" aria-label="成书通知"><div role="status">
      {published.map(item => <div key={item.id}><Check size={17} /><span>《{item.outline?.title || item.title}》{item.incomplete ? '草稿可读 · 有缺口' : item.format === 'report' ? '已生成' : '已成书'}</span>
        <a className="quiet" href={readerHref(item.id)} onClick={() => setPublished(current => current.filter(task => task.id !== item.id))}>{item.format === 'report' ? '打开报告' : '打开读本'}<ArrowUpRight size={15} /></a></div>)}
    </div><button className="icon-btn" aria-label="关闭成书通知" onClick={() => setPublished([])}><X size={18} /></button></aside>}
    {currentCommission && <CommissionDialog key={currentCommission.kind === 'task' ? currentCommission.id : currentCommission.kind}
      initial={currentCommission} library={commissioned} settings={settings} onClose={() => {
      setCommissionScreen(undefined)
      if (view === 'tasks') updateView()
    }} />}
    {manage && <GroupManager groups={groups} offline={offline} onClose={() => setManage(false)} onChange={async () => {
      await refreshGroups()
      void commissioned.refresh().catch(() => undefined)
    }} />}
    {about && <Suspense fallback={null}><AboutDialog onClose={() => setAbout(false)} onDiagnostics={() => {
      setAbout(false)
      updateView('diagnostics')
    }} /></Suspense>}
    {view === 'diagnostics' && <Suspense fallback={<p className="loading-body" role="status">正在打开诊断…</p>}>
      <DiagnosticsDialog onClose={() => updateView()} />
    </Suspense>}
  </CommissionContext.Provider>
}

createRoot(document.getElementById('root')!).render(<App />)
