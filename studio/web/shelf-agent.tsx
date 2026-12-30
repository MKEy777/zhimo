import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { ArrowUp, Paperclip, Sparkles, X } from 'lucide-react'
import type { AgentSelection } from '../shared/agent-provider'
import { serviceOrigin } from '../shared/commission'
import type { ResearchMode } from '../shared/research'
import { parseShelfIntent } from '../shared/shelf-intent'
import { api, change, configured, messageOf } from './api'
import { CommissionDialog } from './commission'
import type { Commissions } from './commission-api'
import { CommissionCodex } from './commission-codex'
import { ACCEPT_BOOKS, allowBookDrop, filesFromDrop, type CommissionSeed } from './commission-files'
import { researchModes } from './commission-plan'
import { libraryId } from './library'
import { QuickModelDialog } from './quick-model'
import type { SettingsProps } from './settings'
import { useShelfChat } from './shelf-chat'
import { Trouble } from './ui'
import './shelf-agent.css'

export type ShelfInput = { acceptDrop(files: File[]): boolean }
type Props = {
  ref: Ref<ShelfInput>
  shelfCodex: boolean
  settings: SettingsProps
  library: Commissions
  tasks(): void
  onAdvanced(): void
  onAgent?: () => void
}

function ShelfConnection({ apply, close, settings, onAdvanced, initialApi }: Pick<Props, 'settings' | 'onAdvanced'> & {
  initialApi: boolean
  apply(selection?: AgentSelection): void; close(): void
}) {
  const [choice, setChoice] = useState<AgentSelection>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [api, setApi] = useState(initialApi)
  async function save() {
    if (!choice || saving) return
    setSaving(true)
    setError('')
    try { apply(await change<AgentSelection>('/api/agent/codex', 'PUT', choice)) }
    catch (failure) { setError(messageOf(failure)) }
    finally { setSaving(false) }
  }
  return <section className="shelf-connect commission-fields" aria-label="连接研究助手">
    <div className="commission-section-head"><strong>{api ? '使用 API 编书' : '连接本机 Codex'}</strong>
      <button className="quiet" disabled={saving} onClick={close}>稍后配置</button>
    </div>
    {api ? <QuickModelDialog {...settings} inline onClose={() => apply()} onAdvanced={() => { close(); onAdvanced() }} /> : <>
      <p className="subtle">沿用本机登录，书架对话和编书委托都在知墨项目中进行。</p>
      <CommissionCodex connect disabled={saving} value={choice} choose={setChoice} />
      {error && <Trouble>{error}</Trouble>}
      <div className="commission-actions">
        {choice && <button className="solid" disabled={saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存并使用'}</button>}
        {configured(settings.main.value)
          ? <button className="quiet" disabled={saving} onClick={() => apply()}>用已配置的 API 编书</button>
          : <button className="quiet" disabled={saving} onClick={() => setApi(true)}>配置 API</button>}
      </div>
    </>}
  </section>
}

export function ShelfAgent({ ref, settings, library, tasks, onAgent, onAdvanced, shelfCodex }: Props) {
  const identity = libraryId()
  const modelKey = identity && 'zhimo:shelf:codex:' + identity
  const draftKey = identity && 'zhimo:shelf:draft:' + identity
  const [codex, setCodex] = useState<AgentSelection>()
  const [loading, setLoading] = useState(shelfCodex)
  const [text, setText] = useState(() => {
    try { return (draftKey && sessionStorage.getItem(draftKey)) || '' } catch { return '' }
  })
  const [files, setFiles] = useState<File[]>([])
  const [manual, setManual] = useState<ResearchMode>()
  const [connect, setConnect] = useState<'codex' | 'api'>()
  const [hint, setHint] = useState('')
  const [seed, setSeed] = useState<CommissionSeed>()
  const [history, setHistory] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const log = useRef<HTMLDivElement>(null)
  const chat = useShelfChat()
  const intent = parseShelfIntent(text)
  const command = intent.kind === 'tasks' || intent.kind === 'settings'
  const research = !command && (files.length > 0 || intent.kind === 'commission' || !!manual)
  const question = intent.kind === 'chat' ? text.trim() : intent.question
  const mode = manual ?? (intent.ambiguous ? undefined : intent.mode)
  const main = settings.main.value
  const ready = codex || configured(main)
  const disclose = research && files.length > 0 && mode && ready
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    function saved(event: Event) {
      controller.abort()
      setLoading(false)
      configure((event as CustomEvent<AgentSelection>).detail)
    }
    window.addEventListener('zhimo:codex-saved', saved)
    if (shelfCodex) {
      void api<{ saved?: AgentSelection }>('/api/agent/codex/selection', { signal }).then(result => {
        if (signal.aborted) return
        try { if (modelKey && localStorage.getItem(modelKey) === 'api') return } catch { /* Use the library default. */ }
        setCodex(result.saved)
      }).catch(() => {
        if (!signal.aborted) setHint('无法读取已保存的 Codex 选择，请重新连接。')
      }).finally(() => { if (!signal.aborted) setLoading(false) })
    }
    return () => {
      controller.abort()
      window.removeEventListener('zhimo:codex-saved', saved)
    }
  }, [modelKey, shelfCodex])
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [history, chat.session, chat.reply])
  function edit(value: string) {
    setHint('')
    setText(value)
    if (!draftKey) return
    try {
      if (value) sessionStorage.setItem(draftKey, value)
      else sessionStorage.removeItem(draftKey)
    } catch { /* Keep the in-memory draft. */ }
  }
  function stage(incoming: File[]) {
    if (!incoming.length) return
    setFiles(previous => [...previous, ...incoming])
    setHint('')
    setHistory(false)
    editor.current?.focus()
  }
  useImperativeHandle(ref, () => ({
    acceptDrop(incoming) {
      // A drop on the empty shelf still opens the original import flow.
      if (!codex && !text.trim() && !files.length && !manual && !connect) return false
      stage(incoming)
      return true
    },
  }))
  function configure(selection?: AgentSelection) {
    if (modelKey) {
      try {
        if (selection) localStorage.removeItem(modelKey)
        else localStorage.setItem(modelKey, 'api')
      } catch { /* The selected model is usable in this tab. */ }
    }
    setCodex(selection)
    setConnect(undefined)
    editor.current?.focus()
  }
  async function send() {
    if (loading || chat.busy || connect || composing.current || (!text.trim() && !files.length)) return
    setHint('')
    if (intent.ambiguous && command) return setHint('请一次只发送一个操作，例如「查看委托」或「打开设置」。')
    if (command) {
      edit('')
      if (intent.kind === 'tasks') tasks()
      else setConnect(/API|接口|密钥/iu.test(text) ? 'api' : 'codex')
      return
    }
    if (research) {
      if (seed) return setHint('请先收起上方委托，再发送下一份。')
      if (!files.length) return setHint('请把原著拖到输入框，或点击「添加原著」。')
      if (!mode) return setHint(intent.ambiguous ? '发现多项要求，请选择本次委托的研究模式。' : '请选择轻量研究或深度精读。')
      if (!ready) return setConnect('codex')
      setHistory(false)
      if (question.length > 3000) return setHint('请将主题和补充要求缩短至 3000 字以内。')
      setSeed({ files, question, mode, codex })
      setFiles([])
      setManual(undefined)
      edit('')
      return
    }
    if (!codex) return setConnect('codex')
    setHistory(true)
    if (await chat.sync({ text: text.trim(), selection: codex })) edit('')
  }

  return <div className="shelf-agent-wrap shelf-dock"><div className="shelf-wrap">
    <aside className="shelf-composer" aria-label="书架助手" onDragOver={allowBookDrop}
      onDrop={event => stage(filesFromDrop(event))}>
      {seed && <CommissionDialog inline library={library} settings={settings} initial={{ kind: 'new', seed }}
        onClose={() => setSeed(undefined)} />}
      {connect && <ShelfConnection settings={settings} initialApi={connect === 'api'} apply={configure}
        close={() => setConnect(undefined)} onAdvanced={onAdvanced} />}
      {!connect && history && <div ref={log} className="shelf-history" role="log" aria-label="书架主对话">
        {chat.session?.messages.map(({ role, text }, index) => <p key={index} className={role}>{text}</p>)}
        {chat.busy && <p role="status">{chat.reply || '正在同步书架对话…'}</p>}
        {chat.error && <Trouble retry={() => void chat.sync()}>{chat.error}</Trouble>}
        {!chat.busy && !chat.error && !chat.session?.messages.length && <p>可以问我书架上有哪些读本。</p>}
      </div>}
      <div className="shelf-input">
        <div className="shelf-tools">
          <span className="shelf-sign"><Sparkles size={15} />知墨</span>
          <button className="quiet" disabled={loading || chat.busy} aria-expanded={!!connect}
            onClick={() => setConnect(connect ? undefined : 'codex')}>
            {codex ? 'Codex · ' + codex.model : configured(main) ? 'API · ' + main?.model : '连接 Codex'}
          </button>
          {codex && <button className="quiet" disabled={chat.busy} aria-expanded={history} onClick={() => {
            setConnect(undefined)
            setHistory(!history)
            if (!history) void chat.sync()
          }}>{history ? '收起对话' : '书架对话'}</button>}
          {onAgent && <button className="quiet shelf-reading" onClick={onAgent}>精读对话</button>}
        </div>
        {!ready && !connect && <p className="subtle">连接本机 Codex 即可提问或编书。公版读本可离线试读。</p>}
        {!!files.length && <div className="shelf-files">
          {files.map((file, index) => <button className="quiet" key={index} aria-label={'移除 ' + file.name}
            onClick={() => setFiles(items => items.filter((_, i) => i !== index))}>
            <span>{file.name}</span><X size={13} /></button>)}
        </div>}
        <textarea aria-label="书架对话与委托" maxLength={3000} rows={2} ref={editor}
          placeholder="拖入原著，告诉我想读懂什么。比如「用重度模式围绕价值理论编一本读本」"
          readOnly={chat.busy} value={text} onChange={event => edit(event.target.value)}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return
            event.preventDefault()
            if (!event.repeat) void send()
          }} />
        {hint && <p className="subtle" role="status">{hint}</p>}
        {disclose && <div className="shelf-preview subtle">
          <p>{researchModes[mode].name} · {question || '由模型根据原著提炼主题'}</p>
          <p>将问题、书目和抽样原文交给 {codex ? '本机 Codex' : serviceOrigin(main?.baseUrl)} 拟纲，短篇可能整篇发送并消耗额度。确认计划后开始研究。</p>
        </div>}
        <div className="shelf-tools">
          <input ref={picker} hidden type="file" accept={ACCEPT_BOOKS} multiple aria-label="书架添加原著" onChange={event => {
            stage(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }} />
          <button className="quiet" disabled={chat.busy} onClick={() => picker.current?.click()}><Paperclip size={15} />添加原著</button>
          <select aria-label="委托模式" disabled={chat.busy} value={manual ?? ''} onChange={event => {
            setManual(event.target.value as ResearchMode || undefined)
            setHint('')
          }}>
            <option value="">{intent.ambiguous ? '请明确模式' : intent.mode ? '自动 · ' + researchModes[intent.mode].name : '自动识别'}</option>
            <option value="light">轻量研究</option><option value="deep">深度精读</option>
          </select>
          <button className="solid" disabled={loading || !!connect || chat.busy || (!text.trim() && !files.length)}
            onClick={() => void send()}>{disclose ? '发送并拟纲' : '发送'}<ArrowUp size={15} /></button>
        </div>
      </div>
    </aside>
  </div></div>
}
