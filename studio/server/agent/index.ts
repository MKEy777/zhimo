import { randomUUID } from 'node:crypto'
import type { FastifyReply } from 'fastify'
import { z } from 'zod'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { AgentEvent, Message } from '../../shared/types.js'
import type { RegisterAgent } from '../contract.js'
import { answer, validateSelection } from './answer.js'
import { threadHistory } from './history.js'
import { modelSelection, modelSettings } from './model.js'
import { agentPreferences, turnContext } from './preferences.js'
import { AgentProblem } from './problem.js'
import { measureContext, nativeManager, openNativeSession, recordModel, saveNative } from './session.js'

const id = z.string().min(1).max(256)
const agentRequest = z.object({
  question: z.string().trim().min(1).max(6000),
  intent: z.enum(['ask', 'rewrite']),
  research: z.boolean().optional(),
  context: turnContext.optional(),
  selection: modelSelection.optional(),
  chapterId: id.optional(),
  threadId: id.optional(),
  passage: z.object({
    chapterId: id, blockId: id,
    from: z.number().int().nonnegative(), to: z.number().int().nonnegative(),
    text: z.string().min(1).max(12000),
  }).optional(),
})

function problem(error: unknown) {
  return error instanceof AgentProblem ? error : new AgentProblem(500, '知墨暂时无法完成操作，请重试。')
}

function replyProblem(reply: FastifyReply, error: unknown) {
  const { status, message } = problem(error)
  return reply.code(status).send({ error: message })
}

function clientSignal(reply: FastifyReply, shutdown: AbortSignal, timeout: number) {
  const disconnected = new AbortController()
  reply.raw.once('close', () => disconnected.abort())
  return { disconnected: disconnected.signal, signal: AbortSignal.any([disconnected.signal, shutdown, AbortSignal.timeout(timeout)]) }
}

export const registerAgent: RegisterAgent = async (app, { db, getBundle, dataDir, activeThreads }) => {
  const settings = modelSettings(db)
  const preferences = agentPreferences(db)
  const threads = threadHistory(db)
  const active = activeThreads ?? new Set<string>()
  const shutdown = new AbortController()
  app.addHook('preClose', async () => shutdown.abort())

  app.get('/api/agent/preferences', async (_request, reply) => {
    try { return preferences.info() } catch (error) { return replyProblem(reply, error) }
  })
  app.put('/api/agent/preferences', async (request, reply) => {
    try { return preferences.save(request.body) } catch (error) { return replyProblem(reply, error) }
  })

  app.get('/api/model', async (_request, reply) => {
    try { return settings.info() } catch (error) { return replyProblem(reply, error) }
  })
  app.put('/api/model', async (request, reply) => {
    try { return await settings.save(request.body) } catch (error) { return replyProblem(reply, error) }
  })
  app.get('/api/models', async (_request, reply) => {
    try { return settings.catalog() } catch (error) { return replyProblem(reply, error) }
  })
  app.put('/api/models', async (request, reply) => {
    try { return await settings.saveProfile(request.body) } catch (error) { return replyProblem(reply, error) }
  })
  app.get('/api/ocr', async (_request, reply) => {
    try { return settings.ocrInfo() } catch (error) { return replyProblem(reply, error) }
  })
  app.put('/api/ocr', async (request, reply) => {
    try { return await settings.saveOcr(request.body) } catch (error) { return replyProblem(reply, error) }
  })
  function registerTest(path: string, test: typeof settings.test) {
    app.post(path, async (request, reply) => {
      const { disconnected, signal } = clientSignal(reply, shutdown.signal, 20000)
      try {
        return await test(request.body, signal)
      } catch (error) {
        if (disconnected.aborted) return reply.hijack()
        if (signal.aborted) return replyProblem(reply, new AgentProblem(504, '连接模型服务超时，请检查接口后重试。'))
        return replyProblem(reply, error)
      }
    })
  }
  registerTest('/api/model/test', settings.test)
  registerTest('/api/models/test', settings.testProfile)
  registerTest('/api/ocr/test', settings.testOcr)

  type GroupRoute = { Params: { groupId: string } }
  function group(groupId: string) {
    const bundle = getBundle(groupId)
    if (!bundle || bundle.group.id !== groupId) throw new AgentProblem(404, '找不到当前书组，请返回书架重新打开。')
    return bundle
  }

  app.get<GroupRoute>('/api/groups/:groupId/threads', async (request, reply) => {
    try {
      group(request.params.groupId)
      return threads.list(request.params.groupId)
    } catch (error) {
      return replyProblem(reply, error)
    }
  })
  function lockThread(groupId: string, threadId: string) {
    threads.assertThread(groupId, threadId)
    const key = JSON.stringify([groupId, threadId])
    if (active.has(key)) throw new AgentProblem(409, '此会话正在处理，请等待或先停止。')
    active.add(key)
    return key
  }
  app.put<{ Params: { groupId: string; threadId: string } }>('/api/groups/:groupId/threads/:threadId/model', async (request, reply) => {
    const { groupId, threadId } = request.params
    let locked: string | undefined
    try {
      group(groupId)
      locked = lockThread(groupId, threadId)
      const input = modelSelection.safeParse(request.body).data
      if (!input) throw new AgentProblem(422, '请选择模型和思考等级。')
      const { profile, value } = settings.selection(input)
      const state = threads.native(groupId, threadId)
      let contextUsage
      if (state) {
        const manager = SessionManager.inMemory(dataDir, undefined, state.entries)
        recordModel(manager, `zhimo-${profile.id}`, profile.model, value)
        contextUsage = measureContext(manager, profile.contextWindow, value.profileId === state.selection.profileId ? state.contextUsage?.tokens : undefined)
        threads.saveNative(groupId, threadId, saveNative(manager, value, '', contextUsage))
      } else threads.select(groupId, threadId, value)
      return { ...value, contextUsage }
    } catch (error) { return replyProblem(reply, error) }
    finally { if (locked) active.delete(locked) }
  })
  app.post<{ Params: { groupId: string; threadId: string } }>('/api/groups/:groupId/threads/:threadId/compact', async (request, reply) => {
    const { groupId, threadId } = request.params
    const { signal, disconnected } = clientSignal(reply, shutdown.signal, 60000)
    let locked: string | undefined
    try {
      group(groupId)
      if (preferences.info().memory === 'off') throw new AgentProblem(409, '已在 Agent 设置中关闭会话历史。')
      locked = lockThread(groupId, threadId)
      const history = threads.context(groupId, threadId)
      if (history.turns.length < 2) throw new AgentProblem(409, '可压缩的旧问答不足。最近一轮会保留原文。')
      const { value } = settings.selection(threads.selection(groupId, threadId))
      const model = await settings.active(signal, value)
      const manager = nativeManager(dataDir, model, history, threads.native(groupId, threadId))
      const native = await openNativeSession({ directory: dataDir, connection: model, manager, selection: value, signal,
        systemPrompt: '你是知墨的精读助手。', automatic: false, manualCompaction: true })
      try {
        await native.session.compact('用中文总结精读会话。保留读者目标、术语、原著出处和待核实的问题。')
        signal.throwIfAborted()
        const contextUsage = measureContext(manager, model.model.contextWindow, native.session.getContextUsage()?.tokens)
        const state = saveNative(manager, value, model.key, contextUsage)
        threads.saveNative(groupId, threadId, state)
        return { ...state.compaction, contextUsage }
      } catch (error) {
        if (error instanceof Error && /nothing to compact|already compacted|too short/i.test(error.message)) {
          throw new AgentProblem(409, '当前没有可压缩的旧内容。')
        }
        throw model.failure()
      } finally { native.dispose() }
    } catch (error) {
      if (disconnected.aborted) return reply.hijack()
      if (signal.aborted) return replyProblem(reply, new AgentProblem(504, '压缩会话超时，原始记录已保留。'))
      return replyProblem(reply, error)
    } finally {
      if (locked) active.delete(locked)
    }
  })
  app.post<GroupRoute>('/api/groups/:groupId/agent', async (request, reply) => {
    const { groupId } = request.params
    const { signal, disconnected } = clientSignal(reply, shutdown.signal, 90000)
    let locked: string | undefined
    let streaming = false
    const send = (event: AgentEvent) => {
      if (!disconnected.aborted && !reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    try {
      const bundle = group(groupId)
      const input = agentRequest.safeParse(request.body).data
      if (!input) throw new AgentProblem(422, '请输入问题，并检查选区和会话。')
      validateSelection(bundle, input)
      if (input.threadId) locked = lockThread(groupId, input.threadId)
      const previous = input.threadId ? threads.selection(groupId, input.threadId) : undefined
      const { value } = settings.selection(input.selection ?? previous)
      const model = await settings.active(signal, value)
      signal.throwIfAborted()
      // Credential access is asynchronous. Recheck against the latest reader edits.
      const currentBundle = group(groupId)
      const { chapter, block } = validateSelection(currentBundle, input)
      const original = block?.text
      const prefs = preferences.forTurn(input.context)
      const legacyLimit = input.context && 'historyTurns' in input.context ? input.context.historyTurns : undefined
      const native = input.threadId ? threads.native(groupId, input.threadId) : undefined
      const fullHistory = input.threadId && !native ? threads.context(groupId, input.threadId) : { turns: [] }
      const historicalClient = input.threadId && legacyLimit !== undefined && prefs.memory !== 'off'
      const history = historicalClient ? threads.context(groupId, input.threadId!, legacyLimit)
        : prefs.memory === 'off' ? { turns: [] } : fullHistory
      const user: Message = { id: randomUUID(), role: 'user', text: input.question, passage: input.passage }
      const thread = threads.start(groupId, input.threadId, user, value)
      if (!locked) {
        locked = JSON.stringify([groupId, thread.id])
        active.add(locked)
      }
      reply.hijack()
      streaming = true
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value)
      }
      reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      reply.raw.setHeader('Cache-Control', 'no-store, no-transform')
      reply.raw.writeHead(200)
      send({ type: 'start', threadId: thread.id })
      const outcome = await answer({
        bundle: currentBundle, request: input, chapter, block, history, prefs, model, signal, send, native,
        directory: dataDir, selection: value, legacyHistory: historicalClient || prefs.memory === 'off' ? fullHistory : undefined,
      })
      signal.throwIfAborted()
      if (input.intent === 'rewrite' && original !== validateSelection(group(groupId), input).block?.text) {
        throw new AgentProblem(409, '段落内容已变化，请重新划选后再预览改写。')
      }
      threads.finish(groupId, thread.id, thread.turnId, outcome.message, outcome.native)
      send({ type: 'done', message: outcome.message, contextUsage: outcome.native.contextUsage })
    } catch (error) {
      if (!streaming && disconnected.aborted) return reply.hijack()
      const issue = signal.aborted ? new AgentProblem(504, '等待模型回复超时或服务已关闭，可以重试。') : problem(error)
      if (streaming) send({ type: 'error', error: issue.message })
      else return replyProblem(reply, issue)
    } finally {
      if (locked) active.delete(locked)
      if (streaming && !disconnected.aborted) reply.raw.end()
    }
  })
}
