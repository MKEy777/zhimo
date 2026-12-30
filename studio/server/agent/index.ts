import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { AgentEvent, Message } from '../../shared/types.js'
import type { AgentContext } from '../contract.js'
import type { AgentProvider } from './provider.js'
import { GroupMapCache } from '../reading-agent/map.js'
import { withTransaction } from '../annotations/schema.js'
import { formatArtifactForConcept } from '../workbench/artifacts.js'
import { previousTableSave } from '../reading-agent/selection.js'
import { createReadingSearchEngine } from '../reading-agent/search.js'
import { analyzeTurnIntents, MAX_SELECTION_PARTS, selectionSnapshot, selectionUnchanged, validateReadingSelection } from '../reading-agent/selection.js'
import { createPrivacyTracker, resolveTurnNotePermission } from '../reading-agent/privacy.js'
import { answer } from './answer.js'
import { threadHistory } from './history.js'
import { modelSelection, modelSettings } from './model.js'
import { agentPreferences, modelPreferences, turnContext } from './preferences.js'
import { AgentProblem } from './problem.js'
import { registerCodex } from './provider-routes.js'
import { measureContext, modelHistory, nativeManager, openNativeSession, recordModel, saveNative } from './session.js'

const id = z.string().min(1).max(256)
const passage = z.object({
  chapterId: id, blockId: id,
  from: z.number().int().nonnegative(), to: z.number().int().nonnegative(),
  text: z.string().min(1).max(12000),
})
const agentRequest = z.object({
  question: z.string().trim().min(1).max(6000),
  intent: z.enum(['ask', 'rewrite']),
  research: z.boolean().optional(),
  context: turnContext.optional(),
  selection: modelSelection.optional(),
  chapterId: id.optional(),
  threadId: id.optional(),
  passage: passage.optional(),
  range: z.object({ parts: z.array(passage).min(1).max(MAX_SELECTION_PARTS) }).optional(),
  requestId: z.uuid().optional(),
  noteIds: z.array(id).max(20).optional(),
  artifactIds: z.array(id).max(12).optional(),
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

export async function registerAgent(app: FastifyInstance, context: AgentContext, codex?: { provider: AgentProvider; root?: string }) {
  const { db, getBundle, dataDir, activeThreads, workbench, preview } = context
  const active = activeThreads ?? new Set<string>()
  const settings = modelSettings(db)
  const preferences = agentPreferences(db)
  const threads = threadHistory(db)
  const activeRequests = new Set<string>()
  const mapCache = new GroupMapCache()
  const searchEngine = workbench && preview ? createReadingSearchEngine() : undefined
  registerCodex(app, db, codex?.provider, {
    dataDir, root: codex?.root,
    groupTitle: id => getBundle(id)?.group.title, activeThreads: active,
    library: searchEngine && { ...context, mapCache, searchEngine,
      lookup: () => preferences.info().lookup },
  })
  const shutdown = new AbortController()
  app.addHook('preClose', async () => shutdown.abort())
  app.addHook('onClose', async () => searchEngine?.close())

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

  app.get<GroupRoute>('/api/groups/:groupId/map', async (request, reply) => {
    try { return mapCache.get(db, group(request.params.groupId)).map } catch (error) { return replyProblem(reply, error) }
  })

  app.get<GroupRoute>('/api/groups/:groupId/threads', async (request, reply) => {
    try {
      const { groupId } = request.params
      group(groupId)
      const list = threads.list(groupId)
      return workbench?.refreshActions?.(groupId, list) ?? list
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
        threads.saveNative(groupId, threadId, { ...saveNative(manager, value, '', contextUsage),
          isolated: state.isolated, preferenceContext: state.preferenceContext })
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
      const preferenceContext = workbench && searchEngine ? modelPreferences(workbench, groupId, true).key : undefined
      const history = modelHistory(threads.context(groupId, threadId), preferenceContext)
      if (history.turns.length < 2) throw new AgentProblem(409, '可压缩的旧问答不足。最近一轮会保留原文。')
      const { value } = settings.selection(threads.selection(groupId, threadId))
      const model = await settings.active(signal, value)
      const prior = threads.native(groupId, threadId)
      const usePrior = (!history.isolated || prior?.isolated) && prior?.preferenceContext === preferenceContext
      const manager = nativeManager(dataDir, model, history, usePrior ? prior : undefined)
      const native = await openNativeSession({ directory: dataDir, connection: model, manager, selection: value, signal,
        systemPrompt: '你是知墨的精读助手。', automatic: false, manualCompaction: true })
      try {
        await native.session.compact('用中文总结精读会话。保留读者目标、术语、原著出处和待核实的问题。')
        signal.throwIfAborted()
        const contextUsage = measureContext(manager, model.model.contextWindow, native.session.getContextUsage()?.tokens)
        const state = saveNative(manager, value, model.key, contextUsage)
        if (history.isolated || prior?.isolated) state.isolated = true
        state.preferenceContext = preferenceContext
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
    const input = agentRequest.safeParse(request.body).data
    const intents = input && analyzeTurnIntents(input)
    const structured = Boolean(searchEngine)
    const { signal, disconnected } = clientSignal(reply, shutdown.signal, structured && intents?.isComplexCombo ? 180000 : 90000)
    let locked: string | undefined
    let requestLock: string | undefined
    let streaming = false
    let thread: ReturnType<typeof threads.start> | undefined
    const messageId = randomUUID()
    const receipt: Message = { id: messageId, role: 'assistant', text: '' }
    const send = (event: AgentEvent) => {
      if (event.type === 'action') (receipt.actions ??= []).push(event.action)
      if (event.type === 'artifact') (receipt.artifacts ??= []).push(event.artifact)
      if (event.type === 'evidence') (receipt.evidence ??= []).push(event.evidence)
      if (event.type === 'rewrite_preview') receipt.preview = event.preview
      if (!disconnected.aborted && !reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    try {
      const bundle = group(groupId)
      if (!input || !intents) throw new AgentProblem(422, '请输入问题，并检查选区和会话。')
      const validate = (edition: typeof bundle) => validateReadingSelection(edition, input, { allowStructuredRewrite: structured })
      validate(bundle)
      if (input.threadId) locked = lockThread(groupId, input.threadId)
      const requestId = input.requestId ?? randomUUID()
      const requestKey = JSON.stringify([groupId, requestId])
      if (activeRequests.has(requestKey)) throw new AgentProblem(409, '此请求正在处理，请等待或先停止。')
      activeRequests.add(requestKey)
      requestLock = requestKey
      const previous = input.threadId ? threads.selection(groupId, input.threadId) : undefined
      const { value } = settings.selection(input.selection ?? previous)
      const model = await settings.active(signal, value)
      signal.throwIfAborted()
      // Credential access is asynchronous. Recheck against the latest reader edits.
      const currentBundle = group(groupId)
      const selection = validate(currentBundle)
      const original = selectionSnapshot(selection)
      const turnPrefs = preferences.forTurn(input.context)
      const prefs = workbench ? { ...turnPrefs, instructions: '' } : turnPrefs
      const scopedPreferences = workbench && searchEngine ? modelPreferences(workbench, groupId, input.context?.includePreferences !== false) : undefined
      const preferenceContext = scopedPreferences?.key
      const legacyLimit = input.context && 'historyTurns' in input.context ? input.context.historyTurns : undefined
      const native = input.threadId ? threads.native(groupId, input.threadId) : undefined
      const transcript = input.threadId ? threads.context(groupId, input.threadId) : { turns: [] }
      const fullHistory = modelHistory(transcript, preferenceContext)
      const historicalClient = input.threadId && legacyLimit !== undefined && prefs.memory !== 'off'
      const history = historicalClient ? modelHistory(threads.context(groupId, input.threadId!, legacyLimit), preferenceContext)
        : prefs.memory === 'off' ? { turns: [] } : fullHistory
      const user: Message = { id: randomUUID(), role: 'user', text: input.question, passage: input.passage, range: input.range }
      const notePermission = resolveTurnNotePermission({ db, groupId, savedPrefs: preferences.info(), context: input.context,
        explicitNoteRead: intents.explicitNoteRead, requestedNoteIds: input.noteIds })
      thread = threads.start(groupId, input.threadId, user, value)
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
      const save = input.intent === 'ask' && !input.noteIds?.length && !input.artifactIds?.length &&
        !input.range && !input.passage && previousTableSave(input.question, intents)
      if (workbench && save) {
        const previous = history.turns.at(-1)
        const tables = previous?.assistant.artifacts?.filter(item => item.content.kind === 'table')
        const table = prefs.lookup && previous && previous.id === transcript.turns.at(-1)?.id && tables?.length === 1 &&
          threads.canAttachArtifact(groupId, tables[0].id, preferenceContext) && workbench.artifact(groupId, tables[0].id)
        const replay = workbench.actions(groupId, requestId)
        const current = thread
        const saved = withTransaction(db, () => {
          const actions = [...replay]
          if (!actions.length && table && table.content.kind === 'table') {
            actions.push(workbench.change(groupId, requestId + ':1', {
              kind: 'create_note', body: '', artifactId: table.id,
            }))
            if (save.title) actions.push(workbench.change(groupId, requestId + ':2', {
              kind: 'save_concept', title: save.title, definition: formatArtifactForConcept(currentBundle, table),
              artifactId: table.id, citations: table.citations,
            }))
          }
          const text = !actions.length ? '未找到上一轮唯一可用的表格。请打开目标表格，选择保存方式。'
            : replay.length ? '这次请求已有记录，请查看操作回执。'
            : actions.every(action => action.status === 'applied')
              ? save.title ? '已将上一轮表格存为普通笔记，并用表格内容建立了补充概念卡。' : '已将上一轮表格存为普通笔记。'
              : '请查看各项操作回执。'
          const message: Message = { id: messageId, role: 'assistant', text, actions }
          threads.finishReceiptOnly(groupId, current.id, current.turnId, message)
          return message
        })
        // Nested writes deliberately defer the in-memory view until the outer commit.
        if (saved.actions?.some(action => action.status === 'applied' && action.target?.kind === 'concept')) {
          workbench.install(currentBundle)
        }
        for (const action of saved.actions ?? []) send({ type: 'action', action })
        send({ type: 'done', message: saved })
        return
      }
      const outcome = await answer({
        bundle: currentBundle, request: input, readingSelection: selection, history, prefs, model, signal, send,
        native: (!fullHistory.isolated || native?.isolated) && native?.preferenceContext === preferenceContext ? native : undefined,
        messageId,
        p6: workbench && preview && searchEngine ? {
          db, workbench, preview, searchEngine, mapCache, getBundle, requestId, threadId: thread.id, intents, notePermission,
          privacyTracker: createPrivacyTracker([...notePermission.attachedIds]),
          includeMap: input.context?.includeMap,
          includePosition: input.context?.includePosition !== false,
          includePreferences: input.context?.includePreferences !== false,
          scopedPreferences: scopedPreferences!,
          lookupEnabled: () => preferences.info().lookup,
          canAttachArtifact: id => threads.canAttachArtifact(groupId, id, preferenceContext),
        } : undefined,
        directory: dataDir, selection: value, legacyHistory: historicalClient || prefs.memory === 'off' ? fullHistory : undefined,
      })
      signal.throwIfAborted()
      if (input.intent === 'rewrite' && !structured && !selectionUnchanged(group(groupId), selection, original)) {
        throw new AgentProblem(409, '段落内容已变化，请重新划选后再预览改写。')
      }
      threads.finish(groupId, thread.id, thread.turnId, outcome.message, outcome.native, outcome.isolated, outcome.preferenceContext)
      send({ type: 'done', message: outcome.message, contextUsage: outcome.native.contextUsage })
    } catch (error) {
      if (!streaming && disconnected.aborted) return reply.hijack()
      const issue = signal.aborted ? new AgentProblem(504, '等待模型回复超时或服务已关闭，可以重试。') : problem(error)
      if (streaming && thread && (receipt.actions?.length || receipt.artifacts?.length || receipt.preview)) {
        receipt.text = issue.message
        threads.finishReceiptOnly(groupId, thread.id, thread.turnId, receipt)
        send({ type: 'done', message: receipt })
      } else if (streaming) send({ type: 'error', error: issue.message })
      else return replyProblem(reply, issue)
    } finally {
      if (locked) active.delete(locked)
      if (requestLock) activeRequests.delete(requestLock)
      if (streaming && !disconnected.aborted) reply.raw.end()
    }
  })
}
