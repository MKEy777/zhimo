import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import type { Commission, CommissionAction, CommissionDraft } from '../shared/commission'
import type { ResearchActivity, ResearchCoverage, ResearchTask, ResearchTaskSummary } from '../shared/research'
import { api, change, request } from './api'

const path = '/api/commissions'
export const CommissionContext = createContext<(Pick<Commissions, 'items' | 'upsert'> & {
  open(id: string, confirmCancel?: boolean): void
}) | null>(null)
export const commissionApi = (id: string) => `${path}/${encodeURIComponent(id)}`

export function createCommission(draft: CommissionDraft, operationId: string, fromGroupId?: string) {
  return change<Commission>(path, 'POST', { ...draft, title: draft.title.trim() || undefined, question: draft.question.trim(), fromGroupId, operationId })
}

export async function researchTasks(id: string, limit: number, signal?: AbortSignal): Promise<ResearchTaskSummary> {
  const result = await api<ResearchTaskSummary | ResearchTask[]>(`${commissionApi(id)}/tasks?view=summary&limit=${limit}`, { signal })
  if (!Array.isArray(result)) return result
  // The web assets can be updated while an earlier server finishes a long commission.
  const counts: ResearchTaskSummary['counts'] = {}
  for (const { status } of result) counts[status] = (counts[status] ?? 0) + 1
  const active = result.filter(row => ['running', 'paused', 'failed'].includes(row.status)).slice(0, 5)
  const parents = Object.fromEntries(result.map(task => [task.id, task.label]))
  return { total: result.length, counts, active, parents, history: limit ? result.slice(-limit).reverse() : [] }
}
export const researchCoverage = (id: string, signal?: AbortSignal) => api<ResearchCoverage>(`${commissionApi(id)}/coverage`, { signal })
export const researchActivity = (id: string, limit: number, signal?: AbortSignal) =>
  api<ResearchActivity[]>(`${commissionApi(id)}/activity?limit=${limit}`, { signal })

export function sendCommissionAction(commission: Pick<Commission, 'id' | 'revision'>, action: CommissionAction,
  operationId: string = crypto.randomUUID(), options?: RequestInit) {
  return change<Commission | { ok: true }>(`${commissionApi(commission.id)}/actions`, 'POST',
    { ...action, revision: commission.revision, operationId }, options)
}

export function uploadManuscript(id: string, file: File, operationId: string, replace?: string, signal?: AbortSignal) {
  const location = `${commissionApi(id)}/books${replace ? `?replace=${encodeURIComponent(replace)}` : ''}`
  return api<Commission>(location, {
    method: 'POST', body: file, signal,
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name), 'X-Zhimo-Operation': operationId },
  })
}

async function stream(signal: AbortSignal, receive: (items: Commission[]) => void) {
  const result = await request(`${path}/events`, { signal, headers: { Accept: 'text/event-stream' } })
  if (!result.body || !result.headers.get('content-type')?.includes('text/event-stream')) return
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    let pending = ''
    while (!signal.aborted) {
      const packet = await reader.read()
      if (packet.done) return
      pending += packet.value
      const frames = pending.split(/\r?\n\r?\n/)
      pending = frames.pop() ?? ''
      for (const frame of frames) {
        const value = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (value) receive(JSON.parse(value) as Commission[])
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function useCommissions(enabled: boolean, onPublish: (items: Commission[]) => void) {
  const [items, setItems] = useState<Commission[]>([])
  const [loaded, setLoaded] = useState(false)
  const [issue, setIssue] = useState('')
  const current = useRef<Commission[]>([])
  const epoch = useRef(0)
  const initialized = useRef(false)
  const showPublished = useRef(onPublish)
  showPublished.current = onPublish
  const sync = useCallback((next: Commission[]) => {
    const old = current.current
    const byId = new Map(old.map(item => [item.id, item]))
    const merged = next.map(item => {
      const held = byId.get(item.id)
      return held && held.revision > item.revision ? held : item
    })
    current.current = merged
    epoch.current++
    setItems(merged)
    if (initialized.current) {
      const published = merged.filter(item => item.status === 'published' && byId.get(item.id)?.status !== 'published')
      if (published.length) showPublished.current(published)
    }
    initialized.current = true
    setLoaded(true)
    setIssue('')
  }, [])
  const upsert = useCallback((item: Commission) => {
    const old = current.current
    sync(old.some(existing => existing.id === item.id) ? old.map(existing => existing.id === item.id ? item : existing) : [item, ...old])
  }, [sync])
  const remove = useCallback((id: string) => sync(current.current.filter(item => item.id !== id)), [sync])
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const before = epoch.current
    const result = await api<Commission[]>(path, { signal })
    if (!signal?.aborted && epoch.current === before) sync(result)
  }, [sync])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const connect = async () => {
      try {
        await refresh(signal)
        if (!signal.aborted) await stream(signal, sync)
      } catch {
        if (!signal.aborted && !initialized.current) setIssue('暂时无法读取委托。')
      }
      if (!signal.aborted) timer = setTimeout(() => void connect(), 2500)
    }
    void connect()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [enabled, refresh, sync])
  return { items, loaded, issue, refresh, upsert, remove, find: (id: string) => current.current.find(item => item.id === id) }
}

export type Commissions = ReturnType<typeof useCommissions>
