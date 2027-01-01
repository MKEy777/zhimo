import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { ArrowUp, BookOpen, ChevronDown, CircleStop, Cpu, FoldVertical, History, Plus, X, Zap } from 'lucide-react'
import type { AgentSelection } from '../shared/agent-provider'
import { serviceOrigin } from '../shared/commission'
import type { ResearchMode } from '../shared/research'
import { parseShelfIntent } from '../shared/shelf-intent'
import { activeApiProfile, change, configured, messageOf } from './api'
import { CommissionDialog } from './commission'
import type { Commissions } from './commission-api'
import { CommissionCodex } from './commission-codex'
import { ACCEPT_BOOKS, allowBookDrop, filesFromDrop, type CommissionSeed } from './commission-files'
import { researchModes } from './commission-plan'
import { libraryId } from './library'
import type { SettingsProps } from './settings'
import type { ModelSelection } from '../shared/types'
import { ModeButton, ApprovalPrompt } from './computer-mode'
import { ModelSwitch } from './model-switch'
import { useSkills, type ComposerSkill } from './skill-menu'
import { useShelfChat } from './shelf-chat'
import { FollowUpQueue, useFollowUps } from './follow-ups'
import { refreshCodexCatalog } from './codex-catalog'
import { Trouble } from './ui'
import './shelf-agent.css'

export type ShelfInput = { acceptDrop(files: File[]): boolean }
type Props = {
  ref: Ref<ShelfInput>
  settings: SettingsProps
  library: Commissions
  tasks(): void
  onAdvanced(section?: 'model' | 'codex'): void
  onAgent?: () => void
}

function ShelfConnection({ apply, close, settings, onAdvanced, useApi }: Pick<Props, 'settings' | 'onAdvanced'> & {
  useApi: boolean
  apply(selection?: AgentSelection): void; close(): void
}) {
  const [choice, setChoice] = useState<AgentSelection>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function save() {
    if (!choice || saving) return
    setSaving(true)
    setError('')
    try { apply(await change<AgentSelection>('/api/agent/codex', 'PUT', choice)) }
    catch (failure) { setError(messageOf(failure)) }
    finally { setSaving(false) }
  }
  const saved = settings.codex?.saved
  const activeApi = activeApiProfile(settings.models.value)
  function openApiSettings() {
    close()
    onAdvanced()
  }
  if (saved) return <section className="shelf-connect commission-actions" aria-label="选择服务">
    {useApi && <button className="quiet" onClick={() => apply(saved)}>改用 Codex · {saved.model}</button>}
    {!useApi && configured(activeApi) && <button className="quiet" onClick={() => apply()}>用 API 编书 · {activeApi?.model}</button>}
    <button className="quiet" onClick={openApiSettings}>API 设置</button>
    <button className="quiet" onClick={close}>收起</button>
  </section>
  return <section className="shelf-connect commission-fields" aria-label="连接研究助手">
    <div className="commission-section-head"><strong>连接本机 Codex</strong>
      <button className="quiet" disabled={saving} onClick={close}>稍后配置</button>
    </div>
    <p className="subtle">沿用本机登录，书架对话和编书委托都在知墨项目中进行。</p>
    <CommissionCodex connect disabled={saving} value={choice} choose={setChoice} />
    {error && <Trouble>{error}</Trouble>}
    <div className="commission-actions">
      {choice && <button className="solid" disabled={saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存并使用'}</button>}
      {configured(activeApi) && <button className="quiet" disabled={saving} onClick={() => apply()}>用 API 编书 · {activeApi?.model}</button>}
      <button className="quiet" disabled={saving} onClick={openApiSettings}>API 设置</button>
    </div>
  </section>
}

export function ShelfAgent({ ref, settings, library, tasks, onAgent, onAdvanced }: Props) {
  const identity = libraryId()
  const draftKey = identity && 'zhimo:shelf:draft:' + identity
  const [useApi, setUseApi] = useState(false)
  const [pickedCodex, setPickedCodex] = useState<AgentSelection>()
  const [pickedApi, setPickedApi] = useState<ModelSelection>()
  const codex = useApi ? undefined : pickedCodex ?? settings.codex?.saved
  const [text, setText] = useState(() => {
    try { return (draftKey && sessionStorage.getItem(draftKey)) || '' } catch { return '' }
  })
  const currentText = useRef(text)
  const [files, setFiles] = useState<File[]>([])
  const [manual, setManual] = useState<ComposerSkill>()
  const [connect, setConnect] = useState(false)
  const [hint, setHint] = useState('')
  const [seed, setSeed] = useState<CommissionSeed>()
  const [history, setHistory] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const modelTrigger = useRef<HTMLButtonElement>(null)
  const composing = useRef(false)
  const log = useRef<HTMLDivElement>(null)
  const chat = useShelfChat()
  const queueBlocked = chat.busy || chat.steering || chat.switching || !codex || chat.accountChanged
  const followUps = useFollowUps<undefined>('shelf', codex ? chat.target : undefined, queueBlocked, data => data === undefined, async entry => {
    if (!codex) return false
    setHistory(true)
    return chat.sync({ text: entry.text, selection: codex, requestId: entry.id,
      onUnsettled: () => followUps.pause(entry.target) }, entry.target)
  })
  const restoreQueue = useEffectEvent(() => {
    if (!chat.target.session) void chat.sync()
  })
  const reconcileQueue = useEffectEvent(() => {
    if (!chat.session) return
    if (chat.target.workspace && followUps.restoreSession(chat.target.workspace) === chat.session.id) setHistory(true)
    followUps.reconcile(chat.target, chat.session.completedRequest)
  })
  const codexSelected = Boolean(codex)
  useEffect(() => {
    if (codexSelected && followUps.hasEntries) restoreQueue()
  }, [codexSelected, followUps.hasEntries])
  useEffect(() => {
    if (codexSelected) reconcileQueue()
  }, [codexSelected, chat.session])
  const intent = parseShelfIntent(text)
  const command = intent.kind === 'tasks' || intent.kind === 'settings'
  const selectedResearch = manual === 'chat' ? undefined : manual
  const research = !command && (files.length > 0 || !!selectedResearch || (!manual && intent.kind === 'commission'))
  const question = intent.kind === 'commission' ? intent.question : text.trim()
  const mode = selectedResearch ?? (!manual && files.length && !intent.ambiguous ? intent.mode : undefined)
  const main = pickedApi ? settings.models.value?.profiles.find(item => item.id === pickedApi.profileId)
    : activeApiProfile(settings.models.value) ?? settings.main.value
  const replying = Boolean(chat.pendingText && codex)
  const modelDisabled = chat.busy && !replying
  const skills = useSkills(editor, text, edit, manual, setManual, !chat.busy && !connect, [
    { command: 'compact', label: '压缩上下文', hint: '压缩书架主对话的历史', icon: FoldVertical,
      unavailable: chat.busy ? '等当前操作完成' : !codex ? '请先连接本机 Codex' : undefined,
      run: () => { if (codex) { setHistory(true); void chat.compact(codex) } } },
    { command: 'model', label: '选择模型', hint: '切换模型和思考等级', icon: Cpu,
      unavailable: modelDisabled ? '等当前操作完成' : undefined,
      run: () => { modelTrigger.current?.focus(); modelTrigger.current?.click() } },
  ])
  const canQueue = replying && !!chat.target.session && !research && !command && !chat.steering && !!text.trim()
  const canSteer = canQueue && Boolean(chat.turn)
  const ready = codex || ((useApi || !settings.codex) && configured(main))
  const modelLabel = codex ? 'Codex · ' + codex.model : ready ? 'API · ' + main?.model : '连接 Codex'
  const disclose = research && files.length > 0 && mode && ready
  useEffect(() => {
    setPickedCodex(undefined)
    setPickedApi(undefined)
    chat.computer.reset()
    if (settings.codex?.saved) setUseApi(false)
  }, [settings.codex?.saved])
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [history, chat.session, chat.reply])
  function edit(value: string) {
    setHint('')
    currentText.current = value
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
    setUseApi(!selection)
    if (!selection) setHistory(false)
    if (selection && selection !== settings.codex?.saved) window.dispatchEvent(new CustomEvent('zhimo:codex-saved', { detail: selection }))
    setConnect(false)
    editor.current?.focus()
  }
  async function openCurrentAccount() {
    if (await chat.openCurrentAccount()) {
      setPickedCodex(undefined)
      chat.computer.reset()
      void refreshCodexCatalog(true).catch(() => undefined)
    }
  }
  async function send() {
    if (skills.submit() || connect || composing.current || (!text.trim() && !files.length)) return
    if (chat.busy) {
      if (canQueue && followUps.enqueue(text.trim(), undefined)) {
        setManual(undefined)
        edit('')
      }
      return
    }
    setHint('')
    if (intent.ambiguous && command) return setHint('请一次只发送一个操作，例如「查看委托」或「打开设置」。')
    if (command) {
      edit('')
      if (intent.kind === 'tasks') tasks()
      else if (/API|接口|密钥/iu.test(text)) onAdvanced()
      else setConnect(true)
      return
    }
    if (research) {
      if (seed) return setHint('请先收起上方委托，再发送下一份。')
      if (!files.length) return setHint('请把原著拖到输入框，或点击「添加原著」。')
      if (!mode) return setHint(intent.ambiguous ? '发现多项要求，请选择本次委托的研究模式。' : '请选择轻量研究或深度精读。')
      if (!ready) return setConnect(true)
      setHistory(false)
      if (question.length > 3000) return setHint('请将主题和补充要求缩短至 3000 字以内。')
      setSeed({ files, question, mode, codex, selection: codex ? undefined : pickedApi })
      setFiles([])
      setManual(undefined)
      edit('')
      return
    }
    if (!codex) return setConnect(true)
    setHistory(true)
    setManual(undefined)
    edit('')
    if (!await chat.sync({ text: text.trim(), selection: codex, onUnsettled: () => followUps.pause(chat.target) })) {
      if (!currentText.current) edit(text)
    }
  }

  async function guide() {
    if (!canSteer || skills.submit()) return
    if (await chat.steer(text.trim()) && currentText.current === text) edit('')
  }

  return <div className="shelf-agent-wrap shelf-dock"><div className="shelf-wrap">
    <aside className="shelf-composer" aria-label="书架助手" onDragOver={allowBookDrop}
      onDrop={event => stage(filesFromDrop(event))}>
      {seed && <CommissionDialog inline library={library} settings={settings} initial={{ kind: 'new', seed }}
        onClose={() => setSeed(undefined)} />}
      {connect && <ShelfConnection settings={settings} useApi={useApi} apply={configure}
        close={() => setConnect(false)} onAdvanced={onAdvanced} />}
      {!connect && history && <div ref={log} className="shelf-history" role="log" aria-label="书架主对话">
        {chat.session?.messages.map(({ role, text }, index) => <p key={index} className={role}>{text}</p>)}
        {chat.pendingText && <p className="user">{chat.pendingText}</p>}
        {chat.guidance.map((message, index) => <p key={index} className="user">{message}</p>)}
        {chat.busy && <p role="status">{chat.reply || (chat.compacting ? '正在压缩上下文…' : '正在同步书架对话…')}</p>}
        {chat.error && <Trouble retry={chat.accountChanged ? undefined : () => void chat.sync()}>{chat.error}</Trouble>}
        {!chat.busy && !chat.error && !chat.session?.messages.length && <p>可以问我书架上有哪些读本。</p>}
      </div>}
      <div className="shelf-input">
        {!ready && !connect && settings.codex?.issue && <p className="subtle">{settings.codex.issue}</p>}
        {!!files.length && <div className="shelf-files">
          {files.map((file, index) => <button className="quiet" key={index} aria-label={'移除 ' + file.name}
            onClick={() => setFiles(items => items.filter((_, i) => i !== index))}>
            <span>{file.name}</span><X size={13} /></button>)}
        </div>}
        {skills.menu}
        {skills.chip}
        <ApprovalPrompt computer={chat.computer} />
        <FollowUpQueue queue={followUps} blocked={queueBlocked} maxLength={3000} />
        {codex && (chat.accountChanged || followUps.elsewhere) && <button type="button" className="quiet" disabled={chat.busy || chat.steering || chat.switching}
          onClick={() => void openCurrentAccount()}>打开当前 Codex 账号</button>}
        {followUps.elsewhere && <p className="follow-up-note">待发消息保留在原会话中。</p>}
        {chat.notice && <p className="follow-up-note" role="status">{chat.notice}</p>}
        <textarea aria-label="书架对话与委托" maxLength={3000} rows={2} ref={editor}
          placeholder={replying ? '输入下一条消息，或引导当前回复…' : '问问书架上的书，输入 / 查看命令，或拖入原著…'}
          value={text} onChange={event => skills.change(event.target.value)}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
          onKeyDown={event => {
            if (skills.key(event)) return
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return
            event.preventDefault()
            if (event.repeat) return
            if (replying && (event.ctrlKey || event.metaKey)) {
              event.stopPropagation()
              void guide()
            } else void send()
          }} />
        {replying && text.trim() && <div className="follow-up-actions">
          <button type="button" className="outline" disabled={!canQueue}
            title={chat.target.session ? '当前回复结束后发送（Enter）' : '会话连接后可排队'} onClick={() => void send()}>排队</button>
          <button type="button" className="quiet" disabled={!canSteer} title="将文字加入当前回复（Ctrl+Enter）" onClick={() => void guide()}>
            {chat.steering ? '正在引导…' : '引导本轮'}
          </button>
        </div>}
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
          <button className="icon-btn" aria-label="添加原著" title="添加原著" disabled={chat.busy}
            onClick={() => picker.current?.click()}><Plus size={19} /></button>
          {codex && !research && <ModeButton computer={chat.computer} disabled={chat.busy} />}
          <span className="composer-spacer" />
          {settings.codex?.saved || useApi ? <ModelSwitch label={modelLabel} className="quiet shelf-model" shelf
            triggerRef={modelTrigger} disabled={modelDisabled} codexOnly={replying}
            catalog={settings.models.value} codex={codex} selection={useApi ? pickedApi ?? (activeApiProfile(settings.models.value) && {
              profileId: settings.models.value!.defaultId, thinking: activeApiProfile(settings.models.value)!.defaultThinking }) : undefined}
            refresh={settings.models.retry} settings={onAdvanced} fast={chat.computer.fast}
            chooseCodex={settings.codex?.saved ? (choice, fast) => {
              if (chat.switching) return
              setUseApi(false); setPickedCodex(choice); chat.computer.setFast(fast); setConnect(false)
              return chat.updateModel(choice, fast)
            } : undefined}
            chooseApi={choice => {
              setPickedApi(choice); setUseApi(true); setHistory(false); setConnect(false); chat.computer.reset()
            }}>
            {codex && chat.computer.fast && <Zap size={14} aria-label="Fast" />}
            <span>{modelLabel}</span><ChevronDown size={14} />
          </ModelSwitch> : <button ref={modelTrigger} className="quiet shelf-model" title={modelLabel} disabled={chat.busy} aria-expanded={connect}
            onClick={() => setConnect(!connect)}>
            <span>{modelLabel}</span><ChevronDown size={14} />
          </button>}
          {files.length > 0 && <select aria-label="委托模式" disabled={chat.busy} value={selectedResearch ?? ''} onChange={event => {
            setManual(event.target.value as ResearchMode || undefined)
            setHint('')
          }}>
            <option value="">{intent.ambiguous ? '请明确模式' : intent.mode ? '自动 · ' + researchModes[intent.mode].name : '自动识别'}</option>
            <option value="light">轻量研究</option><option value="deep">深度精读</option>
          </select>}
          {codex && <button className="icon-btn" disabled={chat.busy} aria-expanded={history}
            aria-label={history ? '收起对话' : '书架对话'} title={history ? '收起对话' : '书架对话'} onClick={() => {
              setConnect(false)
              setHistory(!history)
              if (!history) void chat.sync()
            }}><History size={17} /></button>}
          {onAgent && <button className="icon-btn" title="精读对话" aria-label="精读对话" onClick={onAgent}><BookOpen size={17} /></button>}
          {chat.busy && (replying || chat.compacting) ? <button type="button" className="send-btn stop-btn"
            aria-label={chat.compacting ? '停止压缩' : '停止回复'} onClick={() => { followUps.pause(); chat.stop() }}><CircleStop size={17} /></button> :
          <button className="solid" aria-label={disclose ? '发送并拟纲' : '发送'} title={disclose ? '发送并拟纲' : '发送'}
            disabled={!!connect || chat.busy || (!text.trim() && !files.length)}
            onClick={() => void send()}>{disclose && <span>发送并拟纲</span>}<ArrowUp size={18} /></button>}
        </div>
      </div>
    </aside>
  </div></div>
}
