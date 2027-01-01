import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RefreshCw, Square } from 'lucide-react'
import { codexTrialModel, type AgentEvent, type AgentSelection, type AgentSettings } from '../shared/agent-provider'
import { change, messageOf, streamEvents } from './api'
import { refreshCodexCatalog } from './codex-catalog'
import { Trouble } from './ui'
import { CodexProject, RestoredConversations } from './codex-project'

const path = '/api/agent/codex'
const effortLabels: Record<string, string> = {
  none: '关闭', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
}
const guidance = {
  'missing': '未找到本机 Codex。请安装官方 Codex CLI，重启知墨后再检测。',
  'signed-out': '请先在本机 Codex 登录 ChatGPT，再重新检测。',
  'unsupported-login': '请将本机 Codex 切换到 ChatGPT 登录，再重新检测。',
}

export function CodexSettings({ onNavigate }: { onNavigate?: () => void }) {
  const [settings, setSettings] = useState<AgentSettings>()
  const [project, setProject] = useState(false)
  const [selection, setSelection] = useState<AgentSelection>({ model: '' })
  const [busy, setBusy] = useState<'detect' | 'save' | 'open' | 'run' | 'stop'>()
  const [question, setQuestion] = useState('荀子说的借力和韩愈说的解惑有什么联系？请用一个例子说明。')
  const [extra, setExtra] = useState('')
  const [steering, setSteering] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [messages, setMessages] = useState<string[]>([])
  const [tokens, setTokens] = useState<number>()
  const inflight = useRef<AbortController | null>(null)
  const requestId = useRef('')
  const panel = useRef<HTMLFieldSetElement>(null)
  const follow = useRef(true)
  const models = settings?.state === 'ready' ? settings.models : []
  const selected = models.find(m => m.id === selection.model)
  const trial = selected?.id === codexTrialModel
  const running = busy === 'run' || busy === 'stop'

  useLayoutEffect(() => {
    const node = panel.current
    if (node && follow.current && (running || messages.length)) node.scrollTop = node.scrollHeight
  }, [running, messages, tokens, notice])

  function begin() {
    inflight.current?.abort()
    inflight.current = new AbortController()
    setNotice('')
    setError('')
    return inflight.current.signal
  }
  async function detect() {
    const signal = begin()
    setMessages([])
    setTokens(undefined)
    setBusy('detect')
    setSettings(undefined)
    try {
      const info = await refreshCodexCatalog()
      if (signal.aborted) return
      setSettings(info)
      if (info.state !== 'ready') return
      const saved = info.models.find(model => model.id === info.saved?.model)
      const model = saved ?? info.models.find(m => m.id === codexTrialModel) ??
        info.models.find(m => m.isDefault) ?? info.models[0]
      if (saved && (!info.saved?.effort || saved.efforts.includes(info.saved.effort))) setSelection(info.saved!)
      else {
        setSelection({ model: model.id, effort: model.defaultEffort })
        if (info.saved) setNotice('已保存的选择当前不可用，请重新选择后保存。')
      }
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }
  useEffect(() => {
    void detect()
    return () => inflight.current?.abort()
  }, [])

  async function save() {
    const signal = begin()
    setBusy('save')
    try {
      const saved = await change<AgentSelection>(path, 'PUT', selection, { signal })
      if (signal.aborted) return
      setSettings(current => current && { ...current, saved })
      window.dispatchEvent(new CustomEvent('zhimo:codex-saved', { detail: saved }))
      setNotice('已保存本资料库的 Codex 选择。')
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally { if (!signal.aborted) setBusy(undefined) }
  }

  async function start() {
    if (!trial || busy || !question.trim()) return
    const signal = begin()
    follow.current = true
    setMessages([])
    setTokens(undefined)
    setExtra('')
    setBusy('open')
    requestId.current = crypto.randomUUID()
    try {
      await streamEvents<AgentEvent>(path + '/trial', { requestId: requestId.current, selection, question }, signal, event => {
        if (signal.aborted) return
        if (event.type === 'start') setBusy('run')
        if (event.type === 'usage') setTokens(event.usage.totalTokens)
        if (event.type === 'delta' || event.type === 'message') {
          setMessages(current => {
            const next = [...current]
            next[event.item] = (event.type === 'delta' ? current[event.item] ?? '' : '') + event.text
            return next
          })
        }
        if (event.type === 'done') setNotice(event.status === 'interrupted' ? '试读已停止。' : '试读完成。')
      })
    } catch (failure) { if (!signal.aborted) setError(messageOf(failure)) }
    finally {
      requestId.current = ''
      if (!signal.aborted) setBusy(undefined)
      setSteering(false)
    }
  }

  async function control(action: 'interrupt' | 'steer') {
    const id = requestId.current
    if (busy !== 'run' || !id) return
    setError('')
    if (action === 'interrupt') setBusy('stop')
    else setSteering(true)
    try {
      await change(path + '/trial/' + id, 'POST', action === 'steer' ? { action, text: extra } : { action },
        { signal: inflight.current?.signal })
      if (requestId.current === id && action === 'steer') {
        setExtra('')
        setNotice('Codex 已收到补充要求。')
      }
    } catch (failure) {
      if (requestId.current === id) {
        if (action === 'interrupt') setBusy('run')
        setError(messageOf(failure))
      }
    } finally { if (requestId.current === id) setSteering(false) }
  }

  if (project) return <CodexProject selection={selection} onNavigate={onNavigate}
    onBack={() => { setProject(false); void detect() }} />
  return <div className="settings-form codex-settings">
    <fieldset ref={panel} onScroll={event => {
      const node = event.currentTarget
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32
    }}>
      <div className="codex-heading">
        <h3>本机 Codex</h3>
        <button type="button" className="quiet" disabled={!!busy} onClick={() => void detect()}>
          <RefreshCw size={14} />重新检测
        </button>
      </div>
      {busy === 'detect' && <p className="subtle" role="status">正在检测本机 Codex 和登录状态…</p>}
      {settings && settings.state !== 'ready' && <p className="subtle">{guidance[settings.state]}</p>}
      <RestoredConversations />
      {settings?.state === 'ready' && <>
        <p className="service-summary">已通过 ChatGPT 登录 · Codex {settings.version}</p>
        <div className="agent-choices">
          <label>Codex 模型<select disabled={!!busy} value={selection.model} onChange={event => {
            const model = models.find(m => m.id === event.target.value)!
            setSelection({ model: model.id, effort: model.defaultEffort })
            setNotice(''); setError(''); setMessages([]); setTokens(undefined)
          }}>
            {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select></label>
          <label>推理等级<select disabled={!!busy || !selected?.efforts.length} value={selection.effort ?? ''}
            onChange={event => { setSelection({ model: selection.model, effort: event.target.value || undefined }); setNotice('') }}>
            {!selected?.defaultEffort && <option value="">模型默认</option>}
            {selected?.efforts.map(level => <option key={level} value={level}>{effortLabels[level] ?? level}（{level}）</option>)}
          </select></label>
        </div>
        <p className="subtle">选择保存在当前资料库。现有委托和精读仍沿用原模型服务。</p>
        {trial ? <>
          <label>公版试读 ·《劝学》与《师说》<textarea rows={2} maxLength={1000} value={question}
            disabled={!!busy} onChange={event => setQuestion(event.target.value)} /></label>
          <p className="subtle">开始后会将两句公版原文和你的要求发给 Codex，使用当前账号额度。</p>
          {running && <div className="model-profile-row">
            <label>补充要求<input placeholder="例如，再举一个自学的例子" maxLength={1000} value={extra}
              disabled={busy === 'stop' || steering} onChange={event => setExtra(event.target.value)} /></label>
            <button className="outline" disabled={busy === 'stop' || steering || !extra.trim()}
              onClick={() => void control('steer')}>{steering ? '发送中…' : '补充'}</button>
          </div>}
          {messages.length > 0 && <div className="codex-answer" role="region" aria-label="试读回答">
            {messages.map((text, index) => <p key={index}>{text}</p>)}
          </div>}
          {tokens !== undefined && <p className="subtle">本轮用量 {tokens.toLocaleString()} tokens</p>}
        </> : <p className="subtle">切换到 GPT-6 Luna 可试读公版样本。</p>}
      </>}
    </fieldset>
    {error && <Trouble>{error}</Trouble>}
    {notice && <p className="success" role="status">{notice}</p>}
    {selected && <div className="form-buttons">
      {settings?.projects && <button type="button" className="outline" disabled={!!busy}
        onClick={() => setProject(true)}>打开知墨项目</button>}
      {running ? <button className="outline" disabled={busy === 'stop'} onClick={() => void control('interrupt')}>
        <Square size={12} />{busy === 'stop' ? '正在停止…' : '停止试读'}</button>
        : trial && <button className="outline" disabled={!!busy || !question.trim()}
          onClick={() => void start()}>{busy === 'open' ? '正在打开…' : '开始试读'}</button>}
      <button className="solid" disabled={!!busy} onClick={() => void save()}>{busy === 'save' ? '正在保存…' : '保存选择'}</button>
    </div>}
  </div>
}
