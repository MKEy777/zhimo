import { useRef, useState } from 'react'
import { ArrowUpRight, Check, CheckCircle2, Clock, RotateCcw, Undo2 } from 'lucide-react'
import type { ReadingTarget } from '../../shared/location'
import type { AgentAction } from '../../shared/workbench'
import { messageOf } from '../api'
import { Trouble } from '../ui'
import { confirmActionApi, undoActionApi } from './api'

export interface ActionListProps {
  groupId: string
  actions: AgentAction[]
  onActionUpdated?: (action: AgentAction) => void
  onVisit?: (target: ReadingTarget) => void
  onChanged?: () => void
  heading?: string
}

const statusLabel: Record<AgentAction['status'], string> = {
  pending: '待确认',
  applied: '已生效',
  undone: '已撤销',
}

export function ActionList({
  groupId,
  actions,
  onActionUpdated,
  onVisit,
  onChanged,
  heading,
}: ActionListProps) {
  const [busyId, setBusyId] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const opIds = useRef<Map<string, string>>(new Map())
  const active = useRef(false)

  if (!actions.length) return null

  function opIdFor(key: string) {
    let existing = opIds.current.get(key)
    if (!existing) {
      existing = crypto.randomUUID()
      opIds.current.set(key, existing)
    }
    return existing
  }

  async function run(action: AgentAction, kind: 'confirm' | 'undo') {
    if (active.current) return
    active.current = true
    const key = `${kind}:${action.id}`
    const opId = opIdFor(key)
    setBusyId(action.id)
    setErrors(current => ({ ...current, [action.id]: '' }))
    try {
      const updated =
        kind === 'confirm'
          ? await confirmActionApi(groupId, action.id, opId)
          : await undoActionApi(groupId, action.id, opId)
      opIds.current.delete(key)
      onActionUpdated?.(updated)
      onChanged?.()
    } catch (failure) {
      setErrors(current => ({ ...current, [action.id]: messageOf(failure) }))
    } finally {
      active.current = false
      setBusyId('')
    }
  }

  return (
    <section className="wb-actions" aria-label={heading || '操作回执'}>
      {heading && <h4 className="wb-subhead">{heading}</h4>}
      <ul className="wb-action-list">
        {actions.map(action => {
          const busy = busyId === action.id
          return (
            <li key={action.id} className={`wb-action-card status-${action.status}`}>
              <div className="wb-action-head">
                <span className={`wb-badge wb-badge-${action.status}`}>
                  {action.status === 'pending' && <Clock size={12} />}
                  {action.status === 'applied' && <CheckCircle2 size={12} />}
                  {action.status === 'undone' && <RotateCcw size={12} />}
                  {statusLabel[action.status]}
                </span>
                <strong className="wb-action-label">{action.label}</strong>
              </div>
              {action.description && <p className="wb-action-desc subtle">{action.description}</p>}
              {errors[action.id] && <Trouble>{errors[action.id]}</Trouble>}
              <div className="wb-action-btns">
                {action.status === 'pending' && (
                  <button
                    type="button"
                    className="solid wb-mini-btn"
                    disabled={Boolean(busyId)}
                    onClick={() => void run(action, 'confirm')}
                  >
                    <Check size={13} />
                    <span>{busy ? '正在执行…' : '确认执行'}</span>
                  </button>
                )}
                {action.status === 'applied' && action.canUndo && (
                  <button
                    type="button"
                    className="outline wb-mini-btn"
                    disabled={Boolean(busyId)}
                    onClick={() => void run(action, 'undo')}
                  >
                    <Undo2 size={13} />
                    <span>{busy ? '正在撤销…' : '撤销'}</span>
                  </button>
                )}
                {action.target && onVisit && (
                  <button
                    type="button"
                    className="quiet wb-mini-btn"
                    onClick={() => onVisit(action.target!)}
                  >
                    <ArrowUpRight size={13} />
                    <span>查看位置</span>
                  </button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
