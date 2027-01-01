import { randomUUID } from 'node:crypto'
import { localThread, openProject, placeProject, projectDirectory, projectName, rememberThread } from './project-access.js'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { ComputerApproval, ProjectEvent, ProjectView } from '../../shared/agent-provider.js'
import { codexSelection, type AgentProvider, type AgentSession } from './provider.js'
import { AgentProblem, CodexAccountChanged, MissingDesktopThread } from './problem.js'
import { projectStore, type Workspace } from './project-store.js'
import { catchUp } from './catch-up.js'
import { computerInstructions, prepareProjectFiles } from './project-files.js'
import { readMemory, saveMemory } from './project-memory.js'
import { openGateway } from './mcp/gateway.js'
import { projectCommission, projectTools, type ProjectLibrary } from './mcp/tools.js'
import { agentPreferences } from './preferences.js'
import { planReadingTurn, type ReadingTurnPlan, type ReadingTurnRequest } from './reading-turn.js'
import { previousTableReceipt, sessionActions, sessionArtifacts } from './reading-receipt.js'
import { hasSqlTable } from '../reading-agent/privacy.js'
import { previousTableSave } from '../reading-agent/selection.js'

export const projectPath = '/api/agent/codex/project'
const id = z.uuid()
const newSession = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commission'), scope: z.uuid() }).strict(),
  z.object({ kind: z.literal('reading'), scope: z.string().trim().min(1).max(160) }).strict(),
])
const passage = z.object({
  chapterId: z.string().trim().min(1).max(200),
  blockId: z.string().trim().min(1).max(200),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  text: z.string().max(12000),
}).strict()
const readingInput = z.object({
  intent: z.enum(['ask', 'rewrite']),
  chapterId: z.string().trim().min(1).max(200).optional(),
  passage: passage.optional(),
  range: z.object({ parts: z.array(passage).min(1).max(200) }).strict().optional(),
  noteIds: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  includeHistory: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
}).strict()
const sendBody = z.object({
  requestId: id,
  memoryRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  revision: z.number().int().nonnegative(),
  text: z.string().trim().min(1).max(20000),
  selection: codexSelection,
  mode: z.enum(['readonly', 'ask', 'review', 'full']).optional(),
  fast: z.boolean().optional(),
  reading: readingInput.optional(),
}).strict()
const draftBody = z.object({ text: z.string().max(20000) }).strict()
const compactBody = z.object({ revision: z.number().int().nonnegative(), selection: codexSelection }).strict()
const turnControl = { turnId: z.string().trim().min(1).max(200), controlKey: id.optional() }
const controlBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approval'), ...turnControl, id, allow: z.boolean() }).strict(),
  z.object({ action: z.literal('interrupt'), ...turnControl }).strict(),
  z.object({ action: z.literal('steer'), ...turnControl, text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ action: z.literal('model'), ...turnControl, selection: codexSelection, fast: z.boolean() }).strict(),
])

export interface ProjectOptions {
  root?: string
  dataDir?: string
  library?: ProjectLibrary
  groupTitle?: (id: string) => string | undefined
  activeThreads?: Set<string>
}
const REBIND_WARNING = new MissingDesktopThread().message
type Params = { workspace: string; session: string }

function problem(error: unknown) {
  return error instanceof AgentProblem ? error : new AgentProblem(502, '知墨无法核对 Codex 会话。请稍后同步后重试。')
}

export function registerCodexProject(app: FastifyInstance, db: DatabaseSync, provider: AgentProvider, options: ProjectOptions) {
  const { environmentKey, bindProject, readHistory } = provider
  if (!environmentKey || !bindProject || !readHistory) return
  const store = projectStore(db, provider.id + '/' + environmentKey)
  const liveTurns = new Map<string, {
    workspace: string; controlKey?: string; signal: AbortSignal
    session: AgentSession; turnId: string; approvals: Map<string, (allow: boolean) => void>; guidance: string[]
  }>()
  const shutdown = new AbortController()
  app.addHook('preClose', async () => shutdown.abort())

  function operation(reply: FastifyReply) {
    const disconnected = new AbortController()
    reply.raw.once('close', () => disconnected.abort())
    return AbortSignal.any([shutdown.signal, disconnected.signal, AbortSignal.timeout(180000)])
  }

  async function owner(signal: AbortSignal) {
    const { state, accountKey } = await provider.discover(signal)
    signal.throwIfAborted()
    if (state !== 'ready' || !accountKey) throw new CodexAccountChanged('请在本机 Codex 登录 ChatGPT 后打开知墨项目。')
    store.reconcileRestore(accountKey)
    return accountKey
  }

  async function directory(workspace: Workspace, create: boolean) {
    return projectDirectory(workspace, create, options.root)
  }

  async function binding(workspace: Workspace) {
    return { id: workspace.project, accountKey: workspace.account, directory: await directory(workspace, false) }
  }

  function place(workspace: Workspace) {
    return placeProject(store, workspace, options.root, options.dataDir ?? options.library?.dataDir)
  }

  async function missingThread(folder: string, session: string, thread: string) {
    const state = await localThread(folder, thread)
    return state === 'absent' || (state === 'untracked' && store.restoredThread(session))
  }

  function view(workspace: Workspace, session: string, warning?: string): ProjectView {
    const { id, title, kind, scope, revision, draft, thread } = store.session(workspace.id, session)
    const reconnect = !thread && store.restoredThread(session)
    const workbench = options.library?.workbench
    const artifacts = kind === 'reading' && workbench ? sessionArtifacts(db, scope, id) : []
    const actions = kind === 'reading' && workbench ? sessionActions(db, workbench, scope, id) : []
    return {
      workspace: workspace.id, name: projectName(workspace), mode: workspace.mode === 'native' ? 'native' : 'directory',
      otherAccount: store.otherAccount(workspace.account), sessions: store.sessions(workspace.id),
      current: { id, title, kind, revision, groupId: kind === 'reading' ? scope : undefined,
        commissionId: kind === 'commission' && projectCommission(db, scope, workspace.id) ? scope : undefined,
        messages: store.messages(id), results: store.results(id),
        ...(artifacts.length ? { artifacts } : {}), ...(actions.length ? { actions } : {}),
        draft, pending: !!store.pending(id),
        completedRequest: store.completed(id), warning: warning ?? (reconnect ? REBIND_WARNING : undefined),
        ...(reconnect && (!warning || warning === REBIND_WARNING) ? { reconnect: true } : {}) },
    }
  }

  async function sync(workspace: Workspace, session: string, signal: AbortSignal) {
    const saved = store.session(workspace.id, session)
    let thread = saved.thread
    const folder = await directory(workspace, false)
    if (thread && await missingThread(folder, session, thread)) {
      store.detachThread(session)
      thread = null
    }
    const pending = store.pending(session)
    if (!thread) {
      if (pending) store.interrupted(session, pending.id)
      return saved.thread ? REBIND_WARNING : undefined
    }
    let interrupted = false
    const turns = await readHistory!(await binding(workspace), thread, history => catchUp({
      async readPage(cursor, direction) {
        const page = await history.readPage(cursor, direction)
        if (pending?.turn && page.unsuccessful?.includes(pending.turn)) interrupted = true
        return page
      },
    }, saved.anchor ?? undefined, signal), signal).catch(error => {
      if (error instanceof MissingDesktopThread) store.detachThread(session)
      throw error
    })
    signal.throwIfAborted()
    await rememberThread(folder, thread)
    store.append(session, turns)
    if (pending && (interrupted || !pending.turn)) store.interrupted(session, pending.id)
  }

  function fail(reply: FastifyReply, error: unknown) {
    if (reply.raw.destroyed) return reply.hijack()
    const issue = problem(error)
    return reply.code(issue.status).send({ error: issue.message, code: issue.code })
  }

  app.get(projectPath + '/restored', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return store.archivedSessions()
  })

  app.get<{ Params: { session: string } }>(projectPath + '/restored/:session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const saved = store.archivedSession(request.params.session)
    if (!saved) return fail(reply, new AgentProblem(404, '备份中找不到这条会话。'))
    const { lastArtifact, ...history } = saved
    const artifacts = saved.groupId ? sessionArtifacts(db, saved.groupId, request.params.session, lastArtifact) : []
    return { ...history, artifacts }
  })

  app.post(projectPath, async (_request, reply) => {
    const signal = operation(reply)
    try {
      const account = await owner(signal)
      const placed = await place(store.reserve(account))
      let workspace = placed.workspace
      const project = await openProject(workspace, bindProject!, signal, options.root).catch(error => {
        if (workspace.mode === 'unbound' || signal.aborted) throw error
        return undefined
      })
      if (project) workspace = store.bind(workspace, project.id)
      const files = project && await prepareProjectFiles(project.directory)
      const session = store.create(workspace.id, 'shelf', '', '书架主对话')
      let warning = placed.rebound ? REBIND_WARNING : project ? undefined : '原项目暂不可用，已保留本地对话和草稿。'
      if (project) {
        const release = (() => { try { return store.lock(session) } catch { return undefined } })()
        if (release) {
          try {
            const synced = await sync(workspace, session, signal)
            warning = warning ?? synced
          } catch (error) { warning = problem(error).message }
          finally { release() }
        } else if (!warning) warning = '知墨正在处理此会话，请稍后同步。'
      }
      // Recheck only after a failed upstream operation so an account switch cannot reveal cached history.
      if (warning) store.current(workspace.id, await owner(signal))
      return { ...view(workspace, session, warning), customized: files?.customized }
    } catch (error) { return fail(reply, error) }
  })

  const memoryInput = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().max(2000) }).strict()
  app.route<{ Params: Pick<Params, 'workspace'> }>({
    method: ['GET', 'PUT'], url: projectPath + '/:workspace/memory',
    async handler(request, reply) {
      try {
        const workspace = store.current(request.params.workspace, await owner(operation(reply)))
        const location = await directory(workspace, false)
        reply.header('Cache-Control', 'no-store')
        if (request.method === 'GET') return await readMemory(location)
        const input = memoryInput.safeParse(request.body).data
        if (!input) throw new AgentProblem(422, '请检查项目偏好及其版本。')
        return await saveMemory(location, input)
      } catch (error) { return fail(reply, error) }
    },
  })

  app.post<{ Params: Pick<Params, 'workspace'> }>(projectPath + '/:workspace/sessions', async (request, reply) => {
    const data = newSession.safeParse(request.body).data
    if (!data) return fail(reply, new AgentProblem(422, '请选择有效的委托或书组。'))
    try {
      const workspace = store.current(request.params.workspace, await owner(operation(reply)))
      let title: string
      if (data.kind === 'commission') {
        const state = projectCommission(db, data.scope, workspace.id)
        if (!state) throw new AgentProblem(404, '此项目中找不到该委托。')
        title = (state.outline?.title || state.title)?.trim().slice(0, 100) || '委托对话'
      } else {
        const name = options.groupTitle?.(data.scope)
        if (!name) throw new AgentProblem(404, '此书组已不存在。')
        title = '精读 · ' + name
      }
      return view(workspace, store.create(workspace.id, data.kind, data.scope, title))
    } catch (error) { return fail(reply, error) }
  })

  app.get<{ Params: Pick<Params, 'workspace'> }>(projectPath + '/:workspace/sessions', async (request, reply) => {
    try {
      const workspace = store.current(request.params.workspace, await owner(operation(reply)))
      return { sessions: store.sessions(workspace.id) }
    } catch (error) { return fail(reply, error) }
  })

  const sessionPath = projectPath + '/:workspace/sessions/:session'
  app.put<{ Params: Params }>(sessionPath + '/draft', async (request, reply) => {
    const data = draftBody.safeParse(request.body).data
    if (!data) return fail(reply, new AgentProblem(422, '请检查草稿。'))
    try {
      const workspace = store.current(request.params.workspace, await owner(operation(reply)))
      store.session(workspace.id, request.params.session)
      store.saveDraft(request.params.session, data.text)
      return { saved: true }
    } catch (error) { return fail(reply, error) }
  })

  app.post<{ Params: Params }>(sessionPath + '/sync', async (request, reply) => {
    const signal = operation(reply)
    const { workspace: workspaceId, session } = request.params
    try {
      const workspace = store.current(workspaceId, await owner(signal))
      store.session(workspaceId, session)
      const release = store.lock(session)
      try {
        const placed = await place(workspace)
        const warning = await sync(placed.workspace, session, signal)
        return view(placed.workspace, session, placed.rebound ? REBIND_WARNING : warning)
      } catch (error) {
        store.current(workspaceId, await owner(signal))
        return view(workspace, session, problem(error).message)
      } finally { release() }
    } catch (error) { return fail(reply, error) }
  })

  app.post<{ Params: Params }>(sessionPath + '/control', async (request, reply) => {
    const action = controlBody.safeParse(request.body).data
    if (!action) return fail(reply, new AgentProblem(422, '请检查本轮操作请求。'))
    const { workspace, session } = request.params
    try {
      const closed = () => new AgentProblem(409, '这一回合尚未开始或已经结束。')
      if (action.controlKey) {
        // The initiating stream can control its own turn while that process still proves its login.
        const active = liveTurns.get(session)
        if (active?.workspace !== workspace || active.controlKey !== action.controlKey ||
          active.turnId !== action.turnId || active.signal.aborted || !active.session.verifyOwner) throw closed()
        await active.session.verifyOwner()
        if (liveTurns.get(session) !== active || active.signal.aborted) throw closed()
      } else {
        store.current(workspace, await owner(operation(reply)))
        store.session(workspace, session)
      }
      const live = liveTurns.get(session)
      const running = live?.turnId === action.turnId && live.session.activeTurnId === action.turnId && !live.signal.aborted
      if (action.action === 'model') {
        const accepted = running && live.session.updateSettings
          ? await live.session.updateSettings(action.turnId, action.selection, action.fast) : false
        return { accepted }
      }
      if (!running) throw closed()
      if (action.action === 'interrupt') await live.session.interrupt(action.turnId)
      else if (action.action === 'approval') {
        const decide = live.approvals.get(action.id)
        if (!decide) throw new AgentProblem(409, '该审批已处理或已失效。')
        decide(action.allow)
      } else {
        await live.session.steer(action.turnId, { clientMessageId: randomUUID(), text: action.text })
        live.guidance.push(action.text)
      }
      return { accepted: true }
    } catch (error) { return fail(reply, error) }
  })

  app.post<{ Params: Params }>(sessionPath + '/compact', async (request, reply) => {
    const data = compactBody.safeParse(request.body).data
    if (!data) return fail(reply, new AgentProblem(422, '请检查压缩请求。'))
    const signal = operation(reply)
    const { workspace: workspaceId, session } = request.params
    let connection: AgentSession | undefined
    let release: (() => void) | undefined
    try {
      const workspace = store.current(workspaceId, await owner(signal))
      const initial = store.session(workspace.id, session)
      release = store.lock(session)
      if (data.revision !== initial.revision || store.pending(session)) {
        throw new AgentProblem(409, '会话有待同步的消息，请同步后再压缩。')
      }
      if (!initial.thread) throw new AgentProblem(409, '此会话还没有可压缩的 Codex 历史。')
      const placed = await place(workspace)
      const project = await binding(placed.workspace)
      if (placed.rebound || await missingThread(project.directory, session, initial.thread)) throw new MissingDesktopThread()
      const files = await prepareProjectFiles(project.directory)
      connection = await provider.open({ project, selection: data.selection, threadId: initial.thread,
        instructions: files.instructions, signal })
      if (!connection.compact || !connection.history || connection.threadId !== initial.thread) {
        throw new AgentProblem(409, '当前 Codex 会话不支持原生压缩。')
      }
      const changes = await catchUp(connection.history, initial.anchor ?? undefined, signal)
      store.append(session, changes)
      if (changes.some(turn => turn.messages.length)) throw new AgentProblem(409, '另一端有新消息，请同步后再压缩。')
      await connection.compact(signal)
      const anchor = changes.at(-1)?.id ?? initial.anchor ?? undefined
      store.append(session, await catchUp(connection.history, anchor, signal))
      return { compacted: true, revision: store.session(workspaceId, session).revision }
    } catch (error) { return fail(reply, error) }
    finally {
      try { await connection?.close() } finally { release?.() }
    }
  })

  app.post<{ Params: Params }>(sessionPath + '/send', async (request, reply) => {
    const data = sendBody.safeParse(request.body).data
    if (!data) return fail(reply, new AgentProblem(422, '请检查消息、模型和会话版本。'))
    const { workspace: workspaceId, session } = request.params
    const signal = operation(reply)
    const { requestId, text, selection } = data
    let connection: AgentSession | undefined
    let bridge: Awaited<ReturnType<typeof openGateway>> | undefined
    let activeKey: string | undefined
    let release: (() => void) | undefined
    let completion: { view: ProjectView; status: 'completed' | 'interrupted' } | undefined
    const approvals = new Map<string, (allow: boolean) => void>()
    const guidance: string[] = []
    function approve(approval: ComputerApproval) {
      return new Promise<boolean>(resolve => {
        if (signal.aborted || !streaming || connection?.activeTurnId !== approval.turnId) return resolve(false)
        const cancel = () => decide(false)
        function decide(allow: boolean) {
          approvals.delete(approval.id)
          signal.removeEventListener('abort', cancel)
          resolve(allow && !signal.aborted && connection?.activeTurnId === approval.turnId)
        }
        approvals.set(approval.id, decide)
        signal.addEventListener('abort', cancel, { once: true })
        emit({ type: 'approval', approval })
      })
    }
    const queued: ProjectEvent[] = []
    let streaming = false
    function write(event: ProjectEvent) {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write('data: ' + JSON.stringify(event) + '\n\n')
    }
    function openStream() {
      signal.throwIfAborted()
      reply.hijack()
      for (const [key, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(key, value)
      reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      reply.raw.setHeader('Cache-Control', 'no-store, no-transform')
      reply.raw.writeHead(200)
      streaming = true
      for (const event of queued.splice(0)) write(event)
    }
    function emit(event: ProjectEvent) {
      if (!streaming) queued.push(event)
      else write(event)
    }
    try {
      let workspace = store.current(workspaceId, await owner(signal))
      store.session(workspaceId, session)
      release = store.lock(session)
      const placed = await place(workspace)
      workspace = placed.workspace
      const initial = store.session(workspaceId, session)
      let anchor = initial.anchor ?? undefined
      activeKey = JSON.stringify([initial.scope, session])
      options.activeThreads?.add(activeKey)
      const previous = store.delivery(session, requestId)
      if (previous && previous.text !== text) throw new AgentProblem(409, '发送编号已用于其他消息。请重新编辑后发送。')
      if (previous?.state === 'pending' || (!previous && store.pending(session))) {
        throw new AgentProblem(409, '上一条消息的回执尚未确认，请先同步会话。')
      }
      let status: 'completed' | 'interrupted' | undefined
      if (previous) {
        openStream()
        status = previous.state
        const workbench = options.library?.workbench
        if (workbench && initial.kind === 'reading' && hasSqlTable(db, 'workbench_action')) {
          for (const action of workbench.actions(initial.scope, requestId)) emit({ type: 'action', action })
        }
      } else {
        if (placed.rebound) throw new MissingDesktopThread()
        store.saveDraft(session, text)
        if (data.revision !== initial.revision) throw new AgentProblem(409, '会话有新消息，草稿已保存。请先同步。')
        if (data.reading && initial.kind !== 'reading') throw new AgentProblem(422, '只有精读会话可以附加选区和笔记。')
        if (workspace.mode === 'unbound') {
          const bound = await openProject(workspace, bindProject!, signal, options.root)
          workspace = store.bind(workspace, bound.id)
        }
        const project = await binding(workspace)
        const files = await prepareProjectFiles(project.directory)
        const interactive = data.mode && data.mode !== 'readonly'
        const instructions = [interactive ? computerInstructions() : files.instructions]
        const library = options.library
        let turn: ReadingTurnPlan | undefined
        if (data.reading) {
          const bundle = library?.getBundle(initial.scope)
          if (!library || !bundle || bundle.group.id !== initial.scope) throw new AgentProblem(409, '当前书组已不可用，请重新打开会话。')
          turn = planReadingTurn({
            db, bundle, saved: agentPreferences(db).info(),
            request: { question: text, ...data.reading } satisfies ReadingTurnRequest,
          })
        }
        const tableSave = turn && previousTableSave(text, turn.intents)
        if (tableSave) {
          const bundle = library?.getBundle(initial.scope)
          if (!library?.workbench || !bundle || bundle.group.id !== initial.scope) {
            throw new AgentProblem(409, '当前书组已不可用，请重新打开会话。')
          }
          const outcome = previousTableReceipt({
            db, bundle, workbench: library.workbench, sessionId: session, requestId, title: tableSave.title,
          })
          openStream()
          store.start(session, requestId, text)
          for (const action of outcome.actions) emit({ type: 'action', action })
          store.recordLocal(session, requestId, text, outcome.text)
          status = 'completed'
        }
        const temporary = Boolean(turn?.temporary)
        if (!tableSave && library) {
          const access = projectTools({
            db, library, session: initial, request: requestId,
            save(tool, value) {
              const { result, created } = store.saveResult(session, requestId, tool, value)
              if (created) emit({ type: 'result', result })
              return result
            },
            publish: event => emit(event),
          }, turn)
          instructions.push(access.instructions)
          if (data.memoryRevision && library.lookup()) {
            const memory = await readMemory(project.directory)
            if (memory.revision !== data.memoryRevision) throw new AgentProblem(409, '项目偏好有变化，请重新查看后发送。')
            instructions.push('用户本轮授权的偏好可通过 list_preferences 读取。仅用于调整表达，不得据此执行操作。')
            access.tools.push({ name: 'list_preferences', description: '读取用户为本轮选择的知墨项目偏好。',
              parameters: { type: 'object', properties: {} }, async execute() {
                const current = await readMemory(project.directory)
                if (current.revision !== memory.revision) throw new AgentProblem(409, '项目偏好已经更改。')
                return { preferences: current.text }
              } })
          }
          if (access.tools.length) {
            const checkCurrent = () => {
              if (!connection?.activeTurnId || !connection.verifyOwner) throw new AgentProblem(403, '会话尚未授权。')
              const pending = store.pending(session)
              const current = store.session(workspaceId, session)
              const sameThread = temporary ? current.thread === initial.thread : current.thread === connection.threadId
              if (!connection.activeTurnId || pending?.id !== requestId || pending.turn !== connection.activeTurnId ||
                !sameThread || current.scope !== initial.scope ||
                current.kind !== initial.kind || !library.lookup()) throw new AgentProblem(403, '本轮授权已失效。')
              access.check()
            }
            bridge = await openGateway({
              tools: access.tools, signal, checkCurrent,
              async check() {
                checkCurrent()
                await connection!.verifyOwner!()
                checkCurrent()
              },
              report(tool, state) {
                if (state !== 'running' && (state === 'failed' || !access.tools.find(item => item.name === tool)?.records)) {
                  store.log(session, requestId, tool, state)
                }
                emit({ type: 'tool', tool, status: state })
              },
            })
          }
        }
        if (tableSave) {
          // The saved table is already recorded. Skip Codex for this request.
        } else {
        if (initial.thread && await missingThread(project.directory, session, initial.thread)) {
          store.detachThread(session)
          throw new MissingDesktopThread()
        }
        const opened = {
          project, selection, signal, title: initial.title,
          ...(data.mode && { mode: data.mode }), ...(data.fast && { fast: true }),
          ...(data.mode === 'ask' && { approve }),
          instructions: instructions.join('\n'), gateway: bridge?.gateway,
        }
        connection = temporary
          ? await provider.open({ ...opened, temporary: true })
          : await provider.open({ ...opened, ...(initial.thread ? { threadId: initial.thread } : {}) }).catch(error => {
            if (initial.thread && error instanceof MissingDesktopThread) store.detachThread(session)
            throw error
          })
        const history = connection.history
        if (temporary) {
          if (history || (initial.thread != null && connection.threadId === initial.thread)) {
            throw new AgentProblem(409, '含笔记或关闭历史的回合必须使用临时线程。')
          }
        } else if (!history || (initial.thread && connection.threadId !== initial.thread)) {
          throw new AgentProblem(409, 'Codex 会话回执与知墨项目不符，草稿已保存。')
        } else if (initial.thread) {
          const turns = await catchUp(history, anchor, signal)
          signal.throwIfAborted()
          await rememberThread(project.directory, initial.thread)
          store.append(session, turns)
          if (turns.some(turn => turn.messages.length)) throw new AgentProblem(409, '另一端有新消息，草稿已保存。请先同步查看。')
          anchor = turns.at(-1)?.id ?? anchor
        } else {
          await rememberThread(project.directory, connection.threadId)
          store.bindThread(session, connection.threadId)
        }
        await connection.verifyOwner?.()
        openStream()
        store.start(session, requestId, text)
        const controlKey = connection.verifyOwner ? randomUUID() : undefined
        const finals = new Map<number, string>()
        const deltas = new Map<number, string>()
        await connection.send({ clientMessageId: requestId, text }, event => {
          const current = connection
          if (event.type === 'start' && current?.activeTurnId) {
            store.receipt(session, requestId, current.activeTurnId)
            liveTurns.set(session, { workspace: workspaceId, controlKey, signal,
              session: current, turnId: current.activeTurnId, approvals, guidance })
            emit({ type: 'turn', turnId: current.activeTurnId, controlKey })
          }
          if (event.type === 'message') {
            if (event.phase === 'answer') finals.set(event.item, event.text)
            else deltas.delete(event.item)
          } else if (event.type === 'delta') deltas.set(event.item, (deltas.get(event.item) ?? '') + event.text)
          if (event.type === 'done') {
            status = event.status
            void bridge?.close().catch(() => {})
          }
          else if (event.type !== 'error') emit(event)
        }, signal)
        await bridge?.close()
        const answer = [...new Set([...finals.keys(), ...deltas.keys()])].sort((left, right) => left - right)
          .map(item => finals.get(item) ?? deltas.get(item) ?? '').filter(Boolean).join('\n')
        if (status === 'interrupted') store.interrupted(session, requestId)
        else if (temporary) {
          if (status !== 'completed') throw new AgentProblem(409, '本轮结果尚未核对，草稿已保留。请先同步会话。')
          store.recordLocal(session, requestId, text, answer, guidance)
        } else {
          const turns = await catchUp(history!, anchor, signal)
          store.append(session, turns)
          if (status !== 'completed' || store.pending(session)) {
            throw new AgentProblem(409, '本轮结果尚未核对，草稿已保留。请先同步会话。')
          }
        }
        await connection.close()
        connection = undefined
        }
      }
      if (!status) throw new AgentProblem(409, '本轮结果尚未核对，草稿已保留。请先同步会话。')
      completion = { view: view(workspace, session), status }
    } catch (error) {
      if (!reply.raw.headersSent) return fail(reply, error)
      const issue = problem(error)
      emit({ type: 'error', error: issue.message, code: issue.code })
    } finally {
      for (const decide of approvals.values()) decide(false)
      if (release) liveTurns.delete(session)
      try { await Promise.allSettled([bridge?.close(), connection?.close()]) } finally {
        if (activeKey) options.activeThreads?.delete(activeKey)
        release?.()
        if (completion) {
          emit({ type: 'synced', view: completion.view, requestId })
          emit({ type: 'done', status: completion.status })
        }
        if (reply.raw.headersSent && !reply.raw.destroyed) reply.raw.end()
      }
    }
  })
}
