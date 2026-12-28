import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowLeft, ArrowUp, BookOpen, ChevronRight, History, Plus, RotateCcw, Settings2, Square, Trash2, X } from 'lucide-react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { api } from './api'
import { saveAll, writeRecord } from './writes'
import './tutor.css'

type TutorProps = {
  doc: string
  title: string
  selection: string
  passage?: string
  seed: string
  onOpen: (doc: string, i: number, quote?: string) => void
  onSettings: () => void
}

type Citation = {
  ref: number
  doc: string
  i: number
  title: string
  source_kind: string
  unit?: string
  line?: number | null
  quote?: string
}

type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
  status?: 'streaming' | 'done' | 'stopped' | 'error'
  error?: string
  truncated?: boolean
  usage?: Usage
  citations?: Citation[]
}
type Conversation = { id: string; title: string; doc: string; book_title?: string; messages: Message[]; updated?: number }
type MaterialKind = 'selection' | 'evidence' | 'note' | 'progress' | 'history' | 'preference'
type Material = { id: string; kind: MaterialKind; title: string; text: string } & Partial<Citation>
type Preview = { preview_id: string; items: Material[]; target: { base_url: string; model: string } }
type Plan = Preview & { include: string[]; question: string; reuse?: string }
type StreamEvent = { type: 'delta'; text: string } | { type: 'citation'; citation: Citation } | { type: 'usage'; usage: Usage }

const MAX_QUESTION = 4000
const prompts = [
  ['通俗解释','请用一个日常例子解释这段话，并指出例子在哪些情况下不适用。'],
  ['深入讲解','请从定义出发，逐步推导这段论证，写清每一步的理论前提。'],
  ['上下文','请结合前后文，说明这一段在整章论证中的作用。'],
  ['跨书比较','请对照其他作者对这个问题的解释，区分对象、前提和判断范围。'],
  ['反方观点','哪条原文最能质疑这个判断？还需要哪些证据？'],
  ['启发式提问','请先问我一个能检验理解的问题，等我作答后再追问。'],
  ['复习建议','结合我勾选的学习记录，给出至多三条可选的复习建议。'],
  ['学习诊断','只根据本次勾选的学习记录和自测，指出一处可以改进的理解，解释依据，再给一道检验题。资料不足时请先提问。'],
]
const materialNames: Record<MaterialKind, string> = {
  selection: '选中文字', evidence: '出处', note: '学习记录', progress: '阅读记录', history: '对话', preference: '偏好',
}

function messageFrom(error: unknown, fallback: string) {
  if (error instanceof TypeError) return fallback
  return error instanceof Error ? error.message : fallback
}

function relatedHistory(messages: Message[], reuse?: string) {
  const cutoff = reuse ? messages.findIndex(message => message.id === reuse) : messages.length
  const result: { role: Message['role']; content: string }[] = []
  for (let index = 1; index < cutoff; index += 1) {
    const question = messages[index - 1]
    const answer = messages[index]
    if (question.role === 'user' && typeof question.content === 'string' && answer.role === 'assistant' &&
        typeof answer.content === 'string' &&
        (!answer.status || answer.status === 'done') && answer.content.trim()) {
      result.push({ role: 'user', content: question.content.slice(0, 1600) },
        { role: 'assistant', content: answer.content.slice(0, 1600) })
    }
  }
  return result.slice(-8)
}

class ReplyError extends Error {
  constructor(message: string, public refreshPreview = false) {
    super(message)
  }
}

async function receiveReply(plan: Plan, signal: AbortSignal, onEvent: (event: StreamEvent) => void) {
  const token = document.querySelector('meta[name="zhimo-token"]')!.getAttribute('content')!
  const response = await fetch('/api/tutor/chat', {
    method: 'POST', signal, cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Zhimo': token },
    body: JSON.stringify({ preview_id: plan.preview_id, include: plan.include }),
  })
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({}))
    throw new ReplyError(typeof error.detail === 'string' ? error.detail : '发送失败，请重试。', response.status === 409)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  let truncated = false

  function consume(frame: string) {
    const lines = frame.split(/\r?\n/)
    const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
    const raw = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!raw) return
    const data = JSON.parse(raw)
    switch (type) {
      case 'delta': onEvent({ type, text: data.text }); break
      case 'citation': onEvent({ type, citation: data }); break
      case 'usage': onEvent({ type, usage: data }); break
      case 'done':
        finished = true
        truncated = data.truncated === true
        break
      case 'error': throw new ReplyError(data.message || '生成答复时出错，可以重试。')
    }
  }

  try {
    while (!finished) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() || ''
      for (const event of events) consume(event)
      if (done) break
    }
    if (!finished && buffer.trim()) consume(buffer)
    if (!finished) throw new ReplyError('答复连接提前结束，可以重试。')
    return truncated
  } catch (error) {
    if (error instanceof SyntaxError) throw new ReplyError('收到无法识别的答复，可以重试。')
    throw error
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function AnswerText({ content }: { content: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(content, { async: false }), {
    ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr'],
    ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  }), [content])
  return <div className="tutor-answer-text" dangerouslySetInnerHTML={{ __html: html }} />
}

function Sources({ citations, onOpen }: { citations: Citation[]; onOpen: TutorProps['onOpen'] }) {
  if (!citations.length) return null
  return <div className="tutor-sources" aria-label="本次答复的出处">
    <h4 className="tutor-sources-title">出处</h4>
    {citations.map(source => <div className="tutor-source" key={source.ref}>
      <button type="button" className="tutor-source-link" onClick={() => onOpen(source.doc, source.i, source.quote)}>
        <span className="tutor-ref">{source.ref}</span>
        <span className="tutor-source-name">{source.title}{source.unit ? ` · ${source.unit}` : ''}</span>
        <span className="tutor-source-kind">{source.quote ? '已核对原文' : source.source_kind === 'book' ? '原著' : '参考资料'}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      {source.quote && <blockquote className="tutor-source-quote">{source.quote}</blockquote>}
    </div>)}
  </div>
}

function MessageView({ message, onOpen }: { message: Message; onOpen: TutorProps['onOpen'] }) {
  if (message.role === 'user') return <p className="tutor-question">{message.content}</p>
  const { usage } = message
  const counts = [usage?.prompt_tokens !== undefined ? `输入 ${usage.prompt_tokens}` : '',
    usage?.completion_tokens !== undefined ? `输出 ${usage.completion_tokens}` : '',
    usage?.total_tokens !== undefined ? `合计 ${usage.total_tokens}` : ''].filter(Boolean)
  return <article className="tutor-answer">
    <h3 className="tutor-answer-title"><BookOpen size={15} aria-hidden="true" />AI 导师答复</h3>
    {message.content && <AnswerText content={message.content} />}
    {!message.content && message.status === 'streaming' && <p className="tutor-status" role="status">正在等待模型答复…</p>}
    <Sources citations={message.citations || []} onOpen={onOpen} />
    {message.status === 'stopped' && <p className="tutor-status">已停止生成。</p>}
    {message.truncated && <p className="tutor-status">已达到模型的输出上限。</p>}
    {message.error && <p className="tutor-error" role="alert">{message.error}</p>}
    {counts.length > 0 && <p className="tutor-usage">词元 · {counts.join(' · ')}</p>}
  </article>
}

function PreviewView({ plan, setPlan }: { plan: Plan; setPlan: (plan: Plan) => void }) {
  return <section className="tutor-review" aria-label="发送资料预览">
    <div className="tutor-review-head">
      <h3 className="tutor-review-title">发送资料</h3>
      <span className="tutor-review-count">已选 {plan.include.length} 项</span>
    </div>
    {plan.target.base_url && plan.target.model && <p className="tutor-destination" title={plan.target.base_url}>
      {plan.target.model} · {plan.target.base_url}
    </p>}
    {plan.items.length === 0 ? <p className="tutor-status">本次只发送你的问题。</p> : <ul className="tutor-materials">
      {plan.items.map(item => <li key={item.id} className="tutor-material">
        <label className="tutor-material-label">
          <input type="checkbox" checked={plan.include.includes(item.id)} onChange={event => setPlan({
            ...plan, include: event.target.checked ? [...plan.include, item.id] : plan.include.filter(id => id !== item.id),
          })} />
          <span className="tutor-material-title">{item.ref ? `〔${item.ref}〕` : ''}{item.title}</span>
          <span className="tutor-material-kind">{item.kind === 'evidence' && item.source_kind === 'book'
            ? '原著' : item.source_kind==='term'?'独立概念':item.source_kind==='claim'?'理论命题':materialNames[item.kind]}</span>
        </label>
        {item.text && <details className="tutor-material-content">
          <summary className="tutor-material-teaser">{item.text.replace(/\s+/g, ' ')}</summary>
          <p className="tutor-material-text">{item.text}</p>
        </details>}
        {item.unit && <div className="tutor-material-unit">{item.unit}</div>}
      </li>)}
    </ul>}
  </section>
}

const newestFirst = (a: Conversation, b: Conversation) => (b.updated || 0) - (a.updated || 0)

export function Tutor({ doc, title, selection, passage, seed, onOpen, onSettings }: TutorProps) {
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [choices, setChoices] = useState<Record<string, string | null>>({})
  const [history, setHistory] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [removeId, setRemoveId] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const [draft, setDraft] = useState('')
  const [preparing, setPreparing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [plan, setPlan] = useState<Plan>()
  const [error, setError] = useState('')
  const [unsaved, setUnsaved] = useState<Record<string, Conversation>>({})
  const textarea = useRef<HTMLTextAreaElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const reviewStart = useRef<HTMLDivElement>(null)
  const shouldFollow = useRef(true)
  const previewRequest = useRef<AbortController>(null)
  const replyRequest = useRef<AbortController>(null)
  const saveQueue = useRef<Promise<void>>(Promise.resolve())
  const retryPlans = useRef(new Map<string, Plan>())

  const chosen = choices[doc]
  const conversation = chosen === undefined ? conversations.find(thread => thread.doc === doc)
    : conversations.find(thread => thread.id === chosen)
  const messages = conversation?.messages || []
  const last = messages.at(-1)
  const unsavedThread = (conversation && unsaved[conversation.id]) || Object.values(unsaved)[0]
  const readyToSend = !!(plan?.target.model && plan.target.base_url)

  async function loadHistory(signal?: AbortSignal) {
    setHistoryLoading(true)
    setHistoryError('')
    try {
      const loaded = await api<Conversation[]>('/api/conversations', { signal })
      setConversations(current => {
        const known = new Set(current.map(thread => thread.id))
        return [...current, ...loaded.filter(thread => !known.has(thread.id))].sort(newestFirst)
      })
    } catch (failure) {
      if (!signal?.aborted) setHistoryError(messageFrom(failure, '未能读取对话历史。'))
    } finally {
      if (!signal?.aborted) setHistoryLoading(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    void loadHistory(controller.signal)
    return () => {
      controller.abort()
      previewRequest.current?.abort()
      replyRequest.current?.abort()
    }
  }, [])

  useEffect(() => {
    previewRequest.current?.abort()
    setPlan(undefined)
    setError('')
    setHistory(false)
  }, [doc])

  useEffect(() => {
    if (!seed.trim()) return
    previewRequest.current?.abort()
    setDraft(seed.slice(0, MAX_QUESTION))
    setPlan(undefined)
    setError('')
    setHistory(false)
    if (!replyRequest.current) requestAnimationFrame(() => textarea.current?.focus())
  }, [seed,selection])

  useEffect(() => {
    if (shouldFollow.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight
  }, [last, history, conversation?.id])

  useEffect(() => {
    if (plan?.preview_id && transcript.current && reviewStart.current) transcript.current.scrollTop = reviewStart.current.offsetTop
  }, [plan?.preview_id])

  function putLocal(thread: Conversation) {
    setConversations(current => [thread, ...current.filter(item => item.id !== thread.id)].sort(newestFirst))
  }

  function persist(thread: Conversation) {
    saveQueue.current = writeRecord(`/api/conversations/${encodeURIComponent(thread.id)}`,thread)
      .then(() => {
        setUnsaved(current => {
          const next = { ...current }
          delete next[thread.id]
          return next
        })
      }).catch(() => {
        setUnsaved(current => ({ ...current, [thread.id]: thread }))
      })
  }

  function selectConversation(id: string | null) {
    previewRequest.current?.abort()
    shouldFollow.current = true
    setChoices(current => ({ ...current, [doc]: id }))
    setDraft('')
    setPlan(undefined)
    setError('')
    setRemoveId(undefined)
    setHistory(false)
    requestAnimationFrame(() => textarea.current?.focus())
  }

  async function removeConversation(id: string) {
    setDeleting(true)
    setHistoryError('')
    try {
      await saveQueue.current
      await api(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
      retryPlans.current.delete(id)
      setConversations(current => current.filter(thread => thread.id !== id))
      setChoices(current => Object.fromEntries(Object.entries(current).filter(([, choice]) => choice !== id)))
      setUnsaved(current => {
        const next = { ...current }
        delete next[id]
        return next
      })
      setRemoveId(undefined)
    } catch (failure) {
      setHistoryError(messageFrom(failure, '未能删除对话，请重试。'))
    } finally {
      setDeleting(false)
    }
  }

  async function prepare(question: string, reuse?: string) {
    question = question.trim()
    if (!question || previewRequest.current || replyRequest.current) return
    const controller = new AbortController()
    previewRequest.current = controller
    setPreparing(true)
    setError('')
    shouldFollow.current = true
    try {
      await saveAll()
      const preview = await api<Preview>('/api/tutor/context', { method: 'POST', signal: controller.signal,
        body: JSON.stringify({ doc, question, selection: selection.slice(0, 2400), passage:passage?.slice(0,1200), history: relatedHistory(messages, reuse) }) })
      if (!controller.signal.aborted) setPlan({ ...preview, include: preview.items.map(item => item.id), question, reuse })
    } catch (failure) {
      if (!controller.signal.aborted) setError(messageFrom(failure, '未能预览资料，请重试。'))
    } finally {
      if (previewRequest.current === controller) {
        previewRequest.current = null
        setPreparing(false)
      }
    }
  }

  async function ask(approved: Plan) {
    if (replyRequest.current) return
    const controller = new AbortController()
    replyRequest.current = controller
    setBusy(true)
    // A note can be made private in the editor while the preview stays open.
    // A failed save must block the original submission as well as every retry.
    try {
      await saveAll()
      if (controller.signal.aborted) {
        replyRequest.current = null
        setBusy(false)
        return
      }
    } catch (failure) {
      replyRequest.current = null
      setBusy(false)
      setError(messageFrom(failure, '有学习记录尚未保存，请先重试保存。'))
      return
    }
    const thread = conversation || { id: crypto.randomUUID(), title: approved.question.slice(0, 56), doc, book_title: title, messages: [] }
    const reuseIndex = approved.reuse ? thread.messages.findIndex(message => message.id === approved.reuse) : -1
    const question: Message = reuseIndex >= 0 ? thread.messages[reuseIndex]
      : { id: crypto.randomUUID(), role: 'user', content: approved.question }
    const withQuestion: Conversation = { ...thread, updated: Date.now(), messages: reuseIndex >= 0
      ? thread.messages.slice(0, reuseIndex + 1) : [...thread.messages, question] }
    const answer: Message = { id: crypto.randomUUID(), role: 'assistant', content: '', status: 'streaming', citations: [] }
    const citations = new Map<number, Citation>()
    const publish = () => putLocal({ ...withQuestion, messages: [...withQuestion.messages, { ...answer, citations: [...citations.values()] }] })
    let animation: number | undefined

    setChoices(current => ({ ...current, [doc]: thread.id }))
    setDraft(current => current.trim() === approved.question ? '' : current)
    setPlan(undefined)
    setError('')
    shouldFollow.current = true
    publish()
    retryPlans.current.set(thread.id, { ...approved, reuse: question.id })
    persist(withQuestion)

    try {
      answer.truncated = await receiveReply(approved, controller.signal, event => {
        if (event.type === 'delta') answer.content += event.text
        if (event.type === 'citation') citations.set(event.citation.ref, event.citation)
        if (event.type === 'usage') answer.usage = event.usage
        if (animation === undefined) animation = requestAnimationFrame(() => {
          animation = undefined
          publish()
        })
      })
      answer.status = 'done'
      retryPlans.current.delete(thread.id)
    } catch (failure) {
      if (controller.signal.aborted) {
        answer.status = 'stopped'
      } else {
        answer.status = 'error'
        answer.error = messageFrom(failure, '未能收到答复，请检查模型服务后重试。')
        if (failure instanceof ReplyError && failure.refreshPreview) retryPlans.current.delete(thread.id)
      }
    } finally {
      if (animation !== undefined) cancelAnimationFrame(animation)
      const completed = { ...withQuestion, messages: [...withQuestion.messages, { ...answer, citations: [...citations.values()] }] }
      putLocal(completed)
      persist(completed)
      replyRequest.current = null
      setBusy(false)
    }
  }

  function retry() {
    if (!conversation) return
    const previous = retryPlans.current.get(conversation.id)
    if (previous) {
      void ask(previous)
      return
    }
    const question = messages.findLast(message => message.role === 'user')
    if (question) {
      setDraft(question.content)
      void prepare(question.content, question.id)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || preparing || history) return
    if (plan) {
      if (readyToSend) void ask(plan)
    } else {
      void prepare(draft)
    }
  }

  return <section className="tutor-panel" aria-label="私人导师">
    <header className="tutor-header">
      <div className="tutor-heading">
        <h2 className="tutor-heading-title" title={title || undefined}>{title || '私人导师'}</h2>
      </div>
      <div className="tutor-actions">
        <button className="tutor-icon" type="button" title={history ? '返回对话' : '对话历史'}
          aria-label={history ? '返回对话' : '对话历史'} aria-expanded={history} disabled={busy} onClick={() => {
            setRemoveId(undefined)
            setHistory(!history)
          }}>{history ? <ArrowLeft size={17} /> : <History size={17} />}</button>
        <button className="tutor-icon" type="button" title="新对话" aria-label="新对话"
          disabled={busy || deleting} onClick={() => selectConversation(null)}><Plus size={18} /></button>
        <button className="tutor-icon" type="button" title="导师设置" aria-label="导师设置" onClick={onSettings}><Settings2 size={17} /></button>
      </div>
    </header>

    {history ? <section className="tutor-history" aria-label="对话历史">
      <h3 className="tutor-history-title">对话历史</h3>
      {historyLoading && <p className="tutor-status" role="status">正在读取历史…</p>}
      {historyError && <p className="tutor-error" role="alert">{historyError} <button type="button"
        className="tutor-link" onClick={() => void loadHistory()}>重新读取</button></p>}
      {!historyLoading && !historyError && !conversations.length && <p className="tutor-status">暂无对话。</p>}
      {conversations.map(thread => <div key={thread.id} className="tutor-history-row">
        {removeId === thread.id ? <div className="tutor-delete">
          <span>删除这段对话？</span>
          <button className="tutor-link" type="button" disabled={deleting} onClick={() => setRemoveId(undefined)}>取消</button>
          <button className="tutor-link tutor-delete-confirm" type="button" disabled={deleting}
            onClick={() => void removeConversation(thread.id)}>{deleting ? '正在删除…' : '删除'}</button>
        </div> : <>
          <button className="tutor-history-entry" type="button" aria-current={thread.id === conversation?.id ? 'true' : undefined}
            disabled={busy || deleting} onClick={() => selectConversation(thread.id)}>
            <span>{thread.title || '对话'}</span>
            {thread.book_title && <small>{thread.book_title}</small>}
          </button>
          <button className="tutor-icon" type="button" aria-label={`删除对话 ${thread.title}`} title="删除对话"
            disabled={busy || deleting} onClick={() => setRemoveId(thread.id)}><Trash2 size={15} /></button>
        </>}
      </div>)}
    </section> : <>
      <div className="tutor-transcript" ref={transcript} onScroll={event => {
        const view = event.currentTarget
        shouldFollow.current = view.scrollHeight - view.scrollTop - view.clientHeight < 72
      }}>
        {!messages.length && !plan && <div className="tutor-empty">
          <p>输入你的阅读问题，发送前可核对本次资料。</p>
          {!draft && <div className="chiplist">{prompts.map(([label,question])=>
            <button key={label} className="tutor-chip" type="button" onClick={()=>{
              setDraft(question)
              textarea.current?.focus()
            }}>{label}</button>)}</div>}
        </div>}
        {messages.map(message => <MessageView key={message.id} message={message} onOpen={onOpen} />)}
        {!busy && !preparing && !plan && last && (last.role === 'user' || last.status === 'error' ||
          last.status === 'stopped' || last.truncated) && <button type="button" className="tutor-chip tutor-retry" onClick={retry}>
          <RotateCcw size={14} aria-hidden="true" />{retryPlans.current.has(conversation?.id || '') ? '重试' : '重新预览并提问'}
        </button>}
        {plan && <div ref={reviewStart}><PreviewView plan={plan} setPlan={setPlan} /></div>}
      </div>

      <form className="tutor-composer" onSubmit={submit}>
        {error && <p className="tutor-error" role="alert">{error}</p>}
        {unsavedThread && <p className="tutor-error" role="alert">对话保存失败。 <button type="button"
          className="tutor-link" disabled={busy} onClick={() => persist(unsavedThread)}>重新保存</button></p>}
        {!plan && selection.trim() && <div className="tutor-selection" title={selection}>{doc.startsWith('t')?'词条资料':'选中文字'} · {selection}</div>}
        <div className="tutor-input-wrap">
          <textarea ref={textarea} className="tutor-input" aria-label="阅读问题" placeholder="输入阅读问题…" value={draft}
            onChange={event => setDraft(event.target.value)} maxLength={MAX_QUESTION} rows={2} readOnly={!!plan || preparing}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }
            }} />
          <div className="tutor-composer-actions">
            {plan && <button className="tutor-link" type="button" onClick={() => {
              setPlan(undefined)
              requestAnimationFrame(() => textarea.current?.focus())
            }}><X size={14} aria-hidden="true" />返回编辑</button>}
            {busy ? <button key="stop" className="tutor-primary" type="button" onClick={e=>{
              e.preventDefault()
              replyRequest.current?.abort()
            }}>
              <Square size={13} aria-hidden="true" />停止</button>
              : preparing ? <button key="cancel" className="tutor-primary" type="button" onClick={e=>{
                e.preventDefault()
                previewRequest.current?.abort()
              }}>取消检索</button>
              : plan && !readyToSend ? <button key="configuration" className="tutor-primary" type="button" onClick={() => {
                setPlan(undefined)
                onSettings()
              }}>配置导师</button>
              : <button key="submit" className="tutor-primary" type="submit" disabled={!draft.trim() || preparing}>
                {plan && <ArrowUp size={15} aria-hidden="true" />}{plan ? '发送问题' : preparing ? '正在检索…' : '预览资料'}</button>}
          </div>
        </div>
      </form>
    </>}
  </section>
}

type TutorConfig = {
  base_url: string
  model: string
  depth: 'concise' | 'standard' | 'deep'
  preferences: string
  allow_learning: boolean
  has_key: boolean
}

const blankConfig: TutorConfig = { base_url: '', model: '', depth: 'standard', preferences: '', has_key: false, allow_learning:true }

export function TutorSettings() {
  const [config, setConfig] = useState(blankConfig)
  const [key, setKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [savedUrl, setSavedUrl] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [pending, setPending] = useState<'load' | 'save' | 'test' | null>('load')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const hasSavedKey = config.has_key && config.base_url.trim() === savedUrl

  async function load(signal?: AbortSignal) {
    setPending('load')
    setError('')
    try {
      const saved = await api<TutorConfig>('/api/tutor/settings', { signal })
      setConfig(saved)
      setSavedUrl(saved.base_url)
      setLoaded(true)
    } catch (failure) {
      if (!signal?.aborted) setError(messageFrom(failure, '未能读取导师设置。'))
    } finally {
      if (!signal?.aborted) setPending(null)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [])

  function change(patch: Partial<TutorConfig>) {
    setConfig(current => ({ ...current, ...patch }))
    setStatus('')
    setError('')
    if (patch.base_url !== undefined) setRemoveKey(false)
  }

  async function submit(action: 'save' | 'test') {
    if (pending || !loaded) return
    setPending(action)
    setStatus('')
    setError('')
    const { base_url, model, depth, preferences, allow_learning } = config
    const body = JSON.stringify({ base_url, model, depth, preferences, allow_learning, api_key: key || undefined, remove_key: removeKey })
    try {
      if (action === 'test') {
        await api('/api/tutor/test', { method: 'POST', body })
        setStatus('连接成功。')
      } else {
        const saved = await api<TutorConfig>('/api/tutor/settings', { method: 'PUT', body })
        setConfig(saved)
        setSavedUrl(saved.base_url)
        setKey('')
        setRemoveKey(false)
        setStatus('导师设置已保存。')
      }
    } catch (failure) {
      setError(messageFrom(failure, action === 'test' ? '连接测试失败。' : '导师设置保存失败。'))
    } finally {
      setPending(null)
    }
  }

  return <form className="tutor-settings" aria-label="导师设置" onSubmit={event => {
    event.preventDefault()
    void submit('save')
  }}>
    {pending === 'load' && <p className="tutor-status" role="status">正在读取导师设置…</p>}
    {error && <p className="tutor-error" role="alert">{error} {!loaded && <button type="button"
      className="tutor-link" onClick={() => void load()}>重新读取</button>}</p>}
    {loaded && <fieldset className="tutor-setting-fields" disabled={!!pending}>
      <label className="tutor-field">
        <span>接口地址</span>
        <input className="tutor-control" inputMode="url" value={config.base_url} autoComplete="off" spellCheck={false}
          placeholder="http://127.0.0.1:11434/v1" maxLength={550} onChange={event => change({ base_url: event.target.value })} />
        <small className="tutor-field-help">填写本机 HTTP 或远程 HTTPS 地址，支持完整的 Chat Completions 地址。</small>
      </label>
      <label className="tutor-field">
        <span>模型名称</span>
        <input className="tutor-control" value={config.model} spellCheck={false} maxLength={200}
          autoComplete="off" onChange={event => change({ model: event.target.value })} />
      </label>
      <label className="tutor-field">
        <span>API 密钥</span>
        <input className="tutor-control" type="password" autoComplete="new-password" maxLength={1024} value={key}
          disabled={removeKey} placeholder={hasSavedKey ? '已保存 · 输入新密钥可替换' : '服务无需密钥时可留空'}
          onChange={event => { setKey(event.target.value); setStatus(''); setError('') }} />
        <small className="tutor-field-help">密钥按接口保存于 Windows 凭据管理器。</small>
      </label>
      {hasSavedKey && <label className="tutor-remove-key"><input type="checkbox" checked={removeKey}
        disabled={!!key} onChange={event => { setRemoveKey(event.target.checked); setStatus(''); setError('') }} />移除已保存的密钥</label>}
      <label className="tutor-field">
        <span>回答深度</span>
        <select className="tutor-control" value={config.depth} onChange={event => change({ depth: event.target.value as TutorConfig['depth'] })}>
          <option value="concise">简明</option><option value="standard">标准</option><option value="deep">深入</option>
        </select>
      </label>
      <label className="tutor-remove-key">
        <input type="checkbox" checked={config.allow_learning}
          onChange={event=>change({allow_learning:event.target.checked})}/>
        预览时加入相关进度、自测与非私密笔记
      </label>
      <label className="tutor-field">
        <span>导师偏好</span>
        <textarea className="tutor-control tutor-preferences" rows={3} maxLength={1200} value={config.preferences}
          placeholder="例如：先概述结论，必要时举一个例子。" onChange={event => change({ preferences: event.target.value })} />
      </label>
    </fieldset>}
    {loaded && <div className="tutor-settings-actions">
      {status && <span className="tutor-settings-status" role="status">{status}</span>}
      <button className="tutor-chip" type="button" disabled={!!pending || !config.base_url.trim() || !config.model.trim()}
        onClick={() => void submit('test')}>{pending === 'test' ? '正在测试…' : '测试连接'}</button>
      <button className="tutor-primary" type="submit" disabled={!!pending}>{pending === 'save' ? '正在保存…' : '保存设置'}</button>
    </div>}
  </form>
}
