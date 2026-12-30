import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { codexTrialModel, type AgentEvent } from '../../shared/agent-provider.js'
import { sampleBundle } from '../sample.js'
import { createCodexProvider, validateSelection } from './codex/index.js'
import { AgentProblem } from './problem.js'
import { codexSelection, type AgentProvider, type AgentSession } from './provider.js'
import { registerCodexProject, type ProjectOptions } from './project-routes.js'

const text = z.string().trim().min(1).max(1000)
const trial = z.object({ requestId: z.uuid(), selection: codexSelection, question: text }).strict()
const control = z.discriminatedUnion('action', [
  z.object({ action: z.literal('interrupt') }).strict(),
  z.object({ action: z.literal('steer'), text }).strict(),
])

function issue(error: unknown) {
  return error instanceof AgentProblem ? error : new AgentProblem(502, '连接本机 Codex 失败，请重新检测。')
}

function fail(reply: FastifyReply, error: unknown) {
  const problem = issue(error)
  return reply.code(problem.status).send({ error: problem.message })
}

function trialPrompt(question: string) {
  const { help, ask } = sampleBundle().group.citations
  return ['《劝学》' + help.quote, '《师说》' + ask.quote, question].join('\n')
}

export function registerCodex(app: FastifyInstance, db: DatabaseSync, provider: AgentProvider = createCodexProvider(),
  projects: ProjectOptions = {}) {
  registerCodexProject(app, db, provider, projects)
  db.exec('CREATE TABLE IF NOT EXISTS agent_codex_selection (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL)')
  const read = db.prepare('SELECT value FROM agent_codex_selection WHERE singleton = 1')
  const save = db.prepare('INSERT OR REPLACE INTO agent_codex_selection VALUES (1, ?)')
  const shutdown = new AbortController()
  const recent = new Set<string>()
  let active: { id: string; session?: AgentSession } | undefined
  app.addHook('preClose', async () => shutdown.abort())

  function signalFor(reply: FastifyReply, timeout: number) {
    const disconnected = new AbortController()
    reply.raw.once('close', () => disconnected.abort())
    return AbortSignal.any([shutdown.signal, disconnected.signal, AbortSignal.timeout(timeout)])
  }

  function savedSelection() {
    const row = read.get()
    return row ? codexSelection.safeParse(JSON.parse(String(row.value))).data : undefined
  }
  // Reading the shelf preference must work offline without starting the App Server.
  app.get('/api/agent/codex/selection', async () => ({ saved: savedSelection() }))
  app.get('/api/agent/codex', async (_request, reply) => {
    try {
      const { accountKey: _localOnly, ...info } = await provider.discover(signalFor(reply, 45000))
      return { ...info, projects: !!(provider.environmentKey && provider.bindProject && provider.readHistory),
        saved: savedSelection() }
    } catch (error) { return fail(reply, error) }
  })

  app.put('/api/agent/codex', async (request, reply) => {
    const parsed = codexSelection.safeParse(request.body).data
    if (!parsed) return fail(reply, new AgentProblem(422, '请选择 Codex 模型和推理等级。'))
    const signal = signalFor(reply, 45000)
    try {
      const chosen = validateSelection(await provider.discover(signal), parsed)
      signal.throwIfAborted()
      save.run(JSON.stringify(chosen))
      return chosen
    } catch (error) { return fail(reply, error) }
  })

  app.post<{ Params: { id: string } }>('/api/agent/codex/trial/:id', async (request, reply) => {
    const action = control.safeParse(request.body).data
    if (!action) return fail(reply, new AgentProblem(422, '请检查试读操作。'))
    const session = active?.id === request.params.id ? active.session : undefined
    const turn = session?.activeTurnId
    if (!session || !turn) return fail(reply, new AgentProblem(409, '本次试读尚未开始或已经结束。'))
    try {
      if (action.action === 'interrupt') await session.interrupt(turn)
      else await session.steer(turn, { clientMessageId: randomUUID(), text: action.text })
      return { accepted: true }
    } catch (error) { return fail(reply, error) }
  })

  app.post('/api/agent/codex/trial', async (request, reply) => {
    const body = trial.safeParse(request.body).data
    if (!body || body.selection.model !== codexTrialModel) {
      return fail(reply, new AgentProblem(422, '本次试读仅可使用 GPT-6 Luna，请检查试读要求。'))
    }
    if (active || recent.has(body.requestId)) return fail(reply, new AgentProblem(409, '试读已受理，请勿重复发送。'))
    const signal = signalFor(reply, 120000)
    active = { id: body.requestId }
    const send = (event: AgentEvent) => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write('data: ' + JSON.stringify(event) + '\n\n')
    }
    try {
      active.session = await provider.open({
        selection: body.selection, signal,
        instructions: '你是知墨的精读助手。仅根据随附的两段公版原文回答试读要求，禁止使用工具。用简洁中文回答。',
      })
      signal.throwIfAborted()
      reply.hijack()
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value)
      }
      reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      reply.raw.setHeader('Cache-Control', 'no-store, no-transform')
      reply.raw.writeHead(200)
      recent.add(body.requestId)
      if (recent.size > 128) recent.delete(recent.values().next().value!)
      await active.session.send({ clientMessageId: body.requestId, text: trialPrompt(body.question) }, send, signal)
    } catch (error) {
      if (reply.raw.destroyed) return reply.hijack()
      if (!reply.raw.headersSent) return fail(reply, error)
      send({ type: 'error', error: issue(error).message })
    } finally {
      const session = active.session
      active = undefined
      if (reply.raw.headersSent && !reply.raw.destroyed) reply.raw.end()
      await session?.close()
    }
  })
}
