import { useRef, useState, type RefObject } from 'react'
import { defaultModelContextWindow, type ModelProfile } from '../shared/types'
import { change, messageOf } from './api'
import type { SettingsProps } from './settings'
import { Dialog, Trouble } from './ui'

export function QuickModelDialog({ models, main, onClose, onAdvanced, inline = false }: Pick<SettingsProps, 'models' | 'main'> & {
  inline?: boolean
  onClose: () => void
  onAdvanced: () => void
}) {
  const catalog = models.value
  const profile = catalog?.profiles.find(item => item.id === catalog.defaultId)
  const lock = useRef(false)
  const content = catalog ? <QuickModelForm profile={profile} save={models.save} lock={lock}
      onSaved={() => { main.retry(); onClose() }} onAdvanced={onAdvanced} />
      : <div className="quick-model-body">{models.error ? <Trouble retry={models.retry}>{models.error}</Trouble>
        : <p className="subtle" role="status">正在读取模型设置…</p>}</div>
  if (inline) return content
  return <Dialog title="配置主模型" className="quick-model-dialog" onClose={() => {
    if (!lock.current) onClose()
  }}>
    {content}
  </Dialog>
}

function QuickModelForm({ profile, save, lock, onSaved, onAdvanced }: {
  profile?: ModelProfile
  save: (data: unknown) => Promise<void>
  lock: RefObject<boolean>
  onSaved: () => void
  onAdvanced: () => void
}) {
  const [baseUrl, setBaseUrl] = useState(profile?.baseUrl ?? '')
  const [model, setModel] = useState(profile?.model ?? '')
  const [key, setKey] = useState('')
  const [phase, setPhase] = useState<'test' | 'save'>()
  const [failure, setFailure] = useState('')
  const [tested, setTested] = useState(false)
  async function submit() {
    if (lock.current) return
    lock.current = true
    setFailure('')
    const data = {
      id: profile?.id, baseUrl: baseUrl.trim(), model: model.trim(), key: key.trim() || undefined,
      name: profile?.name || model.trim().slice(0, 100),
      contextWindow: profile?.contextWindow ?? defaultModelContextWindow, maxTokens: profile?.maxTokens ?? 2048,
      levels: profile?.levels ?? {}, defaultThinking: profile?.defaultThinking ?? 'off',
      supportsImages: profile?.supportsImages ?? false, makeDefault: true,
    }
    let failedAt = '连接测试失败'
    try {
      if (!tested) {
        setPhase('test')
        await change('/api/models/test', 'POST', data)
        setTested(true)
      }
      setPhase('save')
      failedAt = '连接通过，保存失败'
      await save(data)
      onSaved()
    } catch (error) {
      setFailure(`${failedAt}。${messageOf(error)}`)
    } finally {
      setPhase(undefined)
      lock.current = false
    }
  }
  return <form className="settings-form quick-model-body" onChange={() => {
    setFailure(''); setTested(false)
  }} onSubmit={event => { event.preventDefault(); void submit() }}>
    <fieldset disabled={Boolean(phase)}>
      <label>接口地址<input type="url" required maxLength={550} value={baseUrl} placeholder="https://example.com/v1"
        spellCheck={false} onChange={event => setBaseUrl(event.target.value)} /></label>
      <label>模型名称<input required maxLength={200} value={model} placeholder="服务商提供的模型 ID"
        spellCheck={false} onChange={event => setModel(event.target.value)} /></label>
      <label>API 密钥<input type="password" autoComplete="new-password" maxLength={2048} value={key}
        placeholder={profile?.hasKey && profile.baseUrl.replace(/\/+$/, '') === baseUrl.trim().replace(/\/+$/, '')
          ? '已保存，留空沿用' : '无需鉴权的本机接口可留空'} onChange={event => setKey(event.target.value)} /></label>
      <p className="subtle">测试只向所填接口发送一条连接测试语句。通过后保存配置并返回。</p>
    </fieldset>
    {failure && <Trouble>{failure}</Trouble>}
    {phase && <p className="subtle quick-model-status" role="status">{phase === 'test' ? '正在测试连接…' : '连接通过，正在保存…'}</p>}
    <div className="form-buttons">
      <button type="button" className="quiet" disabled={Boolean(phase)} onClick={onAdvanced}>高级设置</button>
      <button type="submit" className="solid" disabled={Boolean(phase)}>{tested && !phase ? '重试保存' : '测试并保存'}</button>
    </div>
  </form>
}
