import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { AgentProblem, MissingDesktopThread } from '../problem.js'

export type Fields = Record<string, unknown>
export class ProjectUnsupported extends Error {}

function refusal(method: string, params: Fields, error: Fields) {
  const detail = typeof error.message === 'string' ? error.message : ''
  if (method === 'project/create' && (error.code === -32601 ||
    (error.code === -32600 && /experimentalApi/i.test(detail)))) return new ProjectUnsupported()
  if (method === 'turn/settings/update' && error.code === -32600 && /node REPL review requirement/i.test(detail)) {
    return new AgentProblem(409, 'Codex 需要在下一轮按所选模型核对工具审核要求。')
  }
  if (method === 'thread/resume' && error.code === -32600 && typeof params.threadId === 'string' &&
    detail.includes(params.threadId) && /active writer|live local writer|is closing/i.test(detail)) {
    return new AgentProblem(409, '另一端仍在使用此会话。请退出该会话后再同步，草稿已保留。')
  }
  if ((method === 'thread/read' || method === 'thread/resume') &&
    /thread (?:not found|does not exist)|no rollout found for thread|unknown thread id/i.test(detail)) {
    return new MissingDesktopThread()
  }
  if (method === 'project/read' || method === 'thread/read' || method === 'thread/resume') {
    return new AgentProblem(409, '无法核对原项目或会话。请检查本机账号和历史记录，知墨已保留本地内容。')
  }
  return new Error(method + ' 失败。')
}
export function fields(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
}

export interface CodexRpc {
  events: EventEmitter<{ notification: [string, Fields]; closed: [] }>
  request(method: string, params: Fields, timeoutMs?: number): Promise<Fields>
  handleApproval?: (method: string, params: Fields) => Promise<Fields> | undefined
  initialized(): void
  readonly deniedRequests: number
  close(): Promise<void>
}

// One stdio connection belongs to one session. Never forward raw provider errors,
// stderr, account data or unsolicited server requests to a browser.
export function connect(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): CodexRpc {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })
  const events: CodexRpc['events'] = new EventEmitter()
  const pending = new Map<number, (frame?: Fields) => void>()
  let nextId = 0
  let handleApproval: CodexRpc['handleApproval']
  let stopped = false
  let deniedRequests = 0
  let closing: Promise<void> | undefined
  const stop = () => {
    if (stopped) return
    stopped = true
    events.emit('closed')
    for (const fail of pending.values()) fail()
  }
  const closed = new Promise<void>(done => child.once('close', () => { stop(); done() }))
  child.once('error', stop)
  child.stdin.on('error', stop)
  lines.on('error', stop)
  const send = (message: Fields) => child.stdin.write(JSON.stringify(message) + '\n')
  lines.on('line', line => {
    if (stopped) return
    let frame: Fields
    try { frame = fields(JSON.parse(line)) } catch { stop(); return }
    if (!Object.hasOwn(frame, 'id')) {
      if (typeof frame.method === 'string') events.emit('notification', frame.method, fields(frame.params))
      return
    }
    if (Object.hasOwn(frame, 'method')) {
      const response = typeof frame.method === 'string' && handleApproval?.(frame.method, fields(frame.params))
      if (response) {
        void response.then(result => {
          if (!stopped) send({ id: frame.id, result })
        }, () => {
          if (!stopped) send({ id: frame.id, error: { code: -32603, message: 'Approval unavailable' } })
        })
        return
      }
      deniedRequests++
      send({ id: frame.id, error: { code: -32601, message: 'Client request unavailable' } })
      return
    }
    if (typeof frame.id === 'number') pending.get(frame.id)?.(frame)
  })
  async function shutdown() {
    stop()
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2500)
    await closed
    clearTimeout(timer)
    lines.close()
  }
  return {
    events,
    set handleApproval(handler: CodexRpc['handleApproval']) { handleApproval = handler },
    request(method, params, timeoutMs = 30000) {
      if (stopped) return Promise.reject(new Error('Codex 进程已结束。'))
      return new Promise((accept, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(method + ' 超时。'))
        }, timeoutMs)
        pending.set(id, frame => {
          clearTimeout(timer)
          pending.delete(id)
          if (frame && Object.hasOwn(frame, 'result') && !frame.error) accept(fields(frame.result))
          else reject(refusal(method, params, fields(frame?.error)))
        })
        send({ id, method, params })
      })
    },
    initialized() { send({ method: 'initialized' }) },
    get deniedRequests() { return deniedRequests },
    close() { return closing ??= shutdown() },
  }
}
