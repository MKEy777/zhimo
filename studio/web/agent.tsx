import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ArrowLeft, ArrowUp, BookOpen, Check, ChevronDown, CircleStop, Cpu, History, Maximize2, Paperclip, Plus, Settings2, Sparkles, X } from 'lucide-react'
import { type AgentPreferences, type AgentRequest, type Compaction, type Message, type ModelCatalog,
  type ContextUsage, type ModelInfo, type ModelSelection, type Passage, type ReaderGroup, type Thread, type TurnContext } from '../shared/types'
import { api, change, configured, groupApi, messageOf, streamAgent } from './api'
import { CitationLinks } from './concepts'
import type { OpenCitation } from './concepts'
import { Dialog, Trouble } from './ui'
import { answerStyles, SettingsButton } from './settings'
import { Markdown } from './markdown'
import { thinkingLabels } from './model-profiles'
import { ModelPicker } from './model-picker'
import { ACCEPT_BOOKS, allowBookDrop, filesFromDrop, preferredResearchMode, requestsBookResearch, type CommissionSeed } from './commission-files'

const Compare = lazy(() => import('./compare'))
const Transcript = lazy(() => import('./transcript'))

export type Turn = { message: Message; passage?: Passage; steps?: string[]; pending?: boolean; stopped?: boolean }
const fromMessages = (messages: Message[]): Turn[] => {
  let passage: Passage | undefined
  return messages.map(message => {
    if (message.role === 'user') passage = message.passage
    return { message, passage }
  })
}

export function useAgent(groupId: string, prefs?: AgentPreferences, catalog?: ModelCatalog, researchEnabled = false) {
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<File[]>([])
  const [passage, setPassage] = useState<Passage>()
  const [intent, setIntent] = useState<AgentRequest['intent']>('ask')
  const [threads, setThreads] = useState<Thread[]>([])
  const [historyError, setHistoryError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [threadId, setThreadId] = useState<string>()
  const [pickedModel, setPickedModel] = useState<ModelSelection>()
  const [switchingModel, setSwitchingModel] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [summary, setSummary] = useState<Compaction>()
  const [meter, setMeter] = useState<ContextUsage>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [compactionError, setCompactionError] = useState('')
  const [omit, setOmit] = useState({ lookup: false, history: false, preferences: false })
  const context: TurnContext = {
    lookup: Boolean(prefs?.lookup && !omit.lookup),
    includeHistory: Boolean(threadId && prefs && prefs.memory !== 'off' && !omit.history),
    includePreferences: Boolean(prefs && (prefs.instructions || prefs.style !== 'concise') && !omit.preferences),
  }
  const profile = catalog?.profiles.find(item => item.id === (pickedModel?.profileId || catalog.defaultId))
  const selection = pickedModel ?? (profile ? { profileId: profile.id, thinking: profile.defaultThinking } : undefined)
  const contextWindow = profile?.contextWindow ?? meter?.contextWindow
  const contextTokens = meter?.tokens ?? (!threadId ? 0 : undefined)
  const busySwitch = useRef(false)
  function resetContext() {
    setOmit({ lookup: false, history: false, preferences: false })
  }
  const pending = useRef<AbortController | null>(null)
  const compression = useRef<AbortController | null>(null)
  const lifecycle = useRef<AbortController | null>(null)
  const currentHistory = useRef(0)
  const currentGroup = groupApi(groupId)
  async function refreshHistory() {
    const generation = ++currentHistory.current
    const signal = lifecycle.current?.signal
    setHistoryError('')
    try {
      const saved = await api<Thread[]>(`${currentGroup}/threads`, { signal })
      if (!signal?.aborted && generation === currentHistory.current) setThreads(saved)
    } catch (failure) {
      if (!signal?.aborted && generation === currentHistory.current) setHistoryError(messageOf(failure))
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    return () => { controller.abort(); pending.current?.abort(); compression.current?.abort() }
  }, [groupId])
  function attach(next?: Passage) {
    setPassage(next)
    if (!next) setIntent('ask')
  }
  function openThread(thread?: Thread) {
    if (pending.current || compression.current || busySwitch.current) return
    resetContext()
    setThreadId(thread?.id)
    setPickedModel(thread?.selection)
    setTurns(fromMessages(thread?.messages || []))
    setSummary(thread?.compaction)
    setMeter(thread?.contextUsage)
    setCompactionError('')
    setError('')
    setDraft('')
    setAttachments([])
    attach(undefined)
    setHistoryOpen(false)
  }
  async function send(chapterId?: string, text = draft) {
    const question = text.trim()
    if (!prefs || !selection || pending.current || compression.current || busySwitch.current || (!question && intent !== 'rewrite') || (intent === 'rewrite' && !passage)) return
    const controller = new AbortController()
    const signal = lifecycle.current?.signal
    pending.current = controller
    const input: AgentRequest = {
      question: question || '请把选中的文字改写得更清楚。', intent, chapterId: passage?.chapterId || chapterId,
      passage, threadId, context, selection, ...(researchEnabled && intent === 'ask' && !passage && context.lookup ? { research: true } : {}),
    }
    const user: Message = { id: crypto.randomUUID(), role: 'user', text: input.question, passage }
    const answer = crypto.randomUUID()
    let started = false
    let finished = false
    const patch = (update: (turn: Turn) => Turn) => setTurns(items => items.map(turn => turn.message.id === answer ? update(turn) : turn))
    setSending(true)
    setError('')
    setDraft('')
    attach(undefined)
    setTurns(current => [...current, { message: user, passage }, { message: { id: answer, role: 'assistant', text: '' }, passage, pending: true }])
    try {
      await streamAgent(groupId, input, controller.signal, event => {
        if (signal?.aborted) return
        switch (event.type) {
          case 'start': started = true; setThreadId(event.threadId); setPickedModel(selection); break
          case 'compacted': setSummary(event.compaction); break
          case 'step': patch(turn => ({ ...turn, steps: [...(turn.steps || []), event.text] })); break
          case 'delta': patch(turn => ({ ...turn, message: { ...turn.message, text: turn.message.text + event.text } })); break
          case 'done':
            finished = true
            setMeter(event.contextUsage)
            resetContext()
            patch(turn => ({ ...turn, message: event.message, pending: false }))
            break
        }
      })
    } catch (failure) {
      if (!signal?.aborted && !finished) {
        if (controller.signal.aborted) patch(turn => ({ ...turn, pending: false, stopped: true }))
        else {
          setError(messageOf(failure))
          setTurns(items => items.filter(turn => turn.message.id !== answer && (started || turn.message.id !== user.id)))
        }
        setDraft(current => current || question)
        setPassage(current => current || passage)
        setIntent(current => current === 'rewrite' ? current : intent)
      }
    } finally {
      pending.current = null
      if (!signal?.aborted) {
        setSending(false)
        if (started || finished) void refreshHistory()
      }
    }
  }
  async function chooseModel(value: ModelSelection) {
    if (pending.current || compression.current || busySwitch.current) return
    if (!threadId) { setPickedModel(value); return }
    busySwitch.current = true
    setSwitchingModel(true)
    try {
      const { contextUsage, ...saved } = await change<ModelSelection & { contextUsage?: ContextUsage }>(`${currentGroup}/threads/${encodeURIComponent(threadId)}/model`, 'PUT', value,
        { signal: lifecycle.current?.signal })
      setPickedModel(saved)
      setMeter(contextUsage)
      setThreads(current => current.map(thread => thread.id === threadId ? { ...thread, selection: saved, contextUsage } : thread))
    } finally {
      busySwitch.current = false
      setSwitchingModel(false)
    }
  }
  async function compactThread() {
    if (!threadId || !context.includeHistory || compression.current || pending.current || busySwitch.current) return
    const controller = new AbortController()
    compression.current = controller
    setCompactionError('')
    setCompacting(true)
    try {
      const { contextUsage, ...value } = await change<Compaction & { contextUsage?: ContextUsage }>(
        `${currentGroup}/threads/${encodeURIComponent(threadId)}/compact`, 'POST', {}, { signal: controller.signal })
      setSummary(value)
      setMeter(contextUsage)
      void refreshHistory()
    } catch (failure) {
      if (!controller.signal.aborted) setCompactionError(messageOf(failure))
    } finally {
      compression.current = null
      setCompacting(false)
    }
  }
  function showHistory() { setHistoryOpen(open => !open); void refreshHistory() }
  return { draft, setDraft, attachments, setAttachments, passage, attach, intent, setIntent, historyOpen, showHistory, threads, historyError, refreshHistory,
    threadId, turns, summary, contextWindow, contextTokens, error, sending, send, openThread, prefs, context, omit, setOmit, profile, selection, catalog, chooseModel, switchingModel,
    compactThread, compacting, compactionError, stopCompaction: () => compression.current?.abort(), cancel: () => pending.current?.abort() }
}

export type AgentState = ReturnType<typeof useAgent>
export type EditAction = (passage: Passage, replacement: string) => Promise<void>

type AgentProps = {
  kind: 'side' | 'work'; group: ReaderGroup; model?: ModelInfo; modelError: string; state: AgentState; chapterId?: string;
  onClose: () => void; onExpand: () => void; onSettings: () => void; onSource: OpenCitation; onReplace: EditAction;
  onCommission?: (seed: CommissionSeed) => void; onTasks?: () => void; onRead: (passage: Passage) => void; closeRef?: React.Ref<HTMLButtonElement>; composerRef?: React.RefObject<HTMLTextAreaElement | null>;
}

function ContextDialog({ state, group, ready, onClose }: { state: AgentState; group: ReaderGroup; ready: boolean; onClose: () => void }) {
  const { prefs, passage, omit, setOmit, threadId } = state
  if (!prefs) return null
  const history = threadId && prefs.memory !== 'off'
  const preferences = Boolean(prefs.instructions || prefs.style !== 'concise')
  const complete = state.turns.filter(turn => turn.message.role === 'assistant' && !turn.pending && !turn.stopped).length
  const canCompact = ready && state.context.includeHistory && complete - (state.summary?.turns ?? 0) >= 2
  return <Dialog title="本次上下文" className="turn-context" onClose={onClose}>
    <div className="context-options">
      {state.contextWindow && <ContextUsageDetails state={state} />}
      <p className="subtle">本次会发送你的问题和附加的选段。下面的调整只用于下一次回复。</p>
      {passage && <div className="context-passage"><p>{passage.text}</p>
        <button className="quiet" onClick={() => state.attach()}>移除选段</button></div>}
      <label><input type="checkbox" disabled={!prefs.lookup} checked={prefs.lookup && !omit.lookup}
        onChange={event => setOmit({ ...omit, lookup: !event.target.checked })} />查阅《{group.title}》</label>
      <p className="subtle">{prefs.lookup ? '附带书目、目录、章节和选段出处，允许查读本、概念与原著。' : '已在 Agent 设置中关闭书组查阅。'}</p>
      <label><input type="checkbox" disabled={!history || state.compacting} checked={state.context.includeHistory}
        onChange={event => setOmit({ ...omit, history: !event.target.checked })} />附带本会话历史</label>
      <p className="subtle">{prefs.memory === 'off' ? '已在 Agent 设置中关闭。' : !threadId ? '当前为新会话。'
        : '附带本会话的摘要和近期原话，可能包含之前引用的材料。'}</p>
      <label><input type="checkbox" disabled={!preferences} checked={preferences && !omit.preferences}
        onChange={event => setOmit({ ...omit, preferences: !event.target.checked })} />使用回答偏好</label>
      <p className="subtle">{answerStyles[prefs.style]}{prefs.instructions && ` · ${prefs.instructions}`}</p>
      {state.summary && <details className="session-summary">
        <summary>已压缩 {state.summary.turns} 轮{state.summary.usage ? ` · 上次 ${state.summary.usage.toLocaleString('zh-CN')} tokens` : ''}</summary>
        <p>{state.summary.summary}</p>
      </details>}
      {state.compactionError && <Trouble>{state.compactionError}</Trouble>}
      <div className="form-buttons">
        {canCompact && <button className="outline" disabled={state.compacting} onClick={() => void state.compactThread()}
          title="调用当前会话模型压缩较早的问答">{state.compacting ? '正在压缩…' : '压缩会话'}</button>}
        {state.compacting && <button className="quiet" onClick={state.stopCompaction}>停止压缩</button>}
        <button className="solid" disabled={state.compacting} onClick={onClose}>完成</button>
      </div>
    </div>
  </Dialog>
}

function currentUsage(state: AgentState) {
  const pct = state.contextWindow && state.contextTokens !== undefined
    ? Math.round(100 * state.contextTokens / state.contextWindow) : undefined
  const fraction = pct === undefined ? 0 : Math.min(100, pct)
  return { pct, fraction }
}

function ContextUsageDetails({ state }: { state: AgentState }) {
  const { pct, fraction } = currentUsage(state)
  const window = state.contextWindow?.toLocaleString('zh-CN')
  const used = state.contextTokens?.toLocaleString('zh-CN')
  return <section className="session-context-usage" aria-label="上下文占用">
    <div><strong>{pct === undefined ? '会话上下文' : `${pct}% 已用`}</strong>
      <span>{used === undefined ? `窗口 ${window} tokens` : `${used} / ${window} tokens`}</span></div>
    <progress max={100} value={fraction} aria-label="上下文占用比例" />
    <p>{used === undefined ? '发出下一条消息后更新占用。' : '由 Pi 估算，包含用于续聊的历史和压缩摘要。'}</p>
  </section>
}

function HistoryList({ state, workspace, onOpen }: { state: AgentState; workspace?: boolean; onOpen: (thread: Thread) => void }) {
  useEffect(() => { if (workspace) void state.refreshHistory() }, [workspace])
  return <div className={`history-list${workspace ? ' work-history' : ''}`}>
    {workspace && <div className="history-heading"><h3>会话</h3></div>}
    {state.historyError && <Trouble retry={() => void state.refreshHistory()}>{state.historyError}</Trouble>}
    {!state.historyError && !state.threads.length && <p className="subtle">暂无历史会话</p>}
    {state.threads.map(thread => <button className="history-item" key={thread.id} aria-current={thread.id === state.threadId || undefined}
      disabled={state.sending || state.compacting || state.switchingModel} onClick={() => onOpen(thread)}><span>{thread.title || '未命名会话'}</span><small>{thread.messages.length} 条消息</small></button>)}
  </div>
}

export function AgentPanel({ kind, group, model, modelError, state, chapterId, onClose, onExpand, onSettings, onSource, onReplace, onCommission, onTasks, onRead, closeRef, composerRef }: AgentProps) {
  const selected = state.profile ?? model
  const ready = configured(state.profile)
  const workspace = kind === 'work'
  const localInput = useRef<HTMLTextAreaElement>(null)
  const inputRef = composerRef || localInput
  function openThread(thread?: Thread) {
    state.openThread(thread)
    inputRef.current?.focus({ preventScroll: true })
  }
  const { attachments, setAttachments } = state
  const filePicker = useRef<HTMLInputElement>(null)
  const locked = state.sending || state.compacting || state.switchingModel
  const [contextOpen, setContextOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const reduced = state.omit.lookup || state.omit.history || state.omit.preferences
  const { pct, fraction } = currentUsage(state)
  const [picked, pick] = useState<string>()
  const latest = state.turns.findLast(turn => turn.message.role === 'assistant' && !turn.pending && (turn.message.replacement || turn.message.citations?.length))
  const view = state.turns.find(turn => turn.message.id === picked) || latest
  const researchRequest = Boolean(onCommission && state.intent === 'ask' && !state.passage && requestsBookResearch(state.draft))
  const opensCommission = Boolean(onCommission && (attachments.length || researchRequest))
  function openCommission(reuse: boolean) {
    const draft = state.draft
    const files = reuse ? undefined : attachments
    onCommission?.({
      question: draft.trim(), files, selection: state.selection, mode: preferredResearchMode(draft),
      ...(reuse ? { fromGroupId: group.id, fromGroupTitle: group.title } : {}),
      onCreated: () => {
        if (files?.length) setAttachments(current => current.filter(file => !files.includes(file)))
        state.setDraft(current => current === draft ? '' : current)
      },
    })
  }
  function proposeResearch(proposal: NonNullable<Message['research']>) {
    onCommission?.({
      ...proposal, selection: state.selection, fromGroupId: group.id, fromGroupTitle: group.title,
    })
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (locked) return
    if (opensCommission) {
      openCommission(!attachments.length)
      return
    }
    if (ready) void state.send(chapterId)
  }
  function renderCompare(turn: Turn): ReactNode {
    return turn.message.replacement && turn.passage && <Suspense fallback={<p role="status">正在对比修改…</p>}><Compare key={turn.message.id} group={group} passage={turn.passage} replacement={turn.message.replacement} onReplace={onReplace} /></Suspense>
  }
  return <section className={`agent-panel ${workspace ? 'agent-work' : 'agent-side'}`} aria-label={workspace ? 'Agent 工作台' : '精读 Agent'}>
    <header className="agent-bar">
      <div className="agent-title">{workspace && <button type="button" className="quiet work-back" ref={closeRef} onClick={onClose}><ArrowLeft size={17} />返回精读</button>}
        <span className="agent-symbol"><Sparkles size={18} /></span><div><strong>{workspace ? 'Agent 工作台' : '精读 Agent'}</strong>
          <small title={state.turns[0]?.message.text}>{state.turns[0]?.message.text || '新会话'}</small></div></div>
      <div className="agent-actions">
        <button type="button" className={workspace ? 'quiet' : 'icon-btn'} aria-label="新会话" title="新会话"
          disabled={state.sending || state.compacting || state.switchingModel} onClick={() => openThread()}><Plus size={18} />{workspace && <span>新会话</span>}</button>
        {!workspace && <><button className="icon-btn" aria-label="历史会话" aria-expanded={state.historyOpen} onClick={state.showHistory}><History size={17} /></button>
          <button className="icon-btn" aria-label="展开 Agent 工作台" onClick={onExpand}><Maximize2 size={16} /></button>
          <button className="icon-btn" aria-label="收起 Agent" ref={closeRef} onClick={onClose}><X size={20} /></button></>}
        {workspace && onTasks && <button className="quiet" onClick={onTasks}>编书委托</button>}
        {workspace && <SettingsButton onClick={onSettings} />}
      </div>
    </header>
    {!workspace && state.historyOpen && <HistoryList state={state} onOpen={openThread} />}
    <div className="agent-layout">
      {workspace && <HistoryList state={state} workspace onOpen={openThread} />}
      <div className="agent-conversation">
        <Suspense fallback={<div className="transcript" role="status">正在打开会话…</div>}>
          <Transcript state={state} chapterId={chapterId} welcome={state.turns.length === 0 && <div className="agent-welcome"><span className="welcome-icon"><BookOpen size={23} /></span><h3>{ready ? '一起读这本书' : '从读本里的问题开始'}</h3>
            <p>{ready ? '可以直接问，也可以先从正文划选一段。' : '读本、概念与引文现在就能打开。使用问答或改写时，再配置你的主模型。'}</p>
            {!ready && <button className="outline" onClick={onSettings}><Settings2 size={16} />配置主模型</button>}
          </div>}>
          {turn => {
            const proposal = turn.message.role === 'assistant' ? turn.message.research : undefined
            return <article className={`turn ${turn.message.role}`} key={turn.message.id}>
            <div className="turn-label">{turn.message.role === 'user' ? '你' : '知墨 Agent'}</div>
            {turn.message.role === 'user' && turn.message.passage && <button className="message-passage" onClick={() => { if (turn.message.passage) onRead(turn.message.passage) }}><BookOpen size={14} /><span>{turn.message.passage.text}</span></button>}
            {turn.steps?.length ? <details className="agent-steps" open={turn.pending || undefined}><summary>查阅步骤 <ChevronDown size={14} /></summary><ul>{turn.steps.map((step, index) => <li key={index}>{step}</li>)}</ul></details> : null}
            {turn.message.text && (turn.message.role === 'user' ? <p>{turn.message.text}</p> : <Markdown content={turn.message.text} streaming={turn.pending} />)}
            {turn.pending && <p className="subtle waiting" role="status">{turn.message.text ? '正在回复…' : '正在查阅读本…'}</p>}
            {turn.stopped && <p className="subtle" role="status">已停止回复</p>}
            {Boolean(turn.message.citations?.length) && <div className="answer-refs"><CitationLinks ids={turn.message.citations || []} group={group} onSource={onSource} /></div>}
            {onCommission && proposal?.question.trim() && (proposal.mode === 'deep' || proposal.mode === 'light') &&
              <div className="agent-proposal">
                <p>{proposal.question}</p>
                <button className="outline" disabled={locked} onClick={() => proposeResearch(proposal)}>
                  <BookOpen size={15} />用这组原著拟定{proposal.mode === 'deep' ? '重度' : '轻量'}研究计划
                </button>
              </div>}
            {!workspace && renderCompare(turn)}
            {workspace && Boolean(turn.message.replacement || turn.message.citations?.length) && <button className="quiet" onClick={() => { pick(turn.message.id); document.getElementById('agent-material')?.focus({ preventScroll: false }) }}>查看此回复的读本材料</button>}
            {turn.message.usage !== undefined && <small className="usage">{turn.message.usage.toLocaleString('zh-CN')} tokens</small>}
          </article>}}
          </Transcript>
        </Suspense>
        <form className="composer" onSubmit={submit} onDragOver={onCommission ? allowBookDrop : undefined} onDrop={onCommission ? event => {
          const files = filesFromDrop(event)
          if (!locked && files.length) setAttachments(current => [...current, ...files])
        } : undefined}>
          {onCommission && <input hidden ref={filePicker} type="file" accept={ACCEPT_BOOKS} multiple aria-label="选择原著附件" onChange={event => {
            const files = Array.from(event.currentTarget.files ?? [])
            setAttachments(current => [...current, ...files])
            event.currentTarget.value = ''
          }} />}
          {attachments.length > 0 && <div className="agent-attachments"><p className="subtle">这些原著将用于新委托。发送后可选择研究方式。</p>
            <ul>{attachments.map((file, index) => <li key={index}><span>{file.name}</span><button type="button" className="icon-btn small"
              aria-label={`移除附件 ${file.name}`} onClick={() => setAttachments(current => current.filter((_, at) => at !== index))}><X size={14} /></button></li>)}</ul>
          </div>}
          {researchRequest && !attachments.length && <p className="subtle agent-attachments" role="status">发送后将打开新委托，沿用当前书组的原著。</p>}
          {state.passage && <div className="draft-passage"><BookOpen size={15} /><button type="button" className="quiet" onClick={() => { if (state.passage) onRead(state.passage) }} title={state.passage.text}>{state.passage.text}</button>
            <button type="button" className="icon-btn small" aria-label="移除选区" onClick={() => state.attach()}><X size={16} /></button></div>}
          {state.passage && <div className="segmented intent" aria-label="选段操作"><button type="button" aria-pressed={state.intent === 'ask'} onClick={() => state.setIntent('ask')}>问这段</button><button type="button" aria-pressed={state.intent === 'rewrite'} onClick={() => state.setIntent('rewrite')}>改写选段</button></div>}
          <textarea ref={inputRef} aria-label="给 Agent 的消息" value={state.draft} onChange={event => state.setDraft(event.target.value)} rows={2}
            placeholder={state.intent === 'rewrite' ? '想怎样改写这段？' : '关于这本读本，你想问什么？'}
            onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }} />
          <div className="composer-foot">
            {onCommission && <button type="button" className="icon-btn small" aria-label="添加原著附件" title="添加原著附件" disabled={locked}
              onClick={() => filePicker.current?.click()}><Paperclip size={16} /></button>}
            {state.catalog?.profiles.length ? <button type="button" className="quiet model-link select-session-model" aria-label="切换模型与思考等级"
              aria-haspopup="dialog" disabled={state.sending || state.compacting} onClick={() => setPickerOpen(true)}>
              <Cpu size={15} aria-hidden="true" /><span>{state.profile?.name ?? selected?.model ?? '选择模型'}</span>
              <span className="current-effort">{state.selection?.thinking === 'off' && !state.profile?.levels.off
                ? '默认' : state.selection?.thinking ? thinkingLabels[state.selection.thinking] : ''}</span><ChevronDown size={13} /></button>
              : modelError ? <button type="button" className="quiet model-link" onClick={onSettings}>检查设置</button>
              : <button type="button" className="quiet model-link" onClick={onSettings}><Settings2 size={14} />配置主模型</button>}
            {state.prefs && <button type="button" className={`quiet model-link context-link${state.contextWindow ? ' context-meter-button' : ''}`}
              aria-haspopup="dialog" aria-label="本次上下文" title={state.compacting ? '正在压缩' : reduced ? '本次上下文已精简'
                : pct === undefined ? '本次上下文' : `上下文占用 ${pct}% · ${state.contextTokens?.toLocaleString('zh-CN')} / ${state.contextWindow?.toLocaleString('zh-CN')} tokens`}
              disabled={state.sending} onClick={() => setContextOpen(true)}>
              {state.contextWindow ? <span className={`context-ring${pct !== undefined && pct >= 80 ? ' near-limit' : ''}${reduced ? ' reduced' : ''}`}
                style={{ '--context-percent': `${fraction}%` } as React.CSSProperties} aria-hidden="true" /> : '本次上下文'}
            </button>}
            {state.sending ? <button className="send-btn stop-btn" type="button" aria-label="停止回复" onClick={state.cancel}><CircleStop size={19} /></button>
              : <button className="send-btn" type="submit" aria-label={opensCommission ? '另开委托' : '发送消息'}
                disabled={locked || (!opensCommission && (!ready || !state.prefs || (!state.draft.trim() && state.intent !== 'rewrite')))}><ArrowUp size={20} /></button>}
          </div>
          {onCommission && !attachments.length && <button type="button" className="quiet agent-research" disabled={locked}
            onClick={() => openCommission(true)}><BookOpen size={15} />研究本书组</button>}
        </form>
        {pickerOpen && <ModelPicker catalog={state.catalog} selection={state.selection} title="会话模型" applyLabel="应用到当前会话"
          note="继续发送消息时，默认会把此会话的上下文交给所选服务。"
          onApply={state.chooseModel} onSettings={onSettings} onClose={() => setPickerOpen(false)} />}
        {contextOpen && <ContextDialog state={state} group={group} ready={ready} onClose={() => {
          if (!state.compacting) setContextOpen(false)
        }} />}
      </div>
      {workspace && <aside className="work-canvas" aria-label="读本材料" id="agent-material" tabIndex={-1}><h3>读本材料</h3>
        {view ? <>{renderCompare(view)}{Boolean(view.message.citations?.length) && <div className="canvas-citations"><h4>引用原文</h4>{view.message.citations?.map(id => {
          const ref = group.citations[id]
          return ref && <section key={id}><CitationLinks ids={[id]} group={group} onSource={onSource} /><blockquote>{ref.quote}</blockquote></section>
        })}</div>}</> : <><p className="subtle">查看回复中的原文引用和改写对比。</p><div className="material-books">{group.books.map(book => <div key={book.id}><BookOpen size={15} /><span>{book.title}</span></div>)}</div></>}
      </aside>}
    </div>
  </section>
}
