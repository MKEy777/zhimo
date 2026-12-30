import type { AgentEvent, AgentRequest, ModelInfo } from '../shared/types'
import { bindLibrary, identifyLibrary } from './library'

export const groupApi = (id: string) => `/api/groups/${encodeURIComponent(id)}`
export const messageOf = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。'
export function configured(model?: ModelInfo) {
  if (!model?.baseUrl || !model.model) return false
  if (model.hasKey) return true
  try {
    const host = new URL(model.baseUrl).hostname
    return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
  } catch { return false }
}

export async function request(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  headers.set('X-Zhimo', 'studio')
  if (path !== '/api/health') bindLibrary(headers)
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' })
  identifyLibrary(response)
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(body?.error || `知墨服务暂时无法完成此操作（${response.status}）。`)
  }
  return response
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await request(path, options)
  return response.json() as Promise<T>
}

export function change<T>(path: string, method: 'POST' | 'PUT' | 'PATCH', data: unknown, options: RequestInit = {}) {
  return api<T>(path, { ...options, method, body: JSON.stringify(data) })
}

export async function streamAgent(id: string, input: AgentRequest, signal: AbortSignal, receive: (event: AgentEvent) => void) {
  return streamEvents(`${groupApi(id)}/agent`, input, signal, receive)
}

export async function streamEvents<T extends { type: string; error?: string }>(
  path: string, input: unknown, signal: AbortSignal, receive: (event: T) => void,
) {
  const response = await request(path, {
    method: 'POST', body: JSON.stringify(input), signal, headers: { Accept: 'text/event-stream' },
  })
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('未能接收模型的流式回复。')
  }
  let buffer = ''
  let finished = false
  const dispatch = (frame: string) => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data) return
    const event = JSON.parse(data) as T
    if (event.type === 'error') throw new Error(event.error)
    receive(event)
    if (event.type === 'done') finished = true
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    while (!finished) {
      const part = await reader.read()
      if (part.done) break
      buffer += part.value
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) dispatch(frame)
    }
    if (!finished && buffer.trim()) dispatch(buffer)
    if (!finished) throw new Error('回复中途断开，可以重新发送。')
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
