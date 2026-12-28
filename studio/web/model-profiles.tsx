import { useState } from 'react'
import { Check, Plus } from 'lucide-react'
import { defaultModelContextWindow, modelContextPresets, thinkingLevels, type ModelCapabilities, type ModelCatalog,
  type ModelProfile, type ThinkingLevel } from '../shared/types'
import { change, messageOf } from './api'
import { Trouble } from './ui'

export const thinkingLabels: Record<ThinkingLevel, string> = {
  off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
}

const blank: ModelCapabilities = {
  name: '', contextWindow: defaultModelContextWindow, maxTokens: 2048, levels: {}, defaultThinking: 'off', supportsImages: false,
}

export function ModelProfiles({ catalog, save, onEdit, onSaved }: {
  catalog: ModelCatalog; save(data: unknown): Promise<void>; onEdit(): void; onSaved(): void;
}) {
  const [editing, setEditing] = useState(catalog.defaultId)
  const profile = catalog.profiles.find(item => item.id === editing)
  return <ProfileForm key={editing} profile={profile} catalog={catalog} onSelect={setEditing} save={save} onEdit={onEdit} onSaved={onSaved} />
}

function ProfileForm({ profile, catalog, onSelect, save, onEdit, onSaved }: {
  profile?: ModelProfile; catalog: ModelCatalog; onSelect(id: string): void; save(data: unknown): Promise<void>;
  onEdit(): void; onSaved(): void;
}) {
  const [fields, setFields] = useState<ModelCapabilities>(() => profile ?? blank)
  const [customContext, setCustomContext] = useState(!modelContextPresets.some(preset => preset === fields.contextWindow))
  const [baseUrl, setUrl] = useState(profile?.baseUrl ?? '')
  const [model, setModel] = useState(profile?.model ?? '')
  const [key, setKey] = useState('')
  const [removeKey, setRemove] = useState(false)
  const [makeDefault, setDefault] = useState(!catalog.defaultId || catalog.defaultId === profile?.id)
  const [busy, setBusy] = useState<'test' | 'save'>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const hasKey = profile?.hasKey && profile.baseUrl.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '')
  function edit(value: Partial<ModelCapabilities>) { setFields(current => ({ ...current, ...value })) }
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
    setBusy(action)
    // Pick public fields explicitly. A server profile also carries read-only credential state.
    const { name, contextWindow, maxTokens, levels, defaultThinking, supportsImages } = fields
    const data = { id: profile?.id, name: name.trim() || model.trim(), baseUrl: baseUrl.trim(), model: model.trim(),
      contextWindow, maxTokens, levels, defaultThinking, supportsImages, makeDefault,
      ...(removeKey ? { removeKey } : key.trim() ? { key: key.trim() } : {}) }
    try {
      if (action === 'test') {
        await change('/api/models/test', 'POST', data)
        setStatus('连接成功。')
      } else {
        await save(data)
        setKey('')
        setRemove(false)
        setStatus('模型已保存。')
        onSaved()
      }
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(undefined) }
  }
  return <form className="settings-form" onChange={() => { setError(''); setStatus(''); onEdit() }}
    onSubmit={event => { event.preventDefault(); void submit('save', event.currentTarget) }}>
    <fieldset disabled={Boolean(busy)}>
      <h3>模型服务</h3>
      <div className="model-profile-row">
        <label>已保存模型<select value={profile?.id ?? ''} onChange={event => onSelect(event.target.value)}>
          <option value="">新模型</option>
          {catalog.profiles.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === catalog.defaultId ? ' · 默认' : ''}</option>)}
        </select></label>
        <button className="outline" type="button" onClick={() => onSelect('')}><Plus size={15} />添加模型</button>
      </div>
      <label>显示名称<input maxLength={100} value={fields.name} placeholder="留空使用模型名称" onChange={event => edit({ name: event.target.value })} /></label>
      <label>接口地址<input type="url" required value={baseUrl} placeholder="https://example.com/v1"
        onChange={event => { setUrl(event.target.value); setRemove(false) }} /></label>
      <label>模型名称<input required maxLength={200} spellCheck={false} value={model} placeholder="服务商提供的模型 ID" onChange={event => setModel(event.target.value)} /></label>
      <div className="agent-choices">
        <label>上下文窗口<select value={customContext ? 'custom' : fields.contextWindow} onChange={event => {
          const value = event.target.value
          setCustomContext(value === 'custom')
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
      <p className="subtle">选择模型服务商支持的窗口大小。较小的窗口会更早触发会话压缩。</p>
      <label>API 密钥<input type="password" autoComplete="new-password" disabled={removeKey}
        placeholder={hasKey ? '已保存，留空沿用' : '无需鉴权的本机接口可留空'} value={key} onChange={event => setKey(event.target.value)} /></label>
      {hasKey && <label className="check-label"><input type="checkbox" checked={removeKey} onChange={event => setRemove(event.target.checked)} />移除已保存的密钥</label>}
      <label className="check-label"><input type="checkbox" checked={makeDefault} disabled={!catalog.defaultId || profile?.id === catalog.defaultId}
        onChange={event => setDefault(event.target.checked)} />设为新会话默认模型</label>
      <details className="model-advanced">
        <summary>思考等级与图片</summary>
        <p className="subtle">思考等级填写接口支持的 <code>reasoning_effort</code> 值。留空的档位不会出现在聊天栏。</p>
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
