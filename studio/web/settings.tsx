import { useEffect, useRef, useState } from 'react'
import { Bot, Check, Moon, ScanText, Settings, Sparkles, SquareTerminal, Sun, Type } from 'lucide-react'
import { defaultAgentPreferences, type AgentPreferences, type ModelCatalog, type ModelConfig, type ModelInfo, type OcrConfig, type OcrInfo } from '../shared/types'
import { api, change, configured, messageOf } from './api'
import { Dialog, Trouble } from './ui'
import { ModelProfiles } from './model-profiles'
import { CodexSettings } from './codex-settings'
import type { AgentSelection } from '../shared/agent-provider'
import { readingWidth, type ReadingPreferencesSnapshot } from '../shared/backup'

export type Preferences = ReadingPreferencesSnapshot

type ReadingProps = { prefs: Preferences; onPrefs: (prefs: Preferences) => void }
export type SettingsProps = ReadingProps & {
  codex?: { saved?: AgentSelection; issue?: string }
  main: ReturnType<typeof useSetting<ModelInfo>>
  models: ReturnType<typeof useSetting<ModelCatalog>>
  ocr: ReturnType<typeof useSetting<OcrInfo>>
  agent: ReturnType<typeof useSetting<AgentPreferences>>
}

export function useSetting<T>(path: string) {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<T>(path, { signal: controller.signal }).then(setValue)
      .catch(error => { if (!controller.signal.aborted) setError(messageOf(error)) })
    return () => controller.abort()
  }, [path, attempt])
  async function save(data: unknown) {
    const result = await change<T>(path, 'PUT', data)
    setValue(result)
  }
  return { value, error, save, retry: () => setAttempt(current => current + 1) }
}

export function SettingsButton({ onClick }: { onClick: () => void }) {
  return <button type="button" className="quiet settings-button" aria-label="设置" title="设置" aria-haspopup="dialog" onClick={onClick}>
    <Settings size={17} /><span>设置</span>
  </button>
}

export function ReadingControls({ prefs, onPrefs }: ReadingProps) {
  const width = prefs.widthPercent ?? readingWidth.default
  return <>
    <div className="size-setting">
      <span>正文字号</span>
      <button type="button" className="outline" aria-label="缩小字号" disabled={prefs.size <= 15} onClick={() => onPrefs({ ...prefs, size: prefs.size - 1 })}>A−</button>
      <output aria-label="当前字号">{prefs.size}</output>
      <button type="button" className="outline" aria-label="放大字号" disabled={prefs.size >= 28} onClick={() => onPrefs({ ...prefs, size: prefs.size + 1 })}>A+</button>
    </div>
    <label className="width-setting">
      正文行宽
      <input type="range" aria-label="正文行宽" aria-valuetext={`${width}%`}
        min={readingWidth.min} max={readingWidth.max} step={readingWidth.step} value={width}
        onChange={event => onPrefs({ ...prefs, widthPercent: event.currentTarget.valueAsNumber })} />
      <span aria-hidden="true">{width === 100 ? '全宽' : `${width}%`}</span>
    </label>
    <div className="theme-setting" role="group" aria-label="阅读主题">
      {(['paper', 'white', 'night'] as const).map(theme =>
        <button type="button" key={theme} className={`theme-choice ${theme}`} aria-pressed={theme === prefs.theme} onClick={() => onPrefs({ ...prefs, theme })}>
          {theme === 'night' ? <Moon size={14} /> : <Sun size={14} />}
          {{ paper: '暖纸', white: '素白', night: '夜读' }[theme]}
        </button>)}
    </div>
  </>
}

const sections = [
  { id: 'codex', title: 'Codex', Icon: SquareTerminal },
  { id: 'model', title: '模型服务', Icon: Sparkles },
  { id: 'ocr', title: 'OCR 识别', Icon: ScanText },
  { id: 'agent', title: 'Agent', Icon: Bot },
  { id: 'reading', title: '阅读与外观', Icon: Type },
] as const
type Section = typeof sections[number]['id']
type FormActions = { onEdit: () => void; onSaved: () => void }

export function SettingsDialog({ prefs, onPrefs, main, models, ocr, agent, codex, onClose, initial = codex ? 'codex' : 'model' }: SettingsProps & { onClose: () => void; initial?: Section }) {
  const [section, setSection] = useState<Section>(initial)
  const [modified, setModified] = useState<Section[]>([])
  const selected = useRef(section)
  selected.current = section
  const states = {
    codex: codex?.saved?.model || '本机登录与试读',
    model: '自定义 API',
    ocr: ocr.value?.mode === 'custom' ? ocr.value.custom.model : ocr.value?.mode === 'shared' ? '复用模型服务' : '已关闭',
    agent: '回答与上下文',
    reading: '字号、行宽与主题',
  }
  function actions(id: Section): FormActions {
    return {
      onEdit: () => setModified(current => current.includes(id) ? current : [...current, id]),
      onSaved: () => {
        setModified(current => current.filter(item => item !== id))
        if (selected.current === id && modified.every(item => item === id)) onClose()
      },
    }
  }
  return <Dialog title="设置" className="settings-dialog" onClose={onClose}>
    <div className="settings-body">
      <div className="settings-sections" role="group" aria-label="设置分类">
        {sections.map(({ id, title, Icon }) => <button key={id} type="button" aria-label={title}
          aria-pressed={section === id} onClick={() => setSection(id)}>
          <Icon size={17} /><span>{title}<small>{modified.includes(id) ? '待保存' : states[id]}</small></span>
        </button>)}
      </div>
      {(section === 'model' || modified.includes('model')) && <div className="settings-content" hidden={section !== 'model'}>
        {models.value ? <ModelProfiles catalog={models.value} save={models.save} onEdit={actions('model').onEdit}
          onCancel={() => setModified(current => current.filter(item => item !== 'model'))}
          onSaved={() => { main.retry(); actions('model').onSaved() }} /> : <Loading {...models} />}
      </div>}
      {section === 'codex' && <div className="settings-content"><CodexSettings onNavigate={onClose} /></div>}
      <div className="settings-content" hidden={section !== 'ocr'}>
        {ocr.value ? <OcrForm main={main} models={models} ocr={ocr} {...actions('ocr')} /> : <Loading {...ocr} />}
      </div>
      <div className="settings-content" hidden={section !== 'agent'}>
        {agent.value ? <AgentForm initial={agent.value} save={agent.save} {...actions('agent')} /> : <Loading {...agent} />}
      </div>
      <div className="settings-content reading-options" hidden={section !== 'reading'}>
        <h3>阅读与外观</h3>
        <ReadingControls prefs={prefs} onPrefs={onPrefs} />
        <figure className="reading-preview" style={{ width: `${prefs.widthPercent ?? readingWidth.default}%` }}>
          <blockquote style={{ fontSize: prefs.size }}>吾尝跂而望矣，不如登高之博见也。</blockquote>
          <figcaption>荀子《劝学》</figcaption>
        </figure>
        <p className="subtle">字号、行宽和主题即时生效，随本机资料库保存。</p>
      </div>
    </div>
  </Dialog>
}

function Loading({ error, retry }: { error: string; retry: () => void }) {
  return error ? <Trouble retry={retry}>{error}</Trouble> : <p className="subtle" role="status">正在读取设置…</p>
}

function OcrForm({ main, models, ocr, onEdit, onSaved }: Pick<SettingsProps, 'main' | 'models' | 'ocr'> & FormActions) {
  const model = ocr.value?.custom
  const [mode, setMode] = useState<OcrConfig['mode']>(ocr?.value?.mode || 'off')
  const [sharedModel, setSharedModel] = useState(ocr?.value?.sharedModel || '')
  const [profileId, setProfileId] = useState(ocr.value?.profileId || '')
  const [baseUrl, setUrl] = useState(model?.baseUrl || '')
  const [name, setName] = useState(model?.model || '')
  const [key, setKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [busy, setBusy] = useState<'test' | 'save'>()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const testing = useRef<AbortController | null>(null)
  useEffect(() => () => testing.current?.abort(), [])
  const endpointChanged = (model?.baseUrl || '').replace(/\/+$/, '') !== baseUrl.trim().replace(/\/+$/, '')
  const shared = mode === 'shared'
  const sharedProfile = profileId ? models.value?.profiles.find(item => item.id === profileId) : main.value
  const sharedUnavailable = shared && !configured(sharedProfile)

  async function submit(action: 'test' | 'save') {
    if (busy || !form.current?.reportValidity() || sharedUnavailable) return
    setStatus('')
    setError('')
    setBusy(action)
    const data: ModelConfig = { baseUrl: baseUrl.trim(), model: name.trim() }
    if (key.trim() && !removeKey) data.key = key.trim()
    if (removeKey) data.removeKey = true
    const ocrData: OcrConfig = mode === 'custom' ? { mode, ...data } : mode === 'shared'
      ? { mode, model: sharedModel.trim(), ...(profileId ? { profileId } : {}) } : { mode }
    try {
      if (action === 'test') {
        testing.current = new AbortController()
        await change('/api/ocr/test', 'POST', ocrData, { signal: testing.current.signal })
        setStatus('识别正确，模型读出了「知墨 4826」。')
      } else {
        await ocr.save(ocrData)
        setKey('')
        setRemoveKey(false)
        setStatus('设置已保存。')
        onSaved()
      }
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(undefined) }
  }
  return <form className="settings-form" ref={form} onChange={() => { setStatus(''); setError(''); onEdit() }}
    onSubmit={event => { event.preventDefault(); void submit('save') }}>
    <fieldset disabled={Boolean(busy)}>
      <h3>扫描页文字识别</h3>
      <label>识别服务<select value={mode} onChange={event => setMode(event.target.value as OcrConfig['mode'])}>
        <option value="off">关闭</option><option value="shared">复用已保存服务</option><option value="custom">独立配置</option>
      </select></label>
      {mode === 'off' && <p className="subtle">扫描页需要支持图片输入的模型。已有文字的读本可以直接阅读。关闭后保留独立配置。</p>}
      {shared && <>
        <label>复用模型服务<select value={profileId} onChange={event => setProfileId(event.target.value)}>
          <option value="">跟随默认模型</option>
          {models.value?.profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        {sharedUnavailable ? <Trouble>请在「模型服务」中配置可用的接口。</Trouble> : <>
          <div className="service-summary">{sharedProfile?.baseUrl}</div>
          <label>OCR 模型名称（可选）<input placeholder={`留空使用 ${sharedProfile?.model}`} value={sharedModel} spellCheck={false}
            maxLength={200} onChange={event => setSharedModel(event.target.value)} /></label>
        </>}
      </>}
      {mode === 'custom' && <>
        <label>OCR 接口地址<input type="url" name="baseUrl" required placeholder="https://example.com/v1" value={baseUrl}
          onChange={event => { setUrl(event.target.value); setRemoveKey(false) }} /></label>
        <label>OCR 模型名称<input name="model" required maxLength={200} placeholder="填写支持图片输入的模型 ID"
          value={name} onChange={event => setName(event.target.value)} spellCheck={false} /></label>
        <label>OCR API 密钥<input type="password" name="apiKey" autoComplete="new-password" disabled={removeKey}
          placeholder={model?.hasKey && !endpointChanged ? '已保存，留空沿用' : '无鉴权的本机接口可留空'} value={key} onChange={event => setKey(event.target.value)} /></label>
        {model?.hasKey && !endpointChanged && <label className="check-label"><input type="checkbox" checked={removeKey}
          onChange={event => setRemoveKey(event.target.checked)} />移除已保存的 OCR 密钥</label>}
      </>}
      {mode !== 'off' && <div className="ocr-probe"><img src="/ocr-test.png" width="100" height="32" alt="测试样图，知墨 4826" />
        <p className="subtle">点击测试时只发送这张样图和识别指令。</p></div>}
    </fieldset>
    {error && <Trouble>{error}</Trouble>}{status && <p className="success" role="status"><Check size={16} />{status}</p>}
    <div className="form-buttons">
      {mode !== 'off' && <button className="outline" type="button" disabled={Boolean(busy) || (!shared && removeKey) || sharedUnavailable}
        onClick={() => void submit('test')}>{busy === 'test' ? '正在测试…' : '测试识别'}</button>}
      <button className="solid" type="submit" disabled={Boolean(busy) || sharedUnavailable}>{busy === 'save' ? '正在保存…' : '保存设置'}</button>
    </div>
  </form>
}

export const answerStyles = { concise: '简明回答', example: '先举例再解释', steps: '逐步拆解' }

function AgentForm({ initial, save, onEdit, onSaved }: FormActions & {
  initial: AgentPreferences; save: (value: AgentPreferences) => Promise<void>
}) {
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  function edit(update: Partial<AgentPreferences>) {
    onEdit()
    setSaved(false)
    setError('')
    setValue({ ...value, ...update })
  }
  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await save(value)
      setSaved(true)
      onSaved()
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(false) }
  }
  return <form className="settings-form" onSubmit={event => { event.preventDefault(); void submit() }}>
    <fieldset disabled={busy}>
      <h3>精读 Agent</h3>
      <p className="subtle">以下设置适用于所有书组。</p>
      <div className="agent-choices">
        <label>回答方式<select value={value.style} onChange={event => edit({ style: event.target.value as AgentPreferences['style'] })}>
          {Object.entries(answerStyles).map(([style, title]) => <option key={style} value={style}>{title}</option>)}
        </select></label>
        <label>会话上下文<select value={value.memory} onChange={event => edit({ memory: event.target.value as AgentPreferences['memory'] })}>
          <option value="auto">自动压缩</option>
          <option value="manual">仅手动压缩</option>
          <option value="off">不发送历史</option>
        </select></label>
      </div>
      <p className="subtle">自动压缩在发送消息且接近上下文上限时使用当前会话模型。也可在「本次上下文」中手动压缩。原始会话保存在本机。</p>
      <label className="check-label"><input type="checkbox" checked={value.lookup} onChange={event => edit({ lookup: event.target.checked })} />允许查阅当前书组</label>
      <p className="subtle">{value.lookup ? '附带书目、目录和当前位置，按需查阅读本、概念与原著。' : '关闭书组查阅后，仍可发送问题、所选文字和已勾选的上下文。'}</p>
      <label>个人偏好（可选）<textarea rows={3} maxLength={600} value={value.instructions} placeholder="例如，遇到生词先用一句白话说明。"
        onChange={event => edit({ instructions: event.target.value })} /></label>
      <p className="subtle">偏好随问题发给模型，清空后保存即可删除。发送前可在「本次上下文」中临时精简。</p>
    </fieldset>
    {error && <Trouble>{error}</Trouble>}{saved && <p className="success" role="status">设置已保存。</p>}
    <div className="form-buttons">
      <button type="button" className="quiet" disabled={busy} onClick={() => edit(defaultAgentPreferences)}>恢复默认</button>
      <button type="submit" className="solid" disabled={busy}>{busy ? '正在保存…' : '保存设置'}</button>
    </div>
  </form>
}
