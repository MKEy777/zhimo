import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { Commission, CommissionDraft } from '../shared/commission'
import { api, messageOf } from './api'
import { commissionApi, sendCommissionAction } from './commission-api'
import { commissionStorageKey } from './library'

type DraftWrite = { values: CommissionDraft; revision: number; operationId: string }
type PendingDraft = { values: CommissionDraft; revision: number; write?: DraftWrite }

export function draftOf(task: Commission): CommissionDraft {
  return { title: task.title, question: task.question, mode: task.mode ?? 'light', selection: task.selection, codex: task.codex }
}

function normalized(draft: CommissionDraft): CommissionDraft {
  return { ...draft, title: draft.title.trim() || '新读本', question: draft.question.trim() }
}

const same = (left: CommissionDraft, right: CommissionDraft) => left.title === right.title && left.question === right.question &&
  left.codex?.model === right.codex?.model && left.codex?.effort === right.codex?.effort &&
  left.mode === right.mode && left.selection?.profileId === right.selection?.profileId && left.selection?.thinking === right.selection?.thinking

export function matchesDraft(task: Commission, values: CommissionDraft) {
  return same(normalized(draftOf(task)), normalized(values))
}

function recover(id?: string): PendingDraft | undefined {
  const key = id && commissionStorageKey('draft', id)
  try { return key ? JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined : undefined }
  catch { return undefined }
}

export function useCommissionDraft(id: string | undefined, task: Commission | undefined, editable: boolean, upsert: (task: Commission) => void) {
  const [draft, setDraft] = useState<{ id: string; pending: PendingDraft }>()
  const [text, setText] = useState<{ id: string; values: CommissionDraft }>()
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const current = useRef(draft)
  const active = useRef<Promise<boolean>>(undefined)

  function keep(id: string, pending?: PendingDraft) {
    current.current = pending && { id, pending }
    setDraft(current.current)
    const key = commissionStorageKey('draft', id)
    if (!key) return
    try {
      if (pending) sessionStorage.setItem(key, JSON.stringify(pending))
      else sessionStorage.removeItem(key)
    } catch { /* Draft saving also works when browser storage is unavailable. */ }
  }

  useEffect(() => {
    setFailure('')
    if (current.current?.id === id) return
    const pending = recover(id)
    current.current = id && pending ? { id, pending } : undefined
    setDraft(current.current)
  }, [id])

  function edit(task: Commission, patch: Partial<CommissionDraft>) {
    const held = current.current?.id === task.id ? current.current.pending : undefined
    const saved = draftOf(task)
    const displayed = text?.id === task.id && same(normalized(text.values), saved) ? text.values : saved
    const values = { ...(held?.values ?? displayed), ...patch }
    setText({ id: task.id, values })
    if (!held && same(normalized(values), saved)) return
    keep(task.id, { ...held, values, revision: held?.revision ?? task.revision })
    setFailure('')
  }

  async function save(keepalive: boolean) {
    let held = current.current
    while (held) {
      const { id, pending } = held
      const write = pending.write ?? {
        values: normalized(pending.values), revision: pending.revision, operationId: crypto.randomUUID(),
      }
      keep(id, { ...pending, write })
      try {
        const result = await sendCommissionAction({ id, revision: write.revision }, { ...write.values, action: 'updateDraft' },
          write.operationId, { keepalive })
        if (!('revision' in result)) throw new Error('未收到草稿保存回执。')
        upsert(result)
        const latest = current.current
        if (latest?.id !== id) return true
        const values = latest.pending.values
        keep(id, same(normalized(values), write.values) ? undefined : {
          values, revision: result.draftRevision ?? result.revision,
        })
        held = current.current
      } catch (error) {
        if (current.current?.id !== id) return true
        setFailure(`草稿保存失败，当前输入已保留。${messageOf(error)}`)
        return false
      }
    }
    setFailure('')
    return true
  }

  function flush(keepalive = false) {
    if (!editable) return Promise.resolve(true)
    if (active.current) return active.current
    if (!current.current) return Promise.resolve(true)
    setSaving(true)
    active.current = save(keepalive).finally(() => { active.current = undefined; setSaving(false) })
    return active.current
  }

  const saveInBackground = useEffectEvent((keepalive = false) => void flush(keepalive))
  useEffect(() => {
    if (!id || draft?.id !== id || failure || saving || !editable) return
    const timer = window.setTimeout(() => saveInBackground(), 500)
    return () => window.clearTimeout(timer)
  }, [draft, editable, failure, id, saving])

  useEffect(() => {
    const leave = () => saveInBackground(true)
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [])

  async function reload() {
    if (!id || active.current) return
    try {
      upsert(await api<Commission>(commissionApi(id)))
      keep(id)
      setText(undefined)
      setFailure('')
    } catch (error) { setFailure(`未能载入最新草稿，当前输入已保留。${messageOf(error)}`) }
  }

  const displayed = task && text && text.id === id && same(normalized(text.values), draftOf(task)) ? text.values : undefined
  return { values: editable && draft?.id === id ? draft?.pending.values : displayed, failure: editable ? failure : '', saving, edit, flush, reload,
    forget: (id: string) => { keep(id); setText(undefined); setFailure('') } }
}
