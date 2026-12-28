import { useState } from 'react'
import { Check, Cpu } from 'lucide-react'
import { thinkingLevels, type ModelCatalog, type ModelProfile, type ModelSelection, type ThinkingLevel } from '../shared/types'
import { configured, messageOf } from './api'
import { thinkingLabels } from './model-profiles'
import { Dialog, Trouble } from './ui'

export function ModelPicker({ catalog, selection, title, applyLabel, note, onApply, onClose, onSettings }: {
  catalog?: ModelCatalog; selection?: ModelSelection; title: string; applyLabel: string; note?: string
  onApply: (selection: ModelSelection) => void | Promise<void>; onClose: () => void; onSettings: () => void
}) {
  const [id, setId] = useState(selection?.profileId || catalog?.defaultId || '')
  const models = catalog?.profiles || []
  const profile = models.find(item => item.id === id)
  const [level, setLevel] = useState<ThinkingLevel>(selection?.thinking ?? profile?.defaultThinking ?? 'off')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const levels = thinkingLevels.filter(key => key === 'off' || profile?.levels[key])
  function selectModel(next: ModelProfile) {
    setId(next.id)
    setLevel(next.defaultThinking)
    setError('')
  }
  return <Dialog title={title} className="turn-context" onClose={() => { if (!busy) onClose() }}>
    <form className="context-options model-picker" onSubmit={async event => {
      event.preventDefault()
      if (busy || !configured(profile) || !levels.includes(level)) return
      setBusy(true)
      setError('')
      try { await onApply({ profileId: id, thinking: level }); onClose() }
      catch (failure) { setError(messageOf(failure)) }
      finally { setBusy(false) }
    }}>
      <div className="model-menu-list" role="group" aria-label="模型列表">
        {models.map(item => <button type="button" key={item.id} aria-pressed={item.id === id} disabled={busy} onClick={() => selectModel(item)}>
          <Cpu size={16} /><span className="model-menu-name"><strong>{item.name}</strong>
            <small>{item.model !== item.name && `${item.model} · `}{item.contextWindow.toLocaleString('zh-CN')} tokens</small></span>
          {item.id === id && <Check size={16} aria-hidden="true" />}
        </button>)}
      </div>
      <label>思考等级<select disabled={busy} value={level} onChange={event => setLevel(event.target.value as ThinkingLevel)}>
        {levels.map(item => <option key={item} value={item}>{item === 'off' && !profile?.levels.off ? '服务默认' : thinkingLabels[item]}</option>)}
      </select></label>
      {profile && <p className="subtle model-window">上下文 {profile.contextWindow.toLocaleString('zh-CN')} tokens · 最大输出 {profile.maxTokens.toLocaleString('zh-CN')} tokens</p>}
      {note && <p className="subtle">{note}</p>}
      {error && <Trouble>{error}</Trouble>}
      <div className="form-buttons">
        <button type="button" className="quiet" disabled={busy} onClick={() => { onClose(); onSettings() }}>管理模型服务</button>
        <button type="submit" className="solid" disabled={!configured(profile) || !levels.includes(level) || busy}>
          {busy ? '正在切换…' : applyLabel}</button>
      </div>
    </form>
  </Dialog>
}
