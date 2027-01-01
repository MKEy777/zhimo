import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, RefreshCw, Search, Settings2, Zap } from 'lucide-react'
import { thinkingLevels, type ModelCatalog, type ModelSelection, type ThinkingLevel } from '../shared/types'
import type { AgentModel, AgentSelection } from '../shared/agent-provider'
import { activeApiProfile, apiServices, configured, messageOf, serviceModels } from './api'
import { refreshCodexCatalog, useCodexCatalog } from './codex-catalog'
import { ComposerPopup } from './composer-popup'
import { thinkingLabels } from './model-profiles'
import { ModelProviderIcon } from './model-provider-icon'

interface Props {
  children: ReactNode
  label: string
  className: string
  triggerRef?: RefObject<HTMLButtonElement | null>
  disabled?: boolean
  catalog?: ModelCatalog
  codex?: AgentSelection
  preferCodex?: boolean
  codexOnly?: boolean
  fast?: boolean
  selection?: ModelSelection
  chooseApi(value: ModelSelection): void | Promise<void>
  chooseCodex?(value: AgentSelection, fast: boolean): void | Promise<void>
  settings(section: 'model' | 'codex'): void
  refresh(): void
  shelf?: boolean
}

type Option = {
  id: string; label: string; model: string; source: string; name: string; levels: string[]
  effort?: string; fast?: boolean; current: boolean; preferred: boolean
}

const emptyModels: AgentModel[] = []

export function ModelSwitch(props: Props) {
  const button = useRef<HTMLButtonElement>(null)
  const trigger = props.triggerRef ?? button
  const [open, setOpen] = useState(false)
  useEffect(() => { if (props.disabled) setOpen(false) }, [props.disabled])
  return <>
    <button type="button" ref={trigger} aria-label={props.label} title={props.label} aria-haspopup="dialog"
      className={props.className} disabled={props.disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
      {props.children}
    </button>
    {open && <ComposerPopup anchor={trigger} label="选择模型" className="switch-popup" close={() => setOpen(false)}>
      <ModelList {...props} close={() => { setOpen(false); trigger.current?.focus({ preventScroll: true }) }} />
    </ComposerPopup>}
  </>
}

function ModelList({ catalog, selection, codex, chooseCodex, chooseApi, settings, refresh, fast, close, shelf, preferCodex, codexOnly }: Props & {close(): void}) {
  const services = codexOnly ? [] : apiServices(catalog).filter(configured)
  const active = activeApiProfile(catalog)
  const selected = catalog?.profiles.find(item => item.id === selection?.profileId)
  const [source, setSource] = useState(codex || preferCodex ? 'codex' : selected?.serviceId ?? selected?.id ?? active?.serviceId ?? active?.id ?? 'api')
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(-1)
  const [preview, setPreview] = useState<string>()
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const canUseCodex = !!chooseCodex
  const { settings: codexCatalog, refreshing, error: catalogError } = useCodexCatalog(canUseCodex)
  const native = codexCatalog?.state === 'ready' ? codexCatalog.models : emptyModels
  const loading = canUseCodex && !codexCatalog && !catalogError
  const options: Option[] = native.map(item => ({
    id: item.id, label: item.label, model: item.id, source: 'codex', name: 'Codex', levels: item.efforts,
    effort: item.id === codex?.model ? codex.effort ?? item.defaultEffort : item.defaultEffort,
    fast: item.fast, current: item.id === codex?.model, preferred: item.isDefault,
  }))
  for (const service of services) {
    const models = serviceModels(catalog, service.id)
    for (const model of models) {
      const current = model.id === selection?.profileId
      options.push({ id: model.id, model: model.model, label: model.model, source: service.id, name: service.name,
        levels: thinkingLevels.filter(level => level === 'off' || model.levels[level]),
        effort: current ? selection.thinking : model.defaultThinking, current, preferred: model.serviceDefault ?? true })
    }
  }
  const needle = query.trim().toLowerCase()
  const showingCodex = source === 'codex' || Boolean(needle)
  const listLoading = showingCodex && loading
  const listError = showingCodex ? catalogError : undefined
  const visible = options.filter(item => needle
    ? [item.name, item.label, item.model].some(value => value.toLowerCase().includes(needle))
    : item.source === source)
  const current = visible.find(item => item.current)
  const target = visible[cursor] ?? current ?? visible.find(item => item.preferred) ?? visible[0]
  const level = preview ?? target?.effort
  const tabs = [...(canUseCodex || preferCodex ? [{ id: 'codex', name: 'Codex' }] : []), ...services]
  async function pick(item: Option, effort = item.effort, priority = item.current && !!fast) {
    if (applying) return
    setCursor(-1)
    setPreview(undefined)
    setApplyError('')
    setSource(item.source)
    try {
      let update: void | Promise<void> = undefined
      if (item.source === 'codex') {
        const nextFast = priority && !!item.fast
        if (!item.current || item.effort !== effort || !!fast !== nextFast) {
          update = chooseCodex?.({ model: item.model, effort }, nextFast)
        }
      } else {
        const thinking = (effort ?? 'off') as ThinkingLevel
        if (item.current && selection?.thinking === thinking) return
        update = chooseApi({ profileId: item.id, thinking })
      }
      if (update) {
        setApplying(true)
        await update
      }
    } catch (error) {
      setApplyError(messageOf(error))
    } finally {
      setApplying(false)
    }
  }
  function filter(value: string) {
    setQuery(value)
    setCursor(-1)
    setPreview(undefined)
    if (list.current) list.current.scrollTop = 0
  }
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [native, source])
  return <>
    <div className="switch-search">
      <Search size={16} />
      <input ref={search} type="search" aria-label="搜索所有模型" placeholder="搜索模型和服务商…" autoComplete="off"
        value={query} onChange={event => filter(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            if (target) void pick(target, level)
          }
          if (visible.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const index = target ? visible.indexOf(target) : 0
            const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length
            setCursor(next)
            setPreview(undefined)
            list.current?.querySelectorAll('[role=option]')[next]?.scrollIntoView({ block: 'nearest' })
          }
        }} />
      <button type="button" className="icon-btn" title="刷新模型" aria-label="刷新模型" disabled={loading || refreshing}
        onClick={() => { refresh(); if (canUseCodex) void refreshCodexCatalog().catch(() => undefined) }}><RefreshCw size={15} /></button>
    </div>
    <div className="switch-body">
      <nav aria-label="模型服务商">
        {tabs.map(tab => <button type="button" key={tab.id} title={tab.name} aria-label={tab.name}
          aria-pressed={!needle && tab.id === source} onClick={() => {
            setSource(tab.id); filter(''); search.current?.focus()
          }}>
          <ModelProviderIcon service={tab} />
        </button>)}
      </nav>
      <div className="switch-list" ref={list} role="listbox" aria-label="可用模型" aria-busy={applying || listLoading}>
        {visible.map(item => <button type="button" role="option" key={item.source + ':' + item.id}
          aria-selected={item.current} data-cursor={target === item} title={item.name + ' · ' + item.model}
          aria-disabled={applying} onClick={() => void pick(item)}>
          <span>{item.label}{(needle || item.source !== 'codex') && <small>{item.name}{shelf && item.source !== 'codex' && ' · 编书'}</small>}</span>
          {item.current && <Check size={16} />}
        </button>)}
        {!visible.length && <p className="subtle" role={listError ? 'alert' : undefined}>
          {listLoading ? '正在读取模型…' : listError || (needle ? '未找到匹配的模型' :
            source === 'codex' ? '请在设置中连接本机 Codex。' : '请在设置中添加模型。')}
        </p>}
      </div>
    </div>
    {visible.length > 0 && listError && <p className="switch-note switch-error" role="alert">{listError}</p>}
    {applying && <p className="switch-note" role="status">正在切换模型…</p>}
    {applyError && <p className="switch-note switch-error" role="alert">{applyError}</p>}
    {selection && source !== 'codex' && source !== (selected?.serviceId ?? selected?.id) && !shelf &&
      <p className="switch-note">继续对话会把上下文发给所选服务。</p>}
    <div className="switch-footer">
      {target && target.levels.length > 1 && <label>
        <span>{thinkingLabels[level as ThinkingLevel] ?? level ?? '默认'}</span>
        <input type="range" aria-label="思考等级" min={0} max={target.levels.length - 1}
          aria-valuetext={level} aria-disabled={applying} value={Math.max(0, target.levels.indexOf(level ?? ''))}
          onChange={event => { if (!applying) setPreview(target.levels[Number(event.target.value)]) }}
          onPointerCancel={() => setPreview(undefined)}
          onPointerUp={event => void pick(target, target.levels[Number(event.currentTarget.value)])}
          onKeyUp={event => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
              void pick(target, target.levels[Number(event.currentTarget.value)])
            }
          }} />
      </label>}
      {fast !== undefined && target?.fast && <button type="button" className="fast-switch" aria-pressed={target.current && !!fast}
        title="优先处理，可能消耗更多额度" aria-disabled={applying}
        onClick={() => void pick(target, level, !(target.current && fast))}><Zap size={14} />Fast</button>}
      {source === 'codex' && <button type="button" className="icon-btn" aria-label="Codex 设置" title="Codex 设置"
        onClick={() => { close(); settings('codex') }}><Settings2 size={16} /></button>}
      {!codexOnly && <button type="button" className="quiet api-link" onClick={() => { close(); settings('model') }}>API 设置</button>}
    </div>
  </>
}
