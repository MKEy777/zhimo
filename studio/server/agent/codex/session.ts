import { on } from 'node:events'
import type { AgentEvent, AgentSelection } from '../../../shared/agent-provider.js'
import type { AgentHistorySync, AgentInput, AgentSession } from '../provider.js'
import { AgentProblem } from '../problem.js'
import { fields, type CodexRpc, type Fields } from './transport.js'

function message(input: AgentInput) {
  if (!input.clientMessageId || !input.text.trim()) throw new AgentProblem(422, '请填写发给 Codex 的内容。')
  return { clientUserMessageId: input.clientMessageId, input: [{ type: 'text', text: input.text }] }
}

function requireTurn(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new AgentProblem(502, 'Codex 未返回回合编号，请核对会话。')
  return value
}

type Emit = (event: AgentEvent) => void
type End = 'completed' | 'interrupted'

// The RPC reply and the first notifications may arrive in the same stdout chunk.
// Buffer only this thread until the reply establishes which turn belongs to us.
class Turn {
  id?: string
  stopping?: Promise<void>
  private ended = false
  private early: [string, Fields][] = []
  private items = new Map<string, number>()
  private finishedItems = new Map<string, { text: string; phase: 'answer' | 'progress' }>()
  private complete!: (status: End) => void
  private reject!: (error: AgentProblem) => void
  private result = new Promise<End>((resolve, reject) => {
    this.complete = resolve
    this.reject = reject
  })
  private stopTimer?: NodeJS.Timeout

  constructor(private rpc: CodexRpc, private threadId: string, private emit: Emit) {}

  get live() { return !!this.id && !this.ended && !this.stopping }

  private fail = (error: AgentProblem) => {
    if (this.ended) return
    this.ended = true
    this.reject(error)
  }

  private disconnected = () => this.fail(new AgentProblem(502, 'Codex 连接已断开，请重新检测。'))

  private notify = (method: string, params: Fields) => {
    if (this.ended || params.threadId !== this.threadId) return
    if (!this.id) {
      if (this.early.length >= 512) this.fail(new AgentProblem(502, 'Codex 发送回执未及时到达。'))
      else this.early.push([method, params])
      return
    }
    const turn = fields(params.turn)
    if ((params.turnId ?? turn.id) !== this.id) return
    if (method === 'turn/completed') {
      if (turn.status === 'completed' || turn.status === 'interrupted') {
        this.ended = true
        this.complete(turn.status)
      } else this.fail(new AgentProblem(502, 'Codex 未能完成本轮，请检查登录状态与可用额度。'))
      return
    }
    if (method === 'error' && params.willRetry !== true) {
      this.fail(new AgentProblem(502, 'Codex 运行失败，请检查连接和模型可用性。'))
    } else if (method === 'model/rerouted') {
      this.fail(new AgentProblem(409, 'Codex 切换了模型，已结束本轮。'))
    } else if (method === 'thread/tokenUsage/updated') {
      const usage = fields(params.tokenUsage)
      const { inputTokens, outputTokens, totalTokens } = fields(usage.last)
      if (typeof inputTokens === 'number' && typeof outputTokens === 'number' && typeof totalTokens === 'number') {
        const cumulative = fields(usage.total).totalTokens
        this.emit({ type: 'usage', usage: { inputTokens, outputTokens, totalTokens,
          ...(typeof cumulative === 'number' && { threadTotal: cumulative }) } })
      }
    } else if (method === 'item/agentMessage/delta' || method === 'item/completed') {
      const completed = method === 'item/completed'
      const source = fields(params.item)
      if (completed && source.type !== 'agentMessage') return
      const id = completed ? source.id : params.itemId
      const text = completed ? source.text : params.delta
      if (typeof id !== 'string' || typeof text !== 'string') return
      const phase = source.phase === 'commentary' ? 'progress' : 'answer'
      const previous = this.finishedItems.get(id)
      if (previous) {
        if (completed && (previous.text !== text || previous.phase !== phase)) {
          this.fail(new AgentProblem(409, 'Codex 同一条消息的完成回执不一致，请核对会话。'))
        }
        return
      }
      const item = this.items.get(id) ?? this.items.size
      this.items.set(id, item)
      if (completed) {
        this.finishedItems.set(id, { text, phase })
        this.emit({ type: 'message', item, text, phase })
      } else this.emit({ type: 'delta', item, text })
    }
  }

  interrupt() {
    if (!this.id || this.ended) throw new AgentProblem(409, '这个回合已结束。')
    if (this.stopping) return this.stopping
    const failure = new AgentProblem(504, '未确认 Codex 已停止，请核对会话后再试。')
    this.stopTimer = setTimeout(() => this.fail(failure), 8000)
    this.stopping = this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.id }, 6000)
      .then(() => undefined, () => {
        if (this.ended) return
        this.fail(failure)
        throw failure
      })
    return this.stopping
  }

  async run(input: AgentInput, selection: AgentSelection, signal?: AbortSignal) {
    const abort = () => {
      if (this.id && !this.ended) void this.interrupt().catch(() => {})
    }
    const { rpc } = this
    rpc.events.on('notification', this.notify)
    rpc.events.once('closed', this.disconnected)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      const start = rpc.request('turn/start', {
        threadId: this.threadId, ...message(input), ...selection,
      }).then(reply => {
        if (this.ended) return
        this.id = requireTurn(fields(reply.turn).id)
        this.emit({ type: 'start', selection })
        for (const [method, params] of this.early) this.notify(method, params)
        this.early = []
        if (signal?.aborted) abort()
      })
      const [, status] = await Promise.all([start, this.result])
      if (rpc.deniedRequests) throw new AgentProblem(403, 'Codex 请求了本次会话未授权的操作。')
      this.emit({ type: 'done', status })
    } finally {
      this.ended = true
      clearTimeout(this.stopTimer)
      signal?.removeEventListener('abort', abort)
      rpc.events.off('notification', this.notify)
      rpc.events.off('closed', this.disconnected)
    }
  }
}

async function compactThread(rpc: CodexRpc, threadId: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(150000)
  const notifications = on(rpc.events, 'notification', {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout, close: ['closed'],
  })
  let turnId: string | undefined
  let compacted = false
  try {
    await rpc.request('thread/compact/start', { threadId }, 10000)
    for await (const [method, value] of notifications) {
      const data = fields(value)
      if (data.threadId !== threadId) continue
      const turn = fields(data.turn)
      if (method === 'turn/started' && !turnId) turnId = requireTurn(turn.id)
      if (!turnId || (data.turnId ?? turn.id) !== turnId) continue
      if (method === 'item/completed' && fields(data.item).type === 'contextCompaction') compacted = true
      if (method === 'turn/completed') {
        const items = Array.isArray(turn.items) ? turn.items : []
        if (turn.status === 'completed' && (compacted || items.some(item => fields(item).type === 'contextCompaction'))) return
        break
      }
    }
  } catch (error) {
    if (error instanceof AgentProblem) throw error
  } finally { await notifications.return?.() }
  throw new AgentProblem(502, 'Codex 未确认上下文已压缩。请稍后同步会话。')
}

export function codexSession(rpc: CodexRpc, threadId: string, selection: AgentSelection,
  dispose: () => Promise<void>, history?: AgentHistorySync, title?: string,
  validateSettings?: (selection: AgentSelection, fast: boolean) => AgentSelection): AgentSession {
  let active: Turn | undefined
  let compacting = false
  let closing: Promise<void> | undefined
  function current(expected: string) {
    if (!active || !expected || active.id !== expected) throw new AgentProblem(409, '当前回合已变化。')
    return active
  }
  return {
    threadId, history,
    get activeTurnId() { return active?.id },
    async send(input, emit, signal) {
      if (closing || active || compacting) throw new AgentProblem(409, '会话已关闭或正在处理上一条消息。')
      active = new Turn(rpc, threadId, emit)
      try {
        await active.run(input, selection, signal)
        if (title && history) {
          await rpc.request('thread/name/set', { threadId, name: title }, 4000).catch(() => {})
          title = undefined
        }
      }
      catch (error) {
        await (closing ??= dispose())
        if (error instanceof AgentProblem) throw error
        throw new AgentProblem(502, 'Codex 发送结果未确认，请先核对记录。')
      } finally { active = undefined }
    },
    async steer(expectedTurnId, input) {
      if (!current(expectedTurnId).live) throw new AgentProblem(409, '当前回合已结束或正在停止。')
      const reply = await rpc.request('turn/steer', { threadId, expectedTurnId, ...message(input) }, 8000)
        .catch(() => { throw new AgentProblem(409, 'Codex 未确认收到补充要求。') })
      if (reply.turnId !== expectedTurnId) throw new AgentProblem(409, '补充要求的回执与当前回合不符。')
    },
    updateSettings: validateSettings && (async (expectedTurnId, choice, fast) => {
      if (!active?.live || active.id !== expectedTurnId) return false
      const selected = validateSettings(choice, fast)
      const receipt = await rpc.request('turn/settings/update', {
        threadId, turnId: expectedTurnId, ...selected, serviceTier: fast ? 'priority' : null,
      }, 8000).catch(error => {
        if (error instanceof AgentProblem) throw error
        throw new AgentProblem(409, '本机 Codex 未确认本轮的模型切换。')
      })
      if (receipt.status === 'applied') return true
      if (receipt.status === 'targetUnavailable') return false
      throw new AgentProblem(502, 'Codex 模型切换回执无效。')
    }),
    async compact(signal) {
      if (closing || active || compacting || !history) throw new AgentProblem(409, '当前会话无法压缩。')
      compacting = true
      try { await compactThread(rpc, threadId, signal) }
      finally { compacting = false }
    },
    async interrupt(expectedTurnId) { await current(expectedTurnId).interrupt() },
    close() { return closing ??= dispose() },
  }
}
