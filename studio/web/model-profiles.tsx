import { useState } from 'react'
import { ArrowLeft, Check, Pencil, Plus, Server } from 'lucide-react'
import { defaultModelContextWindow, modelContextPresets, thinkingLevels, type ModelCapabilities, type ModelCatalog,
  type ModelProfile, type ThinkingLevel } from '../shared/types'
import { serviceOrigin } from '../shared/commission'
import { activeApiProfile, apiServices, change, configured, messageOf, serviceModels } from './api'
import { Trouble } from './ui'

export const thinkingLabels: Record<ThinkingLevel, string> = {
  off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
}

const blank: ModelCapabilities = {
  name: '', contextWindow: defaultModelContextWindow, maxTokens: 2048, levels: {}, defaultThinking: 'off', supportsImages: false,
}

function profileData(profile: ModelProfile) {
  const { id, name, baseUrl, model, contextWindow, maxTokens, levels, defaultThinking, supportsImages } = profile
  return { id, name, baseUrl, model, contextWindow, maxTokens, levels, defaultThinking, supportsImages }
}

type ProfileActions = {
  save(data: unknown): Promise<void>
  onEdit(): void
  onSaved(): void
  onCancel(): void
}

export function ModelProfiles({ catalog, save, onEdit, onSaved, onCancel }: ProfileActions & { catalog: ModelCatalog }) {
  const [editing, setEditing] = useState<string | undefined>()
  const [activating, setActivating] = useState('')
  const [error, setError] = useState('')
  const currentModel = activeApiProfile(catalog)
  const services = apiServices(catalog)
  const active = services.find(item => item.id === (currentModel?.serviceId ?? currentModel?.id))
  async function activate(profile: ModelProfile) {
    if (activating) return
    setActivating(profile.id)
    setError('')
    try {
      await save({ ...profileData(profile), makeDefault: true })
      onSaved()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setActivating('')
    }
  }
  if (editing !== undefined || !catalog.profiles.length) {
    const profile = catalog.profiles.find(item => item.id === editing)
    return <ProfileForm models={serviceModels(catalog, editing ?? '')} profile={profile} active={active} save={save} onEdit={onEdit}
      onCancel={() => { setEditing(undefined); onCancel() }}
      onSaved={() => { setEditing(undefined); onSaved() }} />
  }
  const ordered = active ? [active, ...services.filter(item => item !== active)] : services
  return <section className="api-services" aria-label="API 服务">
    <header>
      <h3>自定义 API</h3>
      <button type="button" className="outline" disabled={!!activating} onClick={() => setEditing('')}>
        <Plus size={15} />添加服务
      </button>
    </header>
    <p className="subtle">同一服务的模型共用地址和密钥。启用的服务用于新 API 对话。</p>
    {error && <Trouble>{error}</Trouble>}
    {ordered.map(item => {
      const ready = configured(item)
      const current = item === active
      const models = serviceModels(catalog, item.id)
      const preferred = models.find(model => model.serviceDefault) ?? item
      return <article key={item.id} className="api-service" data-active={current && ready}>
        <span className="api-service-icon"><Server size={18} /></span>
        <div>
          <strong>{item.name}</strong>
          <small>{serviceOrigin(item.baseUrl)}</small>
          <small>{models.length} 个模型 · 默认 {preferred.model}</small>
          {!ready && <small>待配置密钥</small>}
        </div>
        {current && ready && <span className="api-active"><Check size={14} />已启用</span>}
        {!current && ready && <button type="button" className="outline" disabled={!!activating}
          onClick={() => void activate(item)}>{activating === item.id ? '启用中…' : '启用'}</button>}
        <button type="button" className="icon-btn" title="编辑" aria-label={'编辑 ' + item.name} disabled={!!activating}
          onClick={() => { setError(''); setEditing(item.id) }}><Pencil size={15} /></button>
      </article>
    })}
  </section>
}

type ModelDraft = Omit<ModelCapabilities, 'name'> & { id?: string; model: string }

function modelDraft({ id, model, levels, defaultThinking, supportsImages, contextWindow, maxTokens }: ModelDraft): ModelDraft {
  return { id, model, levels, defaultThinking, supportsImages, contextWindow, maxTokens }
}

function ProfileForm({ models, profile, active, save, onEdit, onSaved, onCancel }: ProfileActions & {
  models: ModelProfile[]; profile?: ModelProfile; active?: ModelProfile
}) {
  const [name, setName] = useState(profile?.name ?? '')
  const [entries, setEntries] = useState<ModelDraft[]>(() =>
    models.length ? models.map(modelDraft) : [modelDraft({ ...blank, model: '' })])
  const [index, setIndex] = useState(0)
  const [preferred, setPreferred] = useState(Math.max(0, models.findIndex(item => item.serviceDefault)))
  const fields = entries[index]
  const [custom, setCustom] = useState<number>()
  const customContext = custom === index || !modelContextPresets.some(preset => preset === fields.contextWindow)
  const [baseUrl, setUrl] = useState(profile?.baseUrl ?? '')
  const [key, setKey] = useState('')
  const [removeKey, setRemove] = useState(false)
  const [makeDefault, setDefault] = useState(!active || active.id === profile?.id)
  const [busy, setBusy] = useState<'test' | 'save'>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const hasKey = profile?.hasKey && profile.baseUrl.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '')
  function edit(value: Partial<ModelDraft>) {
    setEntries(items => items.map((entry, i) => i === index ? { ...entry, ...value } : entry))
  }
  function select(next: number) {
    setIndex(next)
    setCustom(undefined)
    setStatus('')
    setError('')
  }
  function addModel(model = '') {
    setEntries([...entries, modelDraft({ ...blank, model })])
    select(entries.length)
    onEdit()
  }
  function removeModel() {
    setEntries(entries.filter((_, i) => i !== index))
    if (preferred >= index) setPreferred(preferred === index ? 0 : preferred - 1)
    select(index - 1)
    onEdit()
  }
  function updateLevel(level: ThinkingLevel, value: string) {
    const levels = { ...fields.levels }
    if (value) levels[level] = value
    else delete levels[level]
    edit({ levels, defaultThinking: fields.defaultThinking === level && !value ? 'off' : fields.defaultThinking })
  }
  async function submit(action: 'test' | 'save', form: HTMLFormElement | null) {
    if (busy || !form?.reportValidity()) return
    setError('')
    setStatus('')
    const entriesToSave = entries.map(item => ({ ...item, model: item.model.trim() }))
    const invalid = entriesToSave.findIndex((entry, i) => !entry.model ||
      entriesToSave.findIndex(other => other.model === entry.model) !== i ||
      entry.contextWindow < 4096 || entry.maxTokens < 256 || entry.maxTokens > entry.contextWindow - 2048)
    if (action === 'save' && invalid !== -1) {
      select(invalid)
      setError('请检查模型 ID 是否为空或重复，以及上下文窗口和输出上限。')
      return
    }
    setBusy(action)
    const target = action === 'save' ? entriesToSave[0] : entriesToSave[index]
    const data = { ...target, id: profile?.id, name: name.trim() || target.model.slice(0, 100), baseUrl: baseUrl.trim(), makeDefault,
      ...(action === 'save' && (entries.length > 1 || models.length > 1)
        ? { extraModels: entriesToSave.slice(1), defaultIndex: preferred } : {}),
      ...(removeKey ? { removeKey } : key.trim() ? { key: key.trim() } : {}) }
    try {
      if (action === 'test') {
        await change('/api/models/test', 'POST', data)
        setStatus('连接成功。')
      } else {
        await save(data)
        setKey('')
        setRemove(false)
        onSaved()
      }
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(undefined) }
  }
  return <form className="settings-form" onChange={() => { setError(''); setStatus(''); onEdit() }}
    onSubmit={event => { event.preventDefault(); void submit('save', event.currentTarget) }}>
    <fieldset disabled={Boolean(busy)}>
      <header className="api-form-heading">
        {active && <button type="button" className="icon-btn" aria-label="返回服务列表" onClick={onCancel}><ArrowLeft size={17} /></button>}
        <h3>{profile ? '编辑 API 服务' : '添加 API 服务'}</h3>
      </header>
      <label>显示名称<input maxLength={100} value={name} placeholder="例如 Adaption Labs" onChange={event => setName(event.target.value)} /></label>
      <label>接口地址<input type="url" required maxLength={550} spellCheck={false} value={baseUrl} placeholder="https://example.com/v1"
        onChange={event => { setUrl(event.target.value); setRemove(false) }} /></label>
      <label>API 密钥<input type="password" autoComplete="new-password" maxLength={2048} disabled={removeKey}
        placeholder={hasKey ? '已保存，留空沿用' : '无需鉴权的本机接口可留空'} value={key} onChange={event => setKey(event.target.value)} /></label>
      {hasKey && <label className="check-label"><input type="checkbox" checked={removeKey} onChange={event => setRemove(event.target.checked)} />移除已保存的密钥</label>}
      {active && active.id !== profile?.id && <label className="check-label"><input type="checkbox" checked={makeDefault}
        onChange={event => setDefault(event.target.checked)} />保存后启用此 API</label>}
      <div className="service-models">
        <strong>模型</strong>
        <button type="button" className="quiet" disabled={entries.length >= 100} onClick={() => addModel()}><Plus size={14} />添加模型</button>
      </div>
      {entries.length > 1 && <div className="service-tabs" aria-label="已添加的模型" role="group">
        {entries.map((entry, i) => <button type="button" key={entry.id ?? i} aria-pressed={index === i}
          onClick={() => select(i)}>{entry.model || '新模型'}{preferred === i && ' · 默认'}</button>)}
      </div>}
      <label>模型名称<input required maxLength={200} spellCheck={false} value={fields.model}
        placeholder="服务商提供的模型 ID" onChange={event => edit({ model: event.target.value })} /></label>
      {entries.length > 1 && <div className="service-models">
        <label className="check-label"><input type="radio" name="preferred" checked={preferred === index}
          onChange={() => setPreferred(index)} />默认模型</label>
        {index > 0 && <button type="button" className="quiet" onClick={removeModel}>移除此模型</button>}
      </div>}
      <details className="model-advanced">
        <summary>高级设置</summary>
        <div className="agent-choices">
          <label>上下文窗口<select value={customContext ? 'custom' : fields.contextWindow} onChange={event => {
            const value = event.target.value
            setCustom(value === 'custom' ? index : undefined)
            if (value !== 'custom') edit({ contextWindow: Number(value) })
          }}>
            {modelContextPresets.map(tokens => <option key={tokens} value={tokens}>{tokens === 1_000_000 ? '1M' : `${tokens / 1000}K`} tokens</option>)}
            <option value="custom">自定义</option>
          </select></label>
          <label>最大输出（tokens）<input type="number" min="256" max={Math.min(200000, fields.contextWindow - 2048)} required value={fields.maxTokens}
            onChange={event => edit({ maxTokens: Number(event.target.value) })} /></label>
        </div>
        {customContext && <label>自定义上下文窗口（tokens）<input type="number" min="4096" max="4000000" required value={fields.contextWindow}
          onChange={event => edit({ contextWindow: Number(event.target.value) })} /></label>}
        <p className="subtle">思考等级填写接口支持的 <code>reasoning_effort</code> 值。</p>
        <div className="model-levels">
          {thinkingLevels.map(level => <label key={level}>{thinkingLabels[level]}<input value={fields.levels[level] ?? ''} maxLength={32}
            placeholder={level === 'off' ? '按服务默认' : level} spellCheck={false} onChange={event => updateLevel(level, event.target.value)} /></label>)}
        </div>
        <div className="agent-choices">
          <label>默认思考等级<select value={fields.defaultThinking} onChange={event => edit({ defaultThinking: event.target.value as ThinkingLevel })}>
            {thinkingLevels.filter(level => level === 'off' || fields.levels[level]).map(level =>
              <option key={level} value={level}>{thinkingLabels[level]}</option>)}
          </select></label>
          <label className="check-label"><input type="checkbox" checked={fields.supportsImages}
            onChange={event => edit({ supportsImages: event.target.checked })} />支持图片输入</label>
        </div>
      </details>
    </fieldset>
    {error && <Trouble>{error}</Trouble>}
    {status && <p className="success" role="status"><Check size={16} />{status}</p>}
    <div className="form-buttons">
      <button type="button" className="outline" disabled={Boolean(busy) || removeKey} onClick={event => void submit('test', event.currentTarget.form)}>测试连接</button>
      <button type="submit" className="solid" disabled={Boolean(busy)}>{busy === 'save' ? '正在保存…' : '保存设置'}</button>
    </div>
  </form>
}
