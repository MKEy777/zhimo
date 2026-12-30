import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import type { AgentToolGateway } from '../provider.js'
import { AgentProblem } from '../problem.js'

export type Arguments = Record<string, unknown>
export interface StudioTool {
  name: string
  description: string
  parameters: object
  records?: boolean
  execute(input: Arguments, signal: AbortSignal): Promise<unknown>
}
export interface Grant {
  maxCalls?: number
  tools: StudioTool[]
  signal: AbortSignal
  check(): Promise<void>
  checkCurrent?(): void
  report(tool: string, status: 'running' | 'completed' | 'failed'): void
}

function install(grant: Grant, revoked: AbortSignal, budget: { used: number }) {
  const server = new McpServer({ name: 'zhimo', version: '1.0.0' })
  for (const tool of grant.tools) {
    const inputSchema = fromJsonSchema<Arguments>({ ...tool.parameters, type: 'object', additionalProperties: false })
    server.registerTool(tool.name, {
      description: tool.description, inputSchema,
      annotations: { readOnlyHint: !tool.records, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args, context) => {
      const signal = AbortSignal.any([grant.signal, revoked, context.mcpReq.signal])
      let started = false
      try {
        signal.throwIfAborted()
        if (++budget.used > Math.min(24, grant.maxCalls ?? 24)) throw new AgentProblem(429, '当前回合工具调用次数已达上限，请根据已取得的材料回答。')
        await grant.check()
        signal.throwIfAborted()
        grant.report(tool.name, 'running')
        started = true
        const data = await tool.execute(args, signal)
        signal.throwIfAborted()
        grant.checkCurrent?.()
        const text = JSON.stringify(data)
        if (!text || text.length > 64000) throw new AgentProblem(422, '请缩小查阅范围，分次读取。')
        grant.report(tool.name, 'completed')
        return { content: [{ type: 'text' as const, text }] }
      } catch (error) {
        if (started && !signal.aborted) grant.report(tool.name, 'failed')
        const text = error instanceof AgentProblem ? error.message : '本轮授权已失效或工具执行失败。'
        return { isError: true, content: [{ type: 'text' as const, text }] }
      }
    })
  }
  return server
}

// App Server can open a second MCP connection for status discovery. All
// clients of this private pipe share one turn's permission, budget and state.
export async function openGateway(grant: Grant) {
  grant.signal.throwIfAborted()
  const id = 'zhimo-' + randomUUID()
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + id : join(tmpdir(), id)
  const secret = randomBytes(32)
  const revoked = new AbortController()
  const servers = new Set<McpServer>()
  const budget = { used: 0 }
  const sockets = new Set<Socket>()
  const listener = createServer(socket => {
    if (sockets.size >= 8 || revoked.signal.aborted) return socket.destroy()
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    socket.setTimeout(4000, () => socket.destroy())
    function handshake() {
      const key = socket.read(secret.length) as Buffer | null
      if (!key) return
      socket.off('readable', handshake)
      if (!timingSafeEqual(key, secret)) return socket.destroy()
      socket.setTimeout(0)
      const server = install(grant, revoked.signal, budget)
      servers.add(server)
      socket.once('close', () => {
        if (servers.delete(server)) void server.close().catch(() => {})
      })
      const transport = new StdioServerTransport(socket, socket, { maxBufferSize: 256 * 1024 })
      void server.connect(transport).then(() => socket.resume(), () => socket.destroy())
    }
    socket.on('readable', handshake)
  })
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(address, resolve)
  })
  const gateway: AgentToolGateway = {
    name: 'zhimo_reading', tools: grant.tools.map(tool => tool.name), command: process.execPath,
    args: [join(import.meta.dirname, import.meta.filename.endsWith('.ts') ? 'bridge.ts' : 'bridge.js')],
    channel: JSON.stringify([address, secret.toString('hex')]),
  }
  let closing: Promise<void> | undefined
  function close() {
    if (!closing) {
      revoked.abort()
      grant.signal.removeEventListener('abort', abort)
      if (listener.listening) listener.close()
      for (const socket of sockets) socket.destroy()
      closing = Promise.allSettled([...servers].map(server => server.close())).then(() => {})
      servers.clear()
    }
    return closing
  }
  function abort() { void close().catch(() => {}) }
  grant.signal.addEventListener('abort', abort, { once: true })
  if (grant.signal.aborted) {
    await close()
    grant.signal.throwIfAborted()
  }
  return { gateway, close }
}
