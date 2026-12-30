import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { AgentProblem } from '../agent/problem.js'
import { createCodexProvider } from '../agent/codex/index.js'
import { prepareCodex, type ResearchHost } from './codex.js'
import { modelSettings } from '../agent/model.js'
import { readIllustration, renderPage } from '../ingest/index.js'
import { loadLegacy } from '../library/index.js'
import { sampleBundle } from '../sample.js'
import { getCoverage, initRuntime, listActivity, listTasks, taskSummary } from '../runtime/index.js'
import { initSkills, loadResearchSkill } from '../skills.js'
import type { registerReader } from '../reader.js'
import { actionInput, changeJob, createInput, title } from './actions.js'
import { bookPath, cleanInterruptedUploads, materialOf, upload } from './materials.js'
import { planModel } from './model.js'
import { Runner } from './runner.js'
import { reuseOriginals } from './reuse.js'
import { conflict, view, type Job, type Store } from './store.js'

interface CommissionOptions {
  codexHost?: ResearchHost
  store: Store
  directory: string
  reader: ReturnType<typeof registerReader>
  personal?: {
    counts(id: string): { notes: number; highlights: number; trashed: number
      concepts?: number; preferences?: number; revisions?: number; artifacts?: number }
    busy?(id: string): boolean
    remove(id: string): void
    evict?(id: string): void
  }
}
type Scope = { id: string }
type BookScope = Scope & { bookId: string }
const base = '/api/commissions'
const item = base + '/:id'
const historyQuery = z.object({ view: z.literal('summary').optional(), limit: z.coerce.number().int().nonnegative().optional() })

function materialsPath(directory: string, id: string) {
  const root = resolve(directory, 'materials')
  const path = resolve(root, id)
  if (!z.uuid().safeParse(id).success || dirname(path) !== root) {
    throw new AgentProblem(409, '书组目录不正确，已停止移除。')
  }
  return path
}

function input<T>(schema: z.ZodType<T>, body: unknown) {
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new AgentProblem(422, '请检查输入内容并刷新任务状态。')
  return parsed.data
}

export async function registerCommissions(app: FastifyInstance, { store, directory, reader, personal,
  codexHost = { provider: createCodexProvider() } }: CommissionOptions) {
  const { db } = store
  initRuntime(store)
  initSkills(db)
  const settings = modelSettings(db)
  const listeners = new Map<ServerResponse, string>()
  const visible = (job: Job) => ({ ...view(job), planModel: planModel(settings, job) })
  const summaries = () => store.list().map(visible)
  function notify() {
    if (!listeners.size) return
    const event = 'data: ' + JSON.stringify(summaries()) + '\n\n'
    for (const client of listeners.keys()) {
      // Events are full snapshots. A slow reader only needs the latest update.
      if (client.writableNeedDrain) listeners.set(client, event)
      else client.write(event)
    }
  }
  const runner = new Runner(store, settings, directory, reader, notify, codexHost)
  function changed() {
    notify()
    runner.wake()
  }
  app.addHook('preClose', async () => {
    for (const client of listeners.keys()) client.end()
    listeners.clear()
    await runner.stop()
  })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AgentProblem) return reply.code(error.status).send({ error: error.message })
    const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500
    return reply.code(status >= 400 && status < 500 ? status : 500).send({ error: '处理委托时出现问题，请检查文件或重试。' })
  })
  app.get('/api/skills', async () => [loadResearchSkill('light').info, loadResearchSkill('deep').info])
  app.get(base, async () => summaries())
  app.get(base + '/events', async (_request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
    reply.raw.write('data: ' + JSON.stringify(summaries()) + '\n\n')
    listeners.set(reply.raw, '')
    reply.raw.on('drain', () => {
      const latest = listeners.get(reply.raw)
      if (latest) {
        listeners.set(reply.raw, '')
        reply.raw.write(latest)
      }
    })
    reply.raw.on('close', () => listeners.delete(reply.raw))
  })
  app.get<{ Params: Scope }>(item, async request => visible(store.get(request.params.id)))
  app.get<{ Params: Scope }>(item + '/tasks', async request => {
    const job = store.get(request.params.id)
    const query = input(historyQuery, request.query)
    return query.view === 'summary' ? taskSummary(store, job, query.limit ?? 0) : listTasks(store, job)
  })
  app.get<{ Params: Scope }>(item + '/activity', async request =>
    listActivity(store, store.get(request.params.id), input(historyQuery, request.query).limit))
  app.get<{ Params: Scope }>(item + '/coverage', async request => getCoverage(store, store.get(request.params.id)))
  app.post(base, async request => {
    const { title, question = '', mode = 'light', fromGroupId, selection, codex, operationId: operation } = input(createInput, request.body)
    const operationId = operation?.toLowerCase()
    const existing = store.created(operationId)
    if (existing) return visible(existing)
    const original = fromGroupId && reader(fromGroupId)
    if (fromGroupId && !original) throw new AgentProblem(404, '原书组已不在书架上。')
    const job = original
      ? await reuseOriginals(store, directory, original, title || original.group.title, question, mode, operationId, selection, codex)
      : store.transaction(() => {
        const previous = store.created(operationId)
        if (previous) return previous
        const draft = store.create(title || '新读本', question, mode, undefined, [], selection, codex)
        store.recordCreation(draft.id, operationId)
        return draft
      })
    notify()
    return visible(job)
  })

  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload))
  app.post<{ Params: Scope; Querystring: { replace?: string }; Body: Readable }>(item + '/books', async request => {
    const name = request.headers['x-file-name']
    if (typeof name !== 'string') throw new AgentProblem(422, '缺少文件名。')
    if (!request.body?.pipe) throw new AgentProblem(415, '请上传书稿文件。')
    let decoded: string
    try { decoded = decodeURIComponent(String(name)) }
    catch { throw new AgentProblem(422, '文件名无效。') }
    if (!decoded.trim() || decoded.length > 400 || /[\/\\\x00-\x1f]/.test(decoded)) throw new AgentProblem(422, '文件名无效。')
    const operation = input(z.uuid().optional(), request.headers['x-zhimo-operation'])
    const job = await upload(store, directory, request.params.id, decoded, request.body, request.query.replace, operation?.toLowerCase())
    changed()
    return visible(job)
  })
  app.get<{ Params: BookScope; Querystring: { start?: string; page?: string } }>(item + '/books/:bookId/preview', async request => {
    const job = store.get(request.params.id)
    const book = materialOf(job, request.params.bookId)
    const { blocks } = store.source(job, book)
    let start = Number(request.query.start ?? 0)
    if (request.query.page) start = blocks.findIndex(block => block.page === Number(request.query.page))
    if (!Number.isInteger(start) || start < 0) throw new AgentProblem(404, '该页没有可预览的文字。')
    return { start, total: blocks.length, blocks: blocks.slice(start, start + 30) }
  })
  app.get<{ Params: BookScope & { page: string } }>('/api/groups/:id/sources/:bookId/pages/:page', async (request, reply) => {
    const job = store.get(request.params.id)
    const book = materialOf(job, request.params.bookId)
    const page = Number(request.params.page)
    if (!Number.isInteger(page) || page < 1 || page > (book.pages ?? 0) || book.format !== 'pdf') {
      throw new AgentProblem(404, '找不到原著页面。')
    }
    const bytes = await renderPage(bookPath(directory, job, book.id), page, AbortSignal.timeout(45000))
    return reply.type('image/png').send(Buffer.from(bytes))
  })

  app.get<{ Params: Scope & { sourceId: string } }>('/api/groups/:id/sources/:sourceId/illustration', async (request, reply) => {
    const { id, sourceId } = request.params
    const bundle = reader(id)
    const source = bundle?.sources.find(value => value.id === sourceId)
    if (!source) throw new AgentProblem(404, '当前书组找不到该原著。')
    const query = input(z.union([
      z.object({ page: z.coerce.number().int().positive() }).strict(),
      z.object({ block: z.coerce.number().int().nonnegative(), image: z.coerce.number().int().nonnegative().default(0) }).strict(),
    ]), request.query)
    const job = store.get(id)
    const book = materialOf(job, job.materials.some(item => item.id === sourceId) ? sourceId : source.bookId)
    const path = bookPath(directory, job, book.id)
    const signal = AbortSignal.timeout(45000)
    const checkCurrent = () => {
      if (reader(id) !== bundle) throw new AgentProblem(409, '书组已变更，请重新打开。')
    }
    if ('page' in query && book.format === 'pdf' && query.page <= (book.pages ?? 0)) {
      const bytes = await renderPage(path, query.page, signal)
      checkCurrent()
      return reply.type('image/png').send(Buffer.from(bytes))
    }
    if ('block' in query && book.format === 'epub') {
      const section = source.blocks[query.block]?.href
      if (section) {
        const image = await readIllustration(path, section, query.image, signal)
          .catch(() => { throw new AgentProblem(404, '该章节没有可显示的本地插图。') })
        checkCurrent()
        return reply.type(image.type).send(Buffer.from(image.data))
      }
    }
    throw new AgentProblem(404, '找不到对应的原书页面或插图。')
  })

  app.post<{ Params: Scope }>(item + '/actions', async request => {
    const command = input(actionInput, request.body)
    const job = store.get(request.params.id)
    if (store.hasAction(job.id, command.operationId)) {
      if (command.action === 'updateDraft' && job.draftOperation !== command.operationId) {
        conflict('另一处已更新草稿，请载入最新草稿。当前修改仍可保留。')
      }
      return visible(job)
    }
    const discardPath = command.action === 'discard' ? materialsPath(directory, job.id) : undefined
    let workspace: string | undefined
    if (job.codex && (command.action === 'outline' || (job.skill &&
        ['revise', 'confirm', 'resume', 'retryResearchBook', 'skipResearchBook'].includes(command.action)))) {
      if (command.revision !== job.revision) conflict()
      workspace = await prepareCodex(db, job, codexHost, command.action === 'outline', directory)
      if (store.hasAction(job.id, command.operationId)) return visible(store.get(job.id))
    }
    changeJob(store, settings, job, command, workspace)
    const interrupted = command.action === 'pause' || command.action === 'cancel' || discardPath ? runner.interrupt(job.id) : undefined
    if (command.action === 'updateDraft') notify()
    else changed()
    if (discardPath) {
      await interrupted
      await rm(discardPath, { recursive: true, force: true, maxRetries: 3 })
      return { ok: true }
    }
    if (command.action === 'remove') await rm(bookPath(directory, job, command.bookId), { force: true })
    return visible(job)
  })

  app.patch<{ Params: Scope }>('/api/groups/:id', async request => {
    const bundle = reader(request.params.id)
    if (!bundle) throw new AgentProblem(404, '找不到这部读本。')
    const data = input(z.object({ title }), request.body)
    const rename = () => db.prepare('INSERT INTO shelf_setting(id,title) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title')
      .run(bundle.group.id, data.title)
    if (db.prepare('SELECT 1 FROM publication WHERE job=?').get(bundle.group.id)) {
      const job = store.get(bundle.group.id)
      job.title = data.title
      store.save(job, rename)
      notify()
    } else rename()
    bundle.group.title = data.title
    return { ok: true }
  })
  function removalSummary(id: string) {
    if (!reader(id)) throw new AgentProblem(404, '找不到这部读本。')
    const generated = Boolean(db.prepare('SELECT 1 FROM publication WHERE job=?').get(id))
    const counts = personal?.counts(id) ?? { notes: 0, highlights: 0, trashed: 0 }
    const threads = Number(db.prepare('SELECT count(*) AS n FROM agent_thread WHERE group_id=?').get(id)?.n)
    const revision = [counts.notes, counts.highlights, counts.trashed, threads,
      counts.concepts ?? 0, counts.preferences ?? 0, counts.revisions ?? 0, counts.artifacts ?? 0].join('-')
    return { generated, ...counts, threads, revision }
  }
  if (personal) app.get<{ Params: Scope }>('/api/groups/:id/removal', async request => removalSummary(request.params.id))
  app.delete<{ Params: Scope }>('/api/groups/:id', async request => {
    const { id } = request.params
    const bundle = reader(id)
    if (!bundle) throw new AgentProblem(404, '找不到这部读本。')
    const generated = Boolean(db.prepare('SELECT 1 FROM publication WHERE job=?').get(id))
    if (personal?.busy?.(id)) throw new AgentProblem(409, '书组还有对话正在处理，请等待完成或先停止生成。')
    if (generated && personal) {
      const summary = removalSummary(id)
      if ((summary.notes || summary.highlights || summary.trashed || summary.concepts || summary.preferences ||
          summary.revisions || summary.artifacts || request.headers['x-zhimo-removal']) &&
          request.headers['x-zhimo-removal'] !== summary.revision)
        throw new AgentProblem(409, '书组记录已变化，请重新查看移除范围。')
    }
    const discardPath = generated ? materialsPath(directory, id) : undefined
    store.transaction(() => {
      if (generated) {
        personal?.remove(id)
        db.prepare('DELETE FROM commission WHERE id=?').run(id)
        db.prepare('DELETE FROM shelf_setting WHERE id=?').run(id)
        for (const table of ['agent_turn', 'agent_compaction', 'agent_pi_session', 'agent_thread']) {
          db.prepare('DELETE FROM ' + table + ' WHERE group_id=?').run(id)
        }
        db.prepare('DELETE FROM reading_position WHERE volume=?').run(id)
        db.prepare('DELETE FROM paragraph_edit WHERE volume=?').run(id)
      } else db.prepare('INSERT OR REPLACE INTO shelf_setting(id,title,hidden) VALUES(?,?,1)').run(id, bundle.group.title)
    })
    reader.remove(id)
    personal?.evict?.(id)
    notify()
    if (discardPath) await rm(discardPath, { recursive: true, force: true, maxRetries: 3 })
    return { ok: true }
  })
  app.post('/api/sample/restore', async () => {
    const sample = sampleBundle()
    if (!reader(sample.group.id)) {
      db.prepare('DELETE FROM shelf_setting WHERE id=?').run(sample.group.id)
      reader.install(sample)
    }
    return { ok: true }
  })
  app.get('/api/hidden-groups', async () =>
    db.prepare('SELECT id,title FROM shelf_setting WHERE hidden=1 AND id<>?').all(sampleBundle().group.id))
  app.post<{ Params: Scope }>('/api/hidden-groups/:id/restore', async request => {
    const { id } = request.params
    const legacy = (await loadLegacy(directory)).find(item => item.group.id === id)
    const setting = db.prepare('SELECT title FROM shelf_setting WHERE id=? AND hidden=1').get(id)
    if (!legacy || !setting || reader(id)) throw new AgentProblem(404, '请检查这部读本的本机副本。')
    if (setting.title) legacy.group.title = String(setting.title)
    db.prepare('UPDATE shelf_setting SET hidden=0 WHERE id=?').run(id)
    reader.install(legacy)
    return { ok: true }
  })
  app.addHook('onReady', async () => {
    await cleanInterruptedUploads(store, directory)
    runner.recover()
  })
}
