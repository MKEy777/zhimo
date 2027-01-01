import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect, type Browser, type Page } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer } from 'vite'
import { registerReader } from '../server/reader.js'
import { registerReportGraph } from '../server/report-graph.js'
import { sampleBundle } from '../server/sample.js'
import { serviceOrigin, type Commission, type CommissionAction, type Material, type MaterialPreview } from '../shared/commission.js'
import { codexTrialModel } from '../shared/agent-provider.js'
import { defaultAgentPreferences, type ModelProfile, type OcrConfig, type OcrInfo } from '../shared/types.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/Q0AAAAASUVORK5CYII=', 'base64')
const model: ModelProfile = {
  id: 'mock-model', name: '测试主模型', model: 'no-network-fixture', baseUrl: 'http://127.0.0.1:1/v1',
  hasKey: false, contextWindow: 200000, maxTokens: 4096, levels: { high: 'high' }, defaultThinking: 'high', supportsImages: true,
}
const publication = {
  title: '合成材料读本', question: '如何理解公版素材？',
  books: [{ bookId: 'book-1', role: '作为比较材料' }],
  sections: [{ title: '读什么', question: '怎样提出问题？' }, { title: '如何读', question: '如何辨析？' }, { title: '再回读', question: '如何求证？' }],
}
const draft = (id: string, title = '新读本', question = ''): Commission =>
  ({ id, title, question, revision: 0, status: 'draft', stage: 'inspect', materials: [], detail: '', usage: 0, completed: 0, total: 0 })
type Action = CommissionAction & { revision: number; operationId: string }
const synth = (name: string, body = '仅用于本地测试的简短材料。') =>
  ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(body) })
let browser: Browser

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

before(async () => {
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { browser = await chromium.launch({ headless: true }) }
})
after(async () => { await browser?.close() })

async function fixture({ feature = true, dropStream = false, codex = false }:
  { feature?: boolean; dropStream?: boolean; codex?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'zhimo-commission-web-'))
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const sample = sampleBundle()
  const sampleId = sample.group.id
  const reader = registerReader(app, db, [sample])
  if (codex) registerReportGraph(app, reader)
  const jobs = new Map<string, Commission>()
  const created = new Map<string, string>()
  const uploaded = new Set<string>()
  const operations = new Map<string, Action[]>()
  const calls: { method: string; url: string }[] = []
  const creation: unknown[] = []
  const uploads: { name: string; body: string; replace?: string }[] = []
  const connections = new Set<NodeJS.WritableStream>()
  let library = 'fixture:original'
  let ocr: OcrInfo = { mode: 'off', sharedModel: '', custom: { baseUrl: '', model: '', hasKey: false } }
  let bookCounter = 0
  let listing = 0
  const broadcast = () => {
    for (const connection of connections) connection.write(`data: ${JSON.stringify([...jobs.values()])}\n\n`)
  }
  const changeJob = (id: string, fields: Partial<Commission>) => {
    const task = jobs.get(id)!
    Object.assign(task, fields, { revision: task.revision + 1 })
    broadcast()
    return task
  }
  function inspectState(task: Commission) {
    task.stage = 'inspect'
    task.status = task.materials.some(book => book.status !== 'skipped' && book.issues.some(issue => !issue.decision)) ? 'needs_material' : 'draft'
  }
  function publish(id: string) {
    const product = sampleBundle()
    product.group.id = id
    product.group.sample = false
    product.group.light = true
    if (codex) {
      product.group.format = 'report'
      product.group.workbench = true
    }
    product.group.title = publication.title
    product.group.chapters[0].id = 'ch00'
    const citation = product.group.citations.boat
    const source = product.sources.find(item => item.id === citation.sourceId)!
    Object.assign(source.blocks[citation.block], { page: 2, ocr: true })
    reader.install(product)
    return changeJob(id, { status: 'published', stage: 'publish', detail: '读本已发布。', completed: 3, total: 3 })
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Zhimo-Library', library)
    if (request.headers['x-zhimo-library'] && request.headers['x-zhimo-library'] !== library) {
      return reply.code(409).send({ error: '资料库已切换。' })
    }
    calls.push({ method: request.method, url: request.url })
    if (request.headers['x-zhimo'] !== 'studio') return reply.code(403).send({ error: '缺少请求头' })
  })
  app.get('/api/health', async () => ({ app: 'zhimo-studio', shelfCodex: codex, ...(feature ? { commissions: true } : {}) }))
  app.get('/api/reading-preferences', async () => ({ version: 1 }))
  app.put('/api/reading-preferences', async ({ body }) => body)
  app.get('/api/model', async () => codex ? { ...model, model: '', baseUrl: '' } : model)
  app.get('/api/models', async () => ({ defaultId: codex ? '' : model.id, profiles: codex ? [] : [model] }))
  app.get('/api/agent/codex', async () => ({ state: 'ready', projects: true,
    models: [{ id: codexTrialModel, label: '6 Luna', isDefault: true, defaultEffort: 'low', efforts: ['low'] }] }))
  let saved: unknown
  app.put('/api/agent/codex', async request => { saved = request.body; return saved })
  app.get('/api/agent/codex/selection', async () => ({ saved }))
  app.get('/api/agent/preferences', async () => defaultAgentPreferences)
  app.get('/api/ocr', async () => ocr)
  app.put<{ Body: OcrConfig }>('/api/ocr', async ({ body }) => {
    if (body.mode === 'shared') ocr = { ...ocr, mode: 'shared', sharedModel: body.model, profileId: body.profileId }
    return ocr
  })
  app.get('/api/groups/:id/threads', async () => [])
  if (feature) {
    app.get('/api/skills', async () => [])
    if (codex) app.get('/api/commissions/:id/tasks', async () => [])
    if (codex) app.get('/api/commissions/:id/coverage', async () => ({
      books: [{ bookId: 'book-1', title: '公开样稿', total: 90, read: 60, gaps: [] }], gaps: [], incomplete: false,
    }))
    app.get('/api/commissions', async () => { listing++; return [...jobs.values()] })
    app.get('/api/commissions/events', async (_, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      reply.raw.write(`data: ${JSON.stringify([...jobs.values()])}\r\n\r\n`)
      if (dropStream) { reply.raw.end(); return }
      connections.add(reply.raw)
      reply.raw.once('close', () => connections.delete(reply.raw))
    })
    app.post<{ Body: { title?: string; question?: string; mode?: Commission['mode']; selection?: Commission['selection'];
      codex?: Commission['codex']; operationId: string } }>('/api/commissions', async ({ body }) => {
      creation.push(body)
      const previous = created.get(body.operationId)
      if (previous) return jobs.get(previous)
      const task = { ...draft(crypto.randomUUID(), body.title, body.question), mode: body.mode, selection: body.selection,
        codex: body.codex, draftRevision: 0 }
      created.set(body.operationId, task.id)
      jobs.set(task.id, task)
      broadcast()
      return task
    })
    app.get<{ Params: { id: string } }>('/api/commissions/:id', async ({ params }) => jobs.get(params.id))
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_, body, done) => done(null, body))
    app.post<{ Params: { id: string }; Querystring: { replace?: string }; Body: Buffer }>('/api/commissions/:id/books', async request => {
      const { id } = request.params
      const name = decodeURIComponent(String(request.headers['x-file-name']))
      const replace = request.query.replace
      const task = jobs.get(id)!
      const operation = `${id}:${request.headers['x-zhimo-operation']}`
      if (uploaded.has(operation)) return task
      uploaded.add(operation)
      uploads.push({ name, body: request.body.toString(), replace })
      const pdf = name.endsWith('.pdf')
      const broken = name === '损坏.txt'
      const book: Material = {
        id: `book-${++bookCounter}`, name, title: name, author: '', format: pdf ? 'pdf' : 'txt',
        pages: pdf ? 2 : undefined, status: broken ? 'error' : 'ready', characters: broken ? 0 : 90, recognized: [],
        issues: pdf ? [{ id: 'scan', kind: 'ocr', page: 2, decision: 'ocr', message: '扫描页' }]
          : broken ? [{ id: 'bad', kind: 'invalid', message: '文件无法解析' }]
          : name === '重复.txt' ? [{ id: 'copy', kind: 'duplicate', message: '重复版本' }, { id: 'gap', kind: 'missing', message: '疑似缺页' }] : [],
      }
      if (replace) task.materials.splice(task.materials.findIndex(item => item.id === replace), 1, book)
      else task.materials.push(book)
      inspectState(task)
      return changeJob(id, { completed: task.materials.length, total: task.materials.length })
    })
    app.get<{ Params: { bookId: string }; Querystring: { start: string; page?: string } }>('/api/commissions/:id/books/:bookId/preview',
      async ({ query }): Promise<MaterialPreview> => ({
        start: Number(query.start), total: 1,
        blocks: [{ text: '测试预览的原文。', page: query.page ? Number(query.page) : undefined }],
      }))
    app.get('/api/groups/:id/sources/:bookId/pages/:page', async (_, reply) => reply.type('image/png').send(pixel))
    app.post<{ Params: { id: string }; Body: Action }>('/api/commissions/:id/actions', async ({ params: { id }, body }, reply) => {
      const task = jobs.get(id)!
      assert.match(body.operationId, /^[\da-f-]{36}$/)
      const logged = operations.get(id) ?? []
      if (logged.some(previous => previous.operationId === body.operationId)) return task
      if (body.action === 'updateDraft' && (body.revision < (task.draftRevision ?? 0) || body.revision > task.revision)) {
        return reply.code(409).send({ error: '另一处已更新草稿，请载入最新草稿。当前修改仍可保留。' })
      }
      if (body.action !== 'updateDraft') assert.equal(body.revision, task.revision)
      operations.set(id, [...logged, body])
      switch (body.action) {
        case 'updateDraft': return changeJob(id, { title: body.title, question: body.question, mode: body.mode,
          selection: body.selection, codex: body.codex, draftRevision: task.revision + 1 })
        case 'decide': {
          const book = task.materials.find(item => item.id === body.bookId)!
          book.issues.find(issue => issue.id === body.issueId)!.decision = body.decision
          book.status = book.issues.some(issue => !issue.page && issue.decision === 'skip') ? 'skipped' : 'ready'
          inspectState(task)
          return changeJob(id, {})
        }
        case 'retryBook': return changeJob(id, { detail: '已重试单书。' })
        case 'outline': return changeJob(id, { status: 'needs_confirmation', stage: 'outline', question: body.question,
          selection: body.selection, outline: { ...publication, question: body.question }, outlineVersion: 'v1', estimatedMinutes: [2, 4],
          estimatedTokens: task.codex ? [2_000, 5_000] : undefined,
          planModel: task.codex ? undefined : { name: model.model, origin: serviceOrigin(model.baseUrl), thinking: body.selection?.thinking ?? 'off' },
          ocrSummary: { processed: 1, reused: 0 } })
        case 'revise': return changeJob(id, { outline: { ...publication, question: body.question ?? task.question, title: '修订后的计划' }, outlineVersion: 'v2' })
        case 'confirm':
          assert.equal(body.outlineVersion, task.outlineVersion)
          if (task.codex) task.skill = { name: 'light-research', version: 'v1', description: '', mode: 'light' }
          return changeJob(id, { status: 'running', stage: 'evidence', completed: 1, total: 3, detail: '正在处理第 1 节。', usage: 120 })
        case 'pause': return changeJob(id, { status: 'paused', detail: '已保存进度。' })
        case 'resume': return changeJob(id, { status: 'running' })
        case 'retry': return changeJob(id, { detail: '单次修补后仍有缺口。' })
        case 'accept': return changeJob(id, { status: 'running', detail: '已接受缺口，正在完成读本。' })
        case 'cancel': return changeJob(id, { status: 'cancelled' })
        case 'edit': return changeJob(id, { status: 'draft', stage: 'inspect' })
        case 'rename': return changeJob(id, { title: body.title })
        case 'discard': jobs.delete(id); broadcast(); return { ok: true }
        case 'remove': return changeJob(id, { materials: task.materials.filter(item => item.id !== body.bookId) })
      }
    })
    app.patch<{ Params: { id: string }; Body: { title: string } }>('/api/groups/:id', async ({ params, body }) => {
      reader(params.id)!.group.title = body.title
      return { ok: true }
    })
    app.delete<{ Params: { id: string } }>('/api/groups/:id', async ({ params }) => {
      reader.remove(params.id)
      jobs.delete(params.id)
      broadcast()
      return { ok: true }
    })
    app.get('/api/hidden-groups', async () => [])
    app.post('/api/sample/restore', async () => { reader.install(sampleBundle()); return { ok: true } })
  }
  const backend = await app.listen({ port: 0, host: '127.0.0.1' })
  const frontend = createHttpServer()
  const vite = await createServer({ root: studio, configFile: false, plugins: [react()], cacheDir: join(dir, 'vite'),
    optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff'] },
    server: { middlewareMode: true, proxy: { '/api': { target: backend } }, hmr: { server: frontend }, watch: null } })
  frontend.on('request', vite.middlewares)
  frontend.listen(0, '127.0.0.1')
  await once(frontend, 'listening')
  const address = frontend.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 } })
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => { if (response.url().includes('/api/') && !response.ok()) errors.push(`${response.status()} ${response.url()}`) })
  return { page, base, sample, sampleId, jobs, operations, calls, creation, uploads, errors, changeJob, publish, listing: () => listing,
    selectLibrary: (next: string) => { library = next },
    close: async () => {
      await context.close()
      for (const connection of connections) connection.end()
      await new Promise<void>((resolve, reject) => frontend.close(error => error ? reject(error) : resolve()))
      await vite.close()
      await app.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    } }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })

test('P8.4 书架暂存四本书，内嵌连接后按重度指令拟纲，确认一次后转为后台研究', { timeout: 60_000 }, async () => {
  const run = await fixture({ codex: true })
  const { page } = run
  try {
    await page.goto(run.base, { timeout: 25_000 })
    const shelf = page.getByRole('complementary', { name: '书架助手' })
    const input = shelf.getByRole('textbox', { name: '书架对话与委托' })
    await input.fill('用重度模式围绕价值理论编一本读本，引用原文，请重点比较三位作者的立场，不要按年代排序')
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer()
      for (let i = 1; i <= 2; i++) data.items.add(new File(['合成材料' + i], '卷' + i + '.txt'))
      return data
    })
    await input.dispatchEvent('drop', { dataTransfer: transfer })
    await transfer.dispose()
    const more = await page.evaluateHandle(() => {
      const data = new DataTransfer()
      for (let i = 3; i <= 5; i++) data.items.add(new File(['合成材料' + i], '卷' + i + '.txt'))
      return data
    })
    await page.locator('.shelf-screen').dispatchEvent('drop', { dataTransfer: more })
    await more.dispose()
    await button(page, '移除 卷5.txt').click()
    assert.equal(run.calls.some(call => call.url === '/api/agent/codex'), false)
    await input.press('Enter')
    await expect(shelf.getByLabel('Codex 模型')).toHaveValue(codexTrialModel)
    assert.equal(run.jobs.size, 0)
    await button(page, '保存并使用').click()
    await button(page, '发送并拟纲').click()
    const plan = shelf.getByRole('region', { name: '研究计划' })
    await expect(plan).toContainText('预计研究用量')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const [job] = run.jobs.values()
    assert.equal(run.creation.length, 1)
    assert.equal(job.mode, 'deep')
    assert.equal(job.question, '价值理论；引用原文；重点比较三位作者的立场；不要按年代排序')
    assert.deepEqual(job.codex, { model: codexTrialModel, effort: 'low' })
    assert.deepEqual(run.uploads.map(item => item.name), ['卷1.txt', '卷2.txt', '卷3.txt', '卷4.txt'])
    assert.deepEqual(run.operations.get(job.id)?.map(action => action.action), ['outline'])
    await button(page, '开始研究').click()
    await expect(shelf.getByRole('region', { name: '书架委托' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: '当前研究' })).toBeVisible()
    assert.deepEqual(run.operations.get(job.id)?.map(action => action.action), ['outline', 'confirm'])
    await expect(input).toHaveValue('')
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('P8.4 窄屏对话同步、中文输入与委托材料异常分流', { timeout: 60_000 }, async () => {
  const run = await fixture({ codex: true })
  const { page } = run
  try {
    const current = { kind: 'shelf', revision: 7, id: 'main', messages: [{ role: 'user', text: '之前的问题' }] }
    const view = { current, workspace: 'local' }
    let sends = 0
    await page.route('**/api/agent/codex/project', route => route.fulfill({ json: view }))
    await page.route('**/api/agent/codex/project/local/sessions/main/send', async route => {
      const body = route.request().postDataJSON()
      sends++
      assert.equal(body.text, '书架上有哪些读本？')
      assert.equal(body.revision, 7)
      assert.deepEqual(body.selection, { model: codexTrialModel, effort: 'low' })
      const messages = [...current.messages, { role: 'user', text: body.text }, { role: 'assistant', text: '有公版试读。' }]
      const synced = { ...view, current: { ...current, messages, completedRequest: body.requestId } }
      await route.fulfill({ contentType: 'text/event-stream', body: [
        { type: 'synced', view: synced }, { type: 'done', status: 'completed' },
      ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') })
    })
    await page.setViewportSize({ width: 360, height: 740 })
    await page.goto(run.base, { timeout: 25_000 })
    await button(page, '连接 Codex').click()
    await button(page, '保存并使用').click()
    const input = page.getByLabel('书架对话与委托')
    await expect(button(page, '书架对话')).toBeVisible()
    await input.fill('未发送的书架草稿')
    await page.reload()
    await expect(input).toHaveValue('未发送的书架草稿')
    await expect(button(page, '书架对话')).toBeVisible()
    await expect(page.locator('.shelf-model')).toContainText('Codex')
    await button(page, '新建书组').click()
    await expect(dialog(page, '新建书组')).toContainText(codexTrialModel)
    await expect(button(page, '切换到 API')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await input.fill('书架上有哪些读本？')
    await input.dispatchEvent('compositionstart')
    await input.press('Enter')
    await input.dispatchEvent('compositionend')
    assert.equal(sends, 0)
    await input.press('Enter')
    await expect(page.getByRole('log')).toContainText('有公版试读。')
    assert.equal(sends, 1)
    assert.equal(run.jobs.size, 0)
    await input.fill('配置 API 接口')
    await input.press('Enter')
    await expect(dialog(page, '设置').getByLabel('API 密钥', { exact: true })).toBeVisible()
    await expect(page.locator('.shelf-composer input[type=password]')).toHaveCount(0)
    await button(page, '关闭设置').click()
    await input.fill('查看委托')
    await input.press('Enter')
    await expect(dialog(page, '编书委托')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog(page, '编书委托')).toHaveCount(0)
    assert.equal(sends, 1)
    await input.fill('帮我把这几本书整理成一本读本')
    await input.press('Enter')
    await expect(page.getByText(/请把原著拖到输入框/)).toBeVisible()
    await page.getByLabel('书架添加原著').setInputFiles([synth('材料.txt'), synth('重复.txt')])
    await input.press('Enter')
    await expect(page.getByText('请选择轻量研究或深度精读。')).toBeVisible()
    assert.equal(run.jobs.size, 0)
    await page.getByLabel('委托模式').selectOption('light')
    await button(page, '发送并拟纲').click()
    const job = page.getByRole('region', { name: '书架委托' })
    await expect(job).toContainText('重复版本')
    const [draft] = run.jobs.values()
    assert.equal(draft.mode, 'light')
    assert.equal(draft.question, '')
    assert.equal(run.operations.get(draft.id)?.length ?? 0, 0)
    assert.equal(await page.locator('.shelf-composer').evaluate(node => node.scrollWidth - node.clientWidth), 0)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('本机 Codex 的选择随草稿保存，无 API 配置也可确认，关闭委托后在书架打开报告', { timeout: 60_000 }, async () => {
  const run = await fixture({ codex: true })
  const { page, base } = run
  try {
    await page.goto(base)
    await button(page, '新建书组').click()
    await button(page, '使用本机 Codex').click()
    await expect(button(page, 'Codex · ' + codexTrialModel)).toBeVisible()
    await dialog(page, '新建书组').getByLabel('选择原著文件').setInputFiles(synth('公开样稿.txt'))
    const task = dialog(page, '编书委托')
    const propose = task.getByRole('button', { name: '拟定研究计划', exact: true })
    await expect(propose).toBeEnabled()
    const id = [...run.jobs.keys()][0]
    assert.deepEqual(run.jobs.get(id)?.codex, { model: codexTrialModel, effort: 'low' })
    await propose.click()
    const plan = task.getByRole('region', { name: '研究计划' })
    await expect(plan).toContainText(codexTrialModel)
    await expect(plan).toContainText('预计研究用量')
    await button(page, '开始研究').click()
    await expect(task.getByRole('status').filter({ hasText: '查阅原著与核对证据' })).toBeVisible()
    await expect(task.getByRole('button', { name: '暂停' })).toBeEnabled()
    assert.equal(run.operations.get(id)?.filter(action => action.action === 'confirm').length, 1)
    await page.keyboard.press('Escape')
    await expect(task).toHaveCount(0)
    const summary = page.getByRole('region', { name: '当前研究' })
    await summary.locator('summary').first().click()
    await expect(summary.getByRole('region', { name: '原著取证' })).toContainText('已查阅 60 / 90 字符')
    await summary.getByRole('button', { name: '暂停' }).click()
    await summary.getByRole('button', { name: '恢复委托' }).click()
    await expect(summary.getByRole('button', { name: '暂停' })).toBeEnabled()
    run.changeJob(id, { format: 'report' })
    run.publish(id)
    await page.getByRole('link', { name: '打开报告', exact: true }).click()
    await expect(page.getByLabel('读本正文', { exact: true })).toBeVisible()
    await button(page, '核验引文 1').first().click()
    await expect(page.locator('mark')).toHaveText(run.sample.group.citations.boat.quote)
    await button(page, '返回读本').click()
    await button(page, '报告主干图').click()
    await expect(page.getByRole('region', { name: '报告主干图画布' })).toBeVisible()
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('从书架导入、预览、处理原著、修改研究要点、一次确认与后台发布', { timeout: 90_000 }, async () => {
  const run = await fixture()
  const { page, base } = run
  try {
    await page.goto(base)
    await expect(button(page, '新建书组')).toBeVisible()
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer()
      data.items.add(new File(['Synthetic scan'], '扫描件.pdf'))
      data.items.add(new File(['Synthetic duplicate'], '重复.txt'))
      return data
    })
    await page.locator('.shelf-screen').dispatchEvent('drop', { dataTransfer: transfer })
    await transfer.dispose()
    const task = dialog(page, '编书委托')
    const scan = task.locator('.commission-materials > li').filter({ hasText: '扫描件.pdf' })
    const duplicate = task.locator('.commission-materials > li').filter({ hasText: '重复.txt' })
    await expect(scan).toContainText('选用 OCR')
    await expect(duplicate).toContainText('重复版本')
    assert.deepEqual(run.uploads.map(item => item.name), ['扫描件.pdf', '重复.txt'])
    await scan.getByRole('button', { name: '查看第 2 页' }).click()
    await expect(dialog(page, '原著预览')).toContainText('测试预览的原文')
    await button(page, '看第 2 页原图').click()
    await expect(page.getByRole('img', { name: '原著第 2 页扫描图' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog(page, '原著预览')).toBeVisible()
    await page.keyboard.press('Escape')
    await scan.getByRole('button', { name: '跳过', exact: true }).click()
    await scan.getByRole('button', { name: '选用 OCR', exact: true }).click()
    for (const box of await duplicate.getByRole('checkbox').all()) await box.check()
    await button(page, '批量保留').click()
    await expect(duplicate.locator('.commission-tag')).toHaveText(['保留', '保留'])
    const batchFiles = page.waitForEvent('filechooser')
    await button(page, '选择原著').click()
    await (await batchFiles).setFiles([synth('损坏.txt'), synth('正常.txt')])
    const broken = task.locator('.commission-materials > li').filter({ hasText: '损坏.txt' })
    await expect(broken).toContainText('文件无法解析')
    await button(page, '重试 损坏.txt').click()
    await expect(task).toContainText('已重试单书')
    const pending = page.waitForEvent('filechooser')
    await button(page, '替换 损坏.txt').click()
    await (await pending).setFiles(synth('替换稿.txt'))
    await expect(broken).toHaveCount(0)
    assert.match(run.uploads.at(-1)?.replace ?? '', /^book-/)
    assert.equal(run.uploads.at(-1)?.body, '仅用于本地测试的简短材料。')
    await expect(button(page, '拟定研究计划')).toBeDisabled()
    await button(page, '打开 OCR 设置').click()
    await expect(dialog(page, '设置').getByRole('button', { name: 'OCR 识别', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByLabel('识别服务').selectOption('shared')
    await button(page, '保存设置').click()
    await button(page, model.model).click()
    await button(page, 'API 设置').click()
    await expect(dialog(page, '设置').locator('.api-service[data-active=true]')).toContainText(model.name)
    await button(page, '关闭设置').click()
    await task.getByLabel('想读懂什么？（可选）').fill(publication.question)
    await button(page, '拟定研究计划').click()
    const plan = task.getByRole('region', { name: '研究计划' })
    await expect(plan).toContainText('预计时间')
    await expect(plan).toContainText('2–4 分钟')
    await expect(plan).toContainText(model.model)
    await expect(plan).toContainText('http://127.0.0.1:1')
    await expect(plan.locator('ol li')).toHaveCount(3)
    await expect(plan.getByLabel('研究主题')).toHaveValue(publication.question)
    const id = [...run.jobs.keys()][0]
    assert.equal(run.jobs.get(id)?.selection?.thinking, 'high')
    assert.equal(run.operations.get(id)?.some(action => action.action === 'confirm'), false)
    await plan.getByLabel('研究主题').fill('怎样对比这两部原著？')
    await plan.getByText('按意见重拟计划').click()
    await plan.getByLabel('调整研究要点（可选）').fill('把核验放在最后。')
    await expect(button(page, '开始研究')).toHaveCount(0)
    await button(page, '按意见重拟').click()
    await expect(plan).toContainText('修订后的计划')
    await expect(plan.getByLabel('研究主题')).toHaveValue('怎样对比这两部原著？')
    await button(page, '开始研究').click()
    await expect(task).toContainText('120 tokens')
    await expect(task.getByRole('progressbar', { name: '生成进度' })).toHaveAttribute('value', '1')
    await expect(task.getByRole('progressbar', { name: '生成进度' })).toHaveAttribute('max', '3')
    await button(page, '暂停').click()
    await expect(button(page, '恢复委托')).toBeEnabled()
    await button(page, '恢复委托').click()
    await expect(button(page, '暂停')).toBeEnabled()
    run.changeJob(id, { status: 'running', stage: 'verify', detail: '正在核验第 1 节的论证和出处…' })
    await expect(task).toContainText('正在核验第 1 节')
    await expect(button(page, '接受缺口并继续')).toHaveCount(0)
    assert.deepEqual(run.operations.get(id)?.filter(op => ['confirm', 'accept', 'retry'].includes(op.action)).map(op => op.action), ['confirm'])
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: '开始试读' }).click()
    const scroller = page.getByLabel('读本正文', { exact: true })
    await expect(scroller).toBeVisible()
    await scroller.evaluate(node => { node.scrollTop = 400 })
    const position = await scroller.evaluate(node => node.scrollTop)
    run.publish(id)
    const notice = page.getByRole('complementary', { name: '成书通知' })
    await expect(notice).toContainText('已成书')
    assert.equal(await scroller.evaluate(node => node.scrollTop), position)
    await notice.getByRole('link', { name: '打开读本' }).click()
    await expect(page.getByRole('heading', { name: publication.title })).toBeVisible()
    await expect(page.locator('.reading-meta')).toContainText('3 节')
    await expect(page.getByRole('navigation', { name: '正文目录' }).getByRole('button').first()).toContainText('01')
    await button(page, '核验引文 1').first().click()
    await expect(page.locator('mark')).toHaveText(run.sample.group.citations.boat.quote)
    await button(page, '看原页').click()
    await expect(page.getByRole('img', { name: '原著第 2 页扫描图' })).toBeVisible()
    await page.keyboard.press('Escape')
    await button(page, '返回读本').click()
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('新浏览器发现现有委托、断线轮询、管理成品及隔离 Agent 附件', { timeout: 90_000 }, async () => {
  const run = await fixture({ dropStream: true })
  const { page, base, sample } = run
  try {
    const saved = { ...draft('saved', '已保存的委托'), status: 'paused', stage: 'write' } satisfies Commission
    run.jobs.set(saved.id, saved)
    run.jobs.set('generated', draft('generated'))
    run.publish('generated')
    await page.setViewportSize({ width: 390, height: 740 })
    await page.goto(base)
    await button(page, '编书委托 · 1').click()
    const task = dialog(page, '编书委托')
    await task.getByRole('listitem').filter({ hasText: saved.title }).getByRole('button', { name: '查看委托' }).click()
    await expect(button(page, '恢复委托')).toBeEnabled()
    await button(page, '取消委托').click()
    await button(page, '确认取消').click()
    await button(page, '恢复草稿').click()
    await expect(button(page, '丢弃草稿')).toBeEnabled()
    await page.keyboard.press('Escape')
    const initialPolls = run.listing()
    await expect.poll(run.listing, { timeout: 7000 }).toBeGreaterThan(initialPolls)
    await button(page, '管理书组').click()
    const manager = dialog(page, '管理书组')
    await button(page, `重命名 ${sample.group.title}`).click()
    await manager.getByLabel('书组名称').fill('暂存示例')
    await button(page, '保存名称').click()
    await button(page, '移除 暂存示例').click()
    await expect(manager.getByText('此书组将从书架隐藏。')).toBeVisible()
    await button(page, '确认移除').click()
    await button(page, '恢复公版示例').click()
    await button(page, `移除 ${publication.title}`).click()
    await expect(manager).toContainText('同时移除本机导入副本、委托和相关阅读记录。')
    await button(page, '确认移除').click()
    await expect(manager.getByText(publication.title)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.getByRole('link', { name: '开始试读' }).click()
    await button(page, '打开精读 Agent').click()
    const side = page.getByLabel('精读 Agent', { exact: true })
    await side.getByLabel('给 Agent 的消息').fill('两本原著如何互相印证？')
    await side.locator('input[type=file]').setInputFiles(synth('独立材料.txt'))
    await button(page, '展开 Agent 工作台').click()
    const work = page.getByLabel('Agent 工作台', { exact: true })
    await work.getByRole('button', { name: '另开委托' }).click()
    await expect(task).toContainText('独立材料.txt')
    assert.equal(run.creation.length, 1)
    const { question, mode, operationId } = run.creation[0] as { question: string; mode: string; operationId: string }
    assert.equal(question, '两本原著如何互相印证？')
    assert.equal(mode, 'light')
    assert.match(operationId, /^[\da-f-]{36}$/)
    assert.equal(run.calls.some(call => call.url.endsWith('/agent')), false)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

async function dropIntoDraft(page: Page, name: string) {
  const dataTransfer = await page.evaluateHandle(filename => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['拖入的合成材料'], filename, { type: 'text/plain' }))
    return transfer
  }, name)
  try { await page.locator('.commission-body').dispatchEvent('drop', { dataTransfer }) }
  finally { await dataTransfer.dispose() }
}

test('创建草稿期间继续拖入的书稿按序上传，主动离开后保留该委托的两份重选提示', { timeout: 60_000 }, async () => {
  const run = await fixture()
  const { page, base } = run
  let held = deferred()
  try {
    await page.route('**/api/commissions', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      await held.promise
      return route.continue()
    })
    await page.goto(base)
    for (const leave of [false, true]) {
      held = deferred()
      await button(page, '新建书组').click()
      const draft = dialog(page, '新建书组')
      const names = leave ? ['丙.txt', '丁.txt'] : ['甲.txt', '乙.txt']
      await draft.getByLabel('选择原著文件').setInputFiles(synth(names[0]))
      await expect(draft.getByText(/正在准备本地草稿/)).toBeVisible()
      await dropIntoDraft(page, names[1])
      await expect(draft.locator('.research-queue li')).toHaveText(names)
      if (leave) {
        await page.keyboard.press('Escape')
        await button(page, '离开并稍后重选').click()
        await expect(draft).toHaveCount(0)
        held.resolve()
        await expect.poll(() => page.evaluate(() => Object.keys(localStorage)
          .filter(key => key.startsWith('zhimo:commission:upload:'))
          .map(key => JSON.parse(JSON.parse(localStorage.getItem(key)!).fileKey)[0]).sort())).toEqual(names.slice().sort())
      } else {
        held.resolve()
        await expect(dialog(page, '编书委托').locator('.commission-materials > li')).toHaveCount(2)
        await page.keyboard.press('Escape')
        await expect(dialog(page, '编书委托')).toHaveCount(0)
      }
    }
    assert.equal(run.creation.length, 2)
    assert.deepEqual(run.uploads.map(item => item.name), ['甲.txt', '乙.txt'])
  } finally { held.resolve(); await run.close() }
})

test('选择文件即导入，丢失回执按原操作重试，关页保存并提示中断和旧页冲突', { timeout: 90_000 }, async () => {
  const run = await fixture()
  const { page, base } = run
  const uploadIds: string[] = []
  const saveIds: string[] = []
  const heldUpload = deferred()
  const uploadStarted = deferred()
  let lostCreation = true
  const firstReceipt = deferred()
  let lostUpload = true
  let lostSave = true
  try {
    await page.route('**/api/commissions', async route => {
      if (route.request().method() !== 'POST' || !lostCreation) return route.continue()
      lostCreation = false
      assert.equal((await route.fetch()).status(), 200)
      await firstReceipt.promise
      return route.fulfill({ status: 503, json: { error: '测试中断创建回执' } })
    })
    await page.route('**/api/commissions/*/books', async route => {
      const name = decodeURIComponent(route.request().headers()['x-file-name'])
      if (name === '中断后重选.txt') {
        uploadStarted.resolve()
        await heldUpload.promise
        return route.abort()
      }
      if (name !== '甲.txt') return route.continue()
      uploadIds.push(route.request().headers()['x-zhimo-operation'])
      if (!lostUpload) return route.continue()
      lostUpload = false
      assert.equal((await route.fetch()).status(), 200)
      return route.fulfill({ status: 503, json: { error: '测试中断上传回执' } })
    })
    await page.route('**/api/commissions/*/actions', async route => {
      const command = route.request().postDataJSON() as Action
      if (command.action !== 'updateDraft') return route.continue()
      if (command.title === '本页保留的修改') {
        const task = [...run.jobs.values()][0]
        run.changeJob(task.id, { title: '另一页已保存的名称', draftRevision: task.revision + 1 })
        return route.continue()
      }
      saveIds.push(command.operationId)
      if (!lostSave) return route.continue()
      lostSave = false
      assert.equal((await route.fetch()).status(), 200)
      return route.fulfill({ status: 503, json: { error: '测试中断保存回执' } })
    })
    await page.goto(base)
    await button(page, '新建书组').click()
    const newJob = dialog(page, '新建书组')
    await newJob.getByLabel('想读懂什么？（可选）').fill('未放入文件的输入')
    await page.keyboard.press('Escape')
    await expect(newJob).toHaveCount(0)
    assert.equal(run.creation.length, 0)

    await button(page, '新建书组').click()
    await newJob.getByLabel('选择原著文件').setInputFiles(synth('甲.txt'))
    await expect(newJob.getByText(/正在准备本地草稿/)).toBeVisible()
    await dropIntoDraft(page, '乙.txt')
    await expect(newJob.locator('.research-queue li')).toHaveText(['甲.txt', '乙.txt'])
    firstReceipt.resolve()
    await expect(newJob.getByRole('alert')).toContainText('测试中断创建回执')
    await button(page, '重试上传（2）').click()
    const task = dialog(page, '编书委托')
    await expect(task.getByRole('alert')).toContainText('测试中断上传回执')
    await button(page, '重试上传（2）').click()
    await expect(task.locator('.commission-materials > li')).toHaveCount(2)
    const createIds = run.creation.map(body => (body as { operationId: string }).operationId)
    assert.equal(createIds.length, 2)
    assert.equal(new Set(createIds).size, 1)
    assert.equal(run.jobs.size, 1)
    assert.equal(uploadIds.length, 2)
    assert.equal(uploadIds[0], uploadIds[1])
    assert.deepEqual(run.uploads.map(item => item.name), ['甲.txt', '乙.txt'])

    await task.getByLabel('书组名称').fill('关窗即保存')
    await page.keyboard.press('Escape')
    await expect(task.getByRole('alert')).toContainText('测试中断保存回执')
    await expect(task.getByLabel('书组名称')).toHaveValue('关窗即保存')
    await page.keyboard.press('Escape')
    await expect(task).toHaveCount(0)
    assert.equal(saveIds.length, 2)
    assert.equal(saveIds[0], saveIds[1])

    async function reopen(title: string) {
      await button(page, '编书委托 · 1').click()
      await task.getByRole('listitem').filter({ hasText: title }).getByRole('button', { name: '查看委托' }).click()
    }
    await reopen('关窗即保存')
    await task.getByLabel('书组名称').fill('本页保留的修改')
    await expect(task.getByRole('alert')).toContainText('另一处已更新草稿')
    await expect(task.getByLabel('书组名称')).toHaveValue('本页保留的修改')
    await button(page, '放弃本页修改并载入最新草稿').click()
    await expect(task.getByLabel('书组名称')).toHaveValue('另一页已保存的名称')

    await task.getByLabel('选择原著文件').setInputFiles(synth('中断后重选.txt'))
    await uploadStarted.promise
    await task.getByLabel('选择原著文件').setInputFiles(synth('排在后面.txt'))
    await expect(task.locator('.research-queue')).toContainText('排在后面.txt')
    await page.keyboard.press('Escape')
    await expect(dialog(page, '仍有文件未上传')).toContainText('请重新选择剩余书稿')
    await button(page, '离开并稍后重选').click()
    await expect(task).toHaveCount(0)
    heldUpload.resolve()
    await reopen('另一页已保存的名称')
    await expect(task.getByRole('alert')).toContainText('重新选择缺少的文件')
    await expect(task.locator('.commission-materials > li')).toHaveCount(2)
  } finally {
    firstReceipt.resolve()
    heldUpload.resolve()
    await run.close()
  }
})

test('恢复同编号委托后，旧库未保存的草稿和待上传记录只在原库重现', { timeout: 60_000 }, async () => {
  const run = await fixture()
  const { page, base } = run
  const task = dialog(page, '编书委托')
  const id = crypto.randomUUID()
  run.jobs.set(id, draft(id, '原有委托'))
  async function openJob() {
    await page.goto(base)
    await button(page, '编书委托 · 1').click()
    await button(page, '查看委托').click()
  }
  try {
    await page.route('**/api/commissions/*/books', route => route.abort())
    await page.route('**/api/commissions/*/actions', route =>
      route.fulfill({ status: 503, json: { error: '模拟草稿断线' } }))
    await openJob()
    await task.getByLabel('选择原著文件').setInputFiles(synth('尚未导入.txt'))
    await expect(button(page, '重试上传（1）')).toBeVisible()
    await task.getByLabel('书组名称').fill('原库离线输入')
    await expect(task).toContainText('模拟草稿断线')
    run.selectLibrary('fixture:restored')
    await openJob()
    assert.equal(run.jobs.get(id)?.title, '原有委托')
    await expect(task.getByLabel('书组名称')).toHaveValue('原有委托')
    await expect(task).not.toContainText('重新选择缺少的文件')
    await page.unroute('**/api/commissions/*/actions')
    run.selectLibrary('fixture:original')
    await openJob()
    await expect(task.getByLabel('书组名称')).toHaveValue('原库离线输入')
    await expect(task).toContainText('重新选择缺少的文件')
    await expect.poll(() => run.jobs.get(id)?.title).toBe('原库离线输入')
  } finally { await run.close() }
})

test('取消尚有未保存修改的委托后，关闭和重开不再尝试保存', { timeout: 60_000 }, async () => {
  const run = await fixture()
  const { page, base } = run
  const task = dialog(page, '编书委托')
  const id = randomUUID()
  run.jobs.set(id, { ...draft(id, '准备中的委托'), status: 'preparing' })
  let saves = 0
  const openJob = async (label = '编书委托 · 1') => {
    await button(page, label).click()
    await button(page, '查看委托').click()
  }
  try {
    await page.route('**/api/commissions/' + id + '/actions', route => {
      if (route.request().postDataJSON().action !== 'updateDraft') return route.continue()
      saves++
      return route.fulfill({ status: 409, json: { error: '请先返回材料编辑。' } })
    })
    await page.goto(base)
    await openJob()
    await task.getByLabel('书组名称').fill('取消前的本页修改')
    await expect(task.getByRole('alert')).toContainText('草稿保存失败')
    await button(page, '取消委托').click()
    await button(page, '确认取消').click()
    await expect(task.getByText('已取消', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(task).toBeHidden()
    await openJob('编书委托')
    await expect(task.getByText('已取消', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(task).toBeHidden()
    assert.equal(saves, 1)
    assert.equal(run.jobs.get(id)?.title, '准备中的委托')
  } finally { await run.close() }
})

test('旧版 fixture 不探测委托接口，仍可离线试读与查证', { timeout: 75_000 }, async () => {
  const run = await fixture({ feature: false })
  const { page, base } = run
  try {
    await page.goto(base)
    await page.getByRole('link', { name: '开始试读' }).click()
    await button(page, '核验引文 1').first().click()
    await expect(page.locator('mark')).toHaveText(run.sample.group.citations.boat.quote)
    await button(page, '返回读本').click()
    await button(page, '打开精读 Agent').click()
    await expect(page.getByLabel('给 Agent 的消息')).toBeVisible()
    await expect(button(page, '添加原著附件')).toHaveCount(0)
    assert.equal(run.calls.some(call => call.url.includes('/commissions')), false)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})
