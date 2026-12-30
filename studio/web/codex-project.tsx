import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { CommissionContext } from './commission-api'
import { CommissionSummary } from './commission-summary'
import type { AgentSelection, ProjectEvent, ProjectMemory, ProjectResult, ProjectView } from '../shared/agent-provider'
import type { SourcePage } from '../shared/types'
import { api, change, groupApi, messageOf, streamEvents } from './api'
import { Trouble } from './ui'

const path = '/api/agent/codex/project'
type Choice = { id: string; title: string }

const labels: Record<string, string> = {
  list_groups: '查看书架', get_group_map: '查阅书组地图', read_skill: '查阅阅读方法',
  find_concept: '查找概念', find_concept_relations: '分析概念关系', get_toc: '查阅目录',
  get_reading_progress: '读取阅读进度', search_sources: '检索原著', find_source: '查找出处',
  read_source_context: '回查原文', verify_citation: '核对引文', record_evidence: '保存原句',
  submit_research_result: '保存查证小结', list_preferences: '读取已授权偏好',
  get_task_status: '查看任务', inspect_materials: '检查材料', get_research_coverage: '检查覆盖',
  get_material_overview: '查看书稿', read_paragraph: '查阅读本', read_paragraphs: '查阅读本',
  search_reader: '检索读本', search_notes: '查阅笔记', list_source_images: '查看原书插图',
  open_location: '打开位置', propose_rewrite: '生成改写预览', create_artifact: '生成展示对象',
  save_personal_change: '保存个人记录',
}

function SourceExcerpt({ group, cite }: { group: string; cite: ProjectResult['citations'][number] }) {
  const [page, setPage] = useState<SourcePage>()
  const [error, setError] = useState('')
  async function open() {
    setError('')
    if (page) return setPage(undefined)
    try {
      const source = await api<SourcePage>(groupApi(group) + '/sources/' + encodeURIComponent(cite.sourceId) + '?at=' + cite.block)
      const block = source.blocks[cite.block - source.start]
      if (source.bookId !== cite.bookId || !block?.text.startsWith(cite.quote, cite.offset)) {
        throw Error('原著位置已变动，请重新核对这条引文。')
      }
      setPage(source)
    } catch (failure) { setError(messageOf(failure)) }
  }
  return <div className="codex-excerpt">
    <button type="button" className="quiet" onClick={() => void open()} aria-expanded={!!page}>
      《{cite.book}》第 {cite.block + 1} 段 · {page ? '收起原文' : '核对原文'}
    </button>
    {error && <Trouble>{error}</Trouble>}
    {page ? page.blocks.map(({ text }, index) => {
      const distance = page.start + index - cite.block
      if (Math.abs(distance) > 1) return null
      return <p key={index}>{distance ? text : <>{text.slice(0, cite.offset)}<mark>{cite.quote}</mark>
        {text.slice(cite.offset + cite.quote.length)}</>}</p>
    }) : <p>{cite.quote}</p>}
  </div>
}

const ArchivedArtifact = lazy(async () => ({ default: (await import('./workbench/index')).ArtifactView }))
type ArchivedSession = Pick<ProjectView['current'], 'messages' | 'draft' | 'results' | 'groupId' | 'artifacts'>

export function RestoredConversations() {
  const [sessions, setSessions] = useState<Choice[]>([])
  const [selected, setSelected] = useState('')
  const [saved, setSaved] = useState<ArchivedSession>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api<Choice[]>(path + '/restored', { signal }).then(rows => {
      if (!signal.aborted) setSessions(rows)
    }).catch(failure => { if (!signal.aborted) setError(messageOf(failure)) })
    return () => controller.abort()
  }, [])
  useEffect(() => {
    setSaved(undefined)
    if (!selected) return
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    void api<ArchivedSession>(path + '/restored/' + encodeURIComponent(selected), { signal }).then(row => {
      if (!signal.aborted) setSaved(row)
    }).catch(failure => { if (!signal.aborted) setError(messageOf(failure)) })
    return () => controller.abort()
  }, [selected])
  if (!sessions.length) return error ? <Trouble>{error}</Trouble> : null
  return <details className="codex-result">
    <summary>查看备份中的 Codex 会话</summary>
    <p className="subtle">这里显示备份时的本地记录。换账号后，请打开知墨项目，在当前账号下开始新对话。</p>
    <label>备份会话<select value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">选择会话</option>
      {sessions.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
    </select></label>
    {error && <Trouble>{error}</Trouble>}
    {saved && <div className="codex-project-history" tabIndex={0} aria-label="备份对话">
      {saved.messages.map((message, index) => <div key={index}>
        <strong>{message.role === 'user' ? '你' : 'Codex'}</strong>
        <p>{message.text}</p>
      </div>)}
      {saved.draft && <div><strong>备份时的草稿</strong><p>{saved.draft}</p></div>}
      {saved.groupId && saved.artifacts?.map(artifact => <Suspense key={artifact.id} fallback={<p>正在加载展示…</p>}>
        <ArchivedArtifact groupId={saved.groupId!} artifact={artifact} compact />
      </Suspense>)}
      {saved.groupId && saved.results?.map(record => <details key={record.id}>
        <summary>{record.title}</summary>
        {record.summary && <p>{record.summary}</p>}
        {record.citations.map(cite => <SourceExcerpt key={cite.id} group={saved.groupId!} cite={cite} />)}
      </details>)}
    </div>}
  </details>
}

export function CodexProject({ selection, onBack, onNavigate }:
  { selection: AgentSelection; onBack: () => void; onNavigate?: () => void }) {
  const [view, setView] = useState<ProjectView>()
  const library = useContext(CommissionContext)
  const job = library?.items.find(item => item.id === view?.current.commissionId)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'open' | 'sync' | 'send' | 'memory' | undefined>('open')
  const [memory, setMemory] = useState<ProjectMemory>()
  const [preference, setPreference] = useState('')
  const [share, setShare] = useState(false)
  const [activity, setActivity] = useState('')
  const [receipts, setReceipts] = useState<ProjectResult[]>([])
  const [reply, setReply] = useState<Record<number, string>>({})
  const [choices, setChoices] = useState<{ groups: Choice[]; commissions: Choice[] }>({ groups: [], commissions: [] })
  const [scope, setScope] = useState('')
  const inflight = useRef<AbortController | null>(null)
  const sent = useRef<{ id: string; session: string; text: string } | undefined>(undefined)
  const scroll = useRef<HTMLDivElement>(null)

  function begin(action: typeof busy) {
    inflight.current?.abort()
    inflight.current = new AbortController()
    setError('')
    setBusy(action)
    return inflight.current.signal
  }

  function show(next: ProjectView, keep = '') {
    setView(previous => ({ ...next, customized: next.customized ?? previous?.customized }))
    setActivity('')
    setReceipts([])
    setShare(false)
    const committed = sent.current?.session === next.current.id &&
      sent.current.id === next.current.completedRequest
    if (committed) sent.current = undefined
    setDraft(next.current.draft || (committed ? '' : keep))
  }

  async function open() {
    const signal = begin('open')
    try {
      const next = await change<ProjectView>(path, 'POST', {}, { signal })
      if (!signal.aborted) show(next)
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }

  useEffect(() => {
    const lists = new AbortController()
    void open()
    void Promise.all([
      api<Choice[]>('/api/groups', { signal: lists.signal }).catch(() => []),
      api<Choice[]>('/api/commissions', { signal: lists.signal }).catch(() => []),
    ]).then(([groups, commissions]) => { if (!lists.signal.aborted) setChoices({ groups, commissions }) })
    return () => { lists.abort(); inflight.current?.abort() }
  }, [])
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [view?.current.id, view?.current.revision, reply])

  const sessions = view && path + '/' + view.workspace + '/sessions'
  async function preferences(save = false) {
    if (!view || busy) return
    const signal = begin('memory')
    const url = path + '/' + view.workspace + '/memory'
    try {
      const value = save && memory
        ? await change<ProjectMemory>(url, 'PUT', { text: preference, revision: memory.revision }, { signal })
        : await api<ProjectMemory>(url, { signal })
      if (signal.aborted) return
      setMemory(value)
      setPreference(value.text)
      setShare(false)
      setActivity(save ? '项目偏好已保存。' : '')
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }
  async function sync(id: string) {
    if (!view || !sessions || busy) return
    const signal = begin('sync')
    try {
      const next = await change<ProjectView>(sessions + '/' + id + '/sync', 'POST', {}, { signal })
      if (!signal.aborted) show(next, id === view.current.id ? draft : '')
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }

  async function create() {
    if (!sessions || busy || !scope) return
    const [kind, ...parts] = scope.split(':')
    const signal = begin('sync')
    try {
      const next = await change<ProjectView>(sessions, 'POST', { kind, scope: parts.join(':') }, { signal })
      if (!signal.aborted) {
        show(next)
        setScope('')
      }
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }

  async function send() {
    if (!view || !sessions || busy || !draft.trim() || view.current.pending) return
    const signal = begin('send')
    const text = draft.trim()
    const session = view.current.id
    const previous = sent.current
    const requestId = previous?.text === text && previous.session === session ? previous.id : crypto.randomUUID()
    sent.current = { id: requestId, text, session }
    setReply({})
    setActivity('')
    setReceipts([])
    setShare(false)
    try {
      await streamEvents<ProjectEvent>(sessions + '/' + session + '/send', {
        text, requestId, revision: view.current.revision, selection, memoryRevision: share ? memory?.revision : undefined,
      }, signal, event => {
        if (event.type === 'delta') setReply(items => ({ ...items, [event.item]: (items[event.item] || '') + event.text }))
        if (event.type === 'message') setReply(items => ({ ...items, [event.item]: event.text }))
        if (event.type === 'tool') setActivity((labels[event.tool] ?? '查阅资料') +
          ({ running: '…', completed: '完成', failed: '未完成' })[event.status])
        if (event.type === 'result') setReceipts(rows => [...rows, event.result])
        if (event.type === 'synced') show(event.view)
        if (event.type === 'done') sent.current = undefined
      })
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally {
      if (!signal.aborted) {
        setReply({})
        setBusy(undefined)
      }
    }
  }

  return <div className="settings-form codex-settings codex-project">
    <fieldset>
      <div className="codex-heading">
        <h3>{view?.name || '知墨项目'}</h3>
        <button type="button" className="quiet" disabled={busy === 'send'} onClick={onBack}>返回 Codex 设置</button>
      </div>
      {busy === 'open' && <p className="subtle" role="status">正在核对本机 Codex 项目…</p>}
      {!view && !busy && <button className="outline" onClick={() => void open()}>重新打开</button>}
      {view && <>
        <p className="subtle">{view.mode === 'native' ? '可在 Codex 打开同名项目接续。' : '当前使用兼容模式。会话关联到知墨专属目录。'}</p>
        {view.otherAccount && <p className="subtle">已打开当前账号的项目。切回原账号可继续之前的会话。</p>}
        {!!view.customized?.length && <p className="subtle">已保留本地修改的项目文件。知墨回合使用随包规则和技能。</p>}
        <div>
          <button type="button" className="quiet" disabled={!!busy} aria-expanded={!!memory}
            onClick={() => { if (memory) { setMemory(undefined); setShare(false) } else void preferences() }}>
            {memory ? '收起项目偏好' : '项目偏好'}
          </button>
          {memory && <div className="codex-preferences">
            <label>阅读偏好<textarea rows={2} disabled={!!busy} value={preference} maxLength={2000}
              onChange={event => { setPreference(event.target.value); setShare(false) }} /></label>
            <p className="subtle">保存在本机项目的 MEMORY.md。清空后保存即可删除。授权读取的内容可能保留在 Codex 会话历史中。</p>
            <div className="codex-heading">
              <button type="button" className="outline" disabled={!!busy || preference === memory.text}
                onClick={() => void preferences(true)}>保存偏好</button>
              <label className="check-label"><input type="checkbox" checked={share}
                disabled={!!busy || preference !== memory.text || !preference.trim()}
                onChange={event => setShare(event.target.checked)} />允许下轮读取</label>
            </div>
          </div>}
        </div>
        <label>项目会话<select disabled={!!busy} value={view.current.id}
          onChange={event => void sync(event.target.value)}>
          {view.sessions.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        {(choices.groups.length > 0 || choices.commissions.length > 0) && <div className="model-profile-row">
          <label>创建或打开会话<select value={scope} disabled={!!busy} onChange={event => setScope(event.target.value)}>
            <option value="">选择书组或委托</option>
            {choices.groups.map(item => <option key={'reading:' + item.id} value={'reading:' + item.id}>精读 · {item.title}</option>)}
            {choices.commissions.map(item => <option key={'commission:' + item.id} value={'commission:' + item.id}>委托 · {item.title}</option>)}
          </select></label>
          <button className="outline" disabled={!!busy || !scope} onClick={() => void create()}>打开</button>
        </div>}
        {job && <CommissionSummary key={job.id} job={job} onNavigate={onNavigate} />}
        <div className="codex-project-history" tabIndex={0} ref={scroll} role="log" aria-label="项目对话">
          {view.current.messages.map((message, index) => <div key={index}>
            <strong>{message.role === 'user' ? '你' : 'Codex'}</strong>
            <p>{message.text}</p>
          </div>)}
          {busy === 'send' && <div>
            <strong>Codex</strong>
            <p>{Object.values(reply).join('\n\n') || '正在连接并核对会话…'}</p>
          </div>}
        </div>
        {activity && <p role="status" className="subtle">{activity}</p>}
        {view.current.groupId && [...(view.current.results ?? []), ...receipts].map(record =>
          <details className="codex-result" key={record.id}>
            <summary>{record.title} · {record.citations.length} 条原句</summary>
            {record.summary && <p>{record.summary}</p>}
            {record.citations.map(cite => <SourceExcerpt key={cite.id} group={view.current.groupId!} cite={cite} />)}
          </details>)}
        {view.current.warning && <Trouble>{view.current.warning}</Trouble>}
        {view.current.pending && <p className="subtle" role="status">上一条消息的发送结果待确认。请先同步会话。</p>}
        {view.current.groupId && <p className="subtle">开启原著查阅时，Codex 可查阅当前书组。已引用的原文可能保留在 Codex 会话历史中。</p>}
        <form onSubmit={event => { event.preventDefault(); void send() }}>
          <label>消息<textarea rows={3} maxLength={20000} value={draft} disabled={!!busy || view.current.pending}
            onChange={event => { sent.current = undefined; setDraft(event.target.value) }} /></label>
          <div className="form-buttons">
            <button type="button" className="outline" disabled={!!busy} onClick={() => void sync(view.current.id)}>
              {busy === 'sync' ? '同步中…' : '同步会话'}
            </button>
            <button className="solid" disabled={!!busy || view.current.pending || !draft.trim()}>发送</button>
          </div>
        </form>
      </>}
    </fieldset>
    {error && <Trouble>{error}</Trouble>}
  </div>
}
