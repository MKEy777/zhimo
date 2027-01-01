import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { AgentModel, AgentSelection } from '../shared/agent-provider'
import { messageOf } from './api'
import { refreshCodexCatalog } from './codex-catalog'
import { Trouble } from './ui'

export function CommissionCodex({ value, disabled, choose, connect = false }: {
  value?: AgentSelection; disabled: boolean; choose(value?: AgentSelection): void; connect?: boolean
}) {
  const [models, setModels] = useState<AgentModel[]>([])
  const [expanded, setExpanded] = useState(!value)
  const [detect, setDetect] = useState(connect)
  const [error, setError] = useState('')
  const selected = models.find(model => model.id === value?.model)
  useEffect(() => {
    if (!detect || disabled) return
    const controller = new AbortController()
    const { signal } = controller
    void refreshCodexCatalog().then(info => {
      if (signal.aborted) return
      if (info.state === 'missing') throw Error('未找到本机 Codex。请安装后重试。')
      if (info.state !== 'ready') throw Error('请先在本机 Codex 登录 ChatGPT。')
      const preferred = value ?? info.saved
      const model = info.models.find(item => item.id === preferred?.model) ??
        info.models.find(item => item.isDefault) ?? info.models[0]
      if (!model || !info.projects) throw Error('本机 Codex 暂时无法建立研究项目。')
      setModels(info.models)
      if (preferred && preferred.model !== model.id) throw Error('之前选择的模型当前不可用，请重新选择。')
      if (preferred?.effort && !model.efforts.includes(preferred.effort)) {
        throw Error('之前选择的推理等级当前不可用，请重新选择。')
      }
      const effort = preferred?.model === model.id && preferred.effort && model.efforts.includes(preferred.effort)
        ? preferred.effort : model.defaultEffort
      choose({ model: model.id, effort })
    }).catch(failure => { if (!signal.aborted) setError(messageOf(failure)) })
      .finally(() => { if (!signal.aborted) setDetect(false) })
    return () => controller.abort()
  }, [detect, disabled])
  if (value && !expanded) return <div className="commission-actions">
    <button type="button" className="outline" disabled={disabled} aria-expanded={false}
      onClick={() => { setExpanded(true); setDetect(true) }}>
      Codex · {value.model}<ChevronDown size={14} />
    </button>
  </div>
  return <>
    <div className="commission-actions">
      {value && <strong>本机 Codex{!selected && ' · ' + value.model + (value.effort ? ' · ' + value.effort : '')}</strong>}
      <button type="button" className="outline" disabled={disabled || detect} onClick={() => {
        setError('')
        setDetect(true)
      }}>{detect ? '正在连接本机 Codex…' : !value ? '使用本机 Codex' : selected ? '重新检测' : '选择 Codex 模型'}</button>
      {value && !connect && <button type="button" className="quiet" disabled={disabled || detect}
        onClick={() => { choose(); setModels([]); setError('') }}>切换到 API</button>}
    </div>
    {error && <Trouble>{error}</Trouble>}
    {models.length > 0 && <div className="model-profile-row">
      <label>Codex 模型<select value={selected?.id ?? ''} disabled={disabled || detect} onChange={event => {
        const model = models.find(item => item.id === event.target.value)!
        setError('')
        choose({ model: model.id, effort: model.defaultEffort })
      }}>{!selected && <option disabled value="">请选择模型</option>}
        {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</select></label>
      {selected && !!selected.efforts.length && <label>推理等级<select value={value?.effort ?? ''} disabled={disabled || detect}
        onChange={event => { setError(''); choose({ model: selected.id, effort: event.target.value || undefined }) }}>
        {value?.effort && !selected.efforts.includes(value.effort) && <option disabled value={value.effort}>请选择推理等级</option>}
        {!selected.defaultEffort && <option value="">默认</option>}
        {selected.efforts.map(level => <option key={level}>{level}</option>)}
      </select></label>}
    </div>}
  </>
}
