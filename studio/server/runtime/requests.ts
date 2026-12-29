import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AgentProblem } from '../agent/problem.js'
import type { ModelConnection } from '../agent/model.js'
import type { ResearchRequests } from '../commission/model.js'
import { digest } from '../commission/store.js'
import { UnitExhausted, type RuntimeOptions } from '../research/contract.js'
import { responseReceipt, type replyReplay } from './replay.js'
import { activity, beginRequest, countRepair, endRequest, ensureActive, hasPending, hasUnknownRequest, latestJob, markUnknown,
  pendingFor, pendingMessage, readUnit, repairCount, terminalJob, writeReply, writeUnit, type SavedReply, type UnitRecord } from './state.js'

const maxRequests = 2
const requestTimeoutMs = 180_000
const repairLimit = 2
const retryable = new Set([429, 503, 529])

const slots = new Map<symbol, string>()
const waiting = new Map<string, Set<() => void>>()

export async function takeSlot(signal: AbortSignal, owner: string): Promise<() => void> {
  signal.throwIfAborted()
  const token = Symbol()
  if (slots.size < maxRequests) slots.set(token, owner)
  else await new Promise<void>((resolve, reject) => {
    const queue = waiting.get(owner) ?? new Set<() => void>()
    const ready = () => {
      signal.removeEventListener('abort', abort)
      slots.set(token, owner)
      queue.delete(ready)
      waiting.delete(owner)
      if (queue.size) waiting.set(owner, queue)
      resolve()
    }
    const abort = () => {
      queue.delete(ready)
      if (!queue.size) waiting.delete(owner)
      reject(signal.reason)
    }
    queue.add(ready)
    waiting.set(owner, queue)
    signal.addEventListener('abort', abort, { once: true })
  })
  return () => {
    if (!slots.delete(token) || !waiting.size) return
    // Rotate commissions, preserving FIFO within a job. A long book can use
    // both slots when idle, but cannot queue all its chapters ahead of a new plan.
    const busy = new Set(slots.values())
    const owners = [...waiting.keys()]
    const next = owners.find(id => !busy.has(id)) ?? owners[0]
    const [grant] = waiting.get(next)!
    grant()
  }
}

export function remainingRepairs({ store, job }: RuntimeOptions, sectionId: string | undefined) {
  return sectionId ? repairLimit - repairCount(store, job, sectionId) : Infinity
}

export class RequestUnconfirmed extends AgentProblem {
  constructor() { super(409, pendingMessage) }
}

export function requestAdmission({ store, job, signal }: RuntimeOptions) {
  const blocked = new AbortController()
  const queued = AbortSignal.any([signal, blocked.signal])
  const freeze = () => blocked.abort(new RequestUnconfirmed())
  // A fresh run has no live owners for requests inherited from an older run.
  if (hasPending(store, job)) freeze()
  return {
    queued, freeze,
    check() {
      queued.throwIfAborted()
      if (hasUnknownRequest(store, job)) freeze()
      queued.throwIfAborted()
    },
  }
}

export function requestControl(options: RuntimeOptions, record: UnitRecord, connection: ModelConnection,
  admission: ReturnType<typeof requestAdmission>, checkProfile: () => void, wireLimit: number,
  session: { replay: ReturnType<typeof replyReplay>; call: number; turns: number }) {
  const { store, job, signal, notify } = options
  const { id, role, sectionId } = record.task
  const section = role === 'repairer' ? sectionId : undefined
  let release: (() => void) | undefined
  let pending: string | undefined
  let round = 0
  let requestHash = ''
  let replaying = false
  let receipt: ReturnType<typeof responseReceipt> | undefined

  function closeSlot() {
    release?.()
    release = undefined
  }

  function confirm(usage: number, reply?: SavedReply) {
    try {
      const current = latestJob(store, job)
      if (!current || terminalJob(current) || !pending || pendingFor(store, current, id) !== pending) return
      const requestId = pending
      const saved = readUnit(store, current, id)
      const tokens = Number.isFinite(usage) ? Math.max(0, usage) : 0
      const next = { ...current, usage: current.usage + tokens }
      store.save(next, () => {
        endRequest(store, current, id, requestId)
        if (reply) writeReply(store, current, id, reply)
        if (saved?.fingerprint === record.fingerprint) {
          saved.task.usage += tokens
          writeUnit(store, current, saved)
        }
      })
      if (saved?.fingerprint === record.fingerprint) record.task.usage = saved.task.usage
      Object.assign(current, next)
      pending = undefined
      notify()
    } catch (error) {
      if (pending) admission.freeze()
      throw error
    } finally {
      closeSlot()
    }
  }

  function finish() {
    try {
      if (!pending) return
      const requestId = pending
      pending = undefined
      admission.freeze()
      const current = latestJob(store, job)
      if (!current || terminalJob(current) || pendingFor(store, current, id) !== requestId) return
      store.save(current, () => markUnknown(store, current, id, requestId))
      notify()
    } finally {
      closeSlot()
    }
  }

  const control: ResearchRequests = {
    async send(transport, request, init) {
      checkProfile()
      round++
      requestHash = typeof init?.body === 'string' ? digest(init.body) : ''
      const cached = session.replay.take(session.call, round, requestHash)
      if (cached) {
        replaying = true
        return new Response(Uint8Array.from(cached), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
      }
      if (typeof init?.body === 'string' && init.body.length > wireLimit) {
        throw new AgentProblem(422, '本次模型请求超过上下文预算，请缩小材料范围。')
      }
      for (let index = 0; ; index++) {
        admission.check()
        release = await takeSlot(admission.queued, job.id)
        try {
          ensureActive(store, job, signal)
          checkProfile()
          admission.check()
          if (pendingFor(store, job, id)) throw new RequestUnconfirmed()
          if (remainingRepairs(options, section) <= 0) throw new UnitExhausted('本节修订已达到两次模型请求上限。')
          const requestId = randomUUID()
          store.save(job, () => {
            beginRequest(store, job, id, requestId)
            if (section) {
              countRepair(store, job, section)
              activity(store, job, id, 'repair', '已记录本节的一次修订请求。')
            }
            if (index) activity(store, job, id, 'retry', '模型服务暂时繁忙，正在重试请求。')
          })
          pending = requestId
          notify()
          const deadline = AbortSignal.timeout(requestTimeoutMs)
          const requestSignal = AbortSignal.any(init?.signal ? [signal, deadline, init.signal] : [signal, deadline])
          const response = await transport(request, { ...init, signal: requestSignal })
          const status = connection.httpStatus()
          // The adapter can synthesize a 502 for an invalid 2xx response.
          // Only a provider HTTP error establishes a definite outcome here.
          if (!response.ok) {
            if (status !== undefined && status >= 300) {
              confirm(0)
              if (index < 2 && retryable.has(status)) {
                await delay(200 * 2 ** index, undefined, { signal: admission.queued })
                continue
              }
            } else {
              finish()
            }
          }
          if (!response.ok) return response
          receipt = responseReceipt(response)
          return receipt.response
        } catch (error) {
          finish()
          throw error
        }
      }
    },
    received(response) {
      const reusable = ['stop', 'toolUse', 'length'].includes(response.stopReason)
      if (replaying) {
        replaying = false
        if (!reusable && !signal.aborted) session.replay.rejectLast()
        return
      }
      if (!pending) return
      const rejected = response.stopReason === 'error' && response.rawStopReason === 'content_filter'
      if (reusable || rejected) {
        // Record the outcome even when the provider declined the request.
        // A crash before the runner pauses must not cause a second send.
        confirm(response.usage.totalTokens, { call: session.call, round, turns: session.turns, requestHash,
          body: reusable && requestHash && receipt ? receipt.read(response, connection.key) : null })
        receipt = undefined
      } else finish()
    },
    tool() {
      ensureActive(store, job, signal)
      store.save(job, () => activity(store, job, id, 'tool', '正在使用本任务提供的只读工具。'))
      notify()
    },
  }
  return { control, finish }
}
