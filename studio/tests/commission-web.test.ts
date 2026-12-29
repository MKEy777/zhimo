import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
import { sampleBundle } from '../server/sample.js'
import type { Commission, CommissionAction, Material, MaterialPreview } from '../shared/commission.js'
import { defaultAgentPreferences, type ModelProfile, type OcrConfig, type OcrInfo } from '../shared/types.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/Q0AAAAASUVORK5CYII=', 'base64')
const model: ModelProfile = {
  id: 'mock-model', name: '测试主模型', model: 'no-network-fixture', baseUrl: 'http://127.0.0.1:1/v1',
  hasKey: false, contextWindow: 200000, maxTokens: 4096, levels: { high: 'high' }, defaultThinking: 'off', supportsImages: true,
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

before(async () => {
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { browser = await chromium.launch({ headless: true }) }
})
after(async () => { await browser?.close() })

async function fixture({ feature = true, dropStream = false }: { feature?: boolean; dropStream?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'zhimo-commission-web-'))
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const sample = sampleBundle()
  const sampleId = sample.group.id
  const reader = registerReader(app, db, [sample])
  const jobs = new Map<string, Commission>()
  const operations = new Map<string, Action[]>()
  const calls: { method: string; url: string }[] = []
  const creation: unknown[] = []
  const uploads: { name: string; body: string; replace?: string }[] = []
  const connections = new Set<NodeJS.WritableStream>()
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
    product.group.title = publication.title
    product.group.chapters[0].id = 'ch00'
    const citation = product.group.citations.boat
    const source = product.sources.find(item => item.id === citation.sourceId)!
    Object.assign(source.blocks[citation.block], { page: 2, ocr: true })
    reader.install(product)
    return changeJob(id, { status: 'published', stage: 'publish', detail: '读本已发布。', completed: 3, total: 3 })
  }
  app.addHook('onRequest', async (request, reply) => {
    calls.push({ method: request.method, url: request.url })
    if (request.headers['x-zhimo'] !== 'studio') return reply.code(403).send({ error: '缺少请求头' })
  })
  app.get('/api/health', async () => ({ app: 'zhimo-studio', ...(feature ? { commissions: true } : {}) }))
  app.get('/api/reading-preferences', async () => ({ version: 1 }))
  app.put('/api/reading-preferences', async ({ body }) => body)
  app.get('/api/model', async () => model)
  app.get('/api/models', async () => ({ defaultId: model.id, profiles: [model] }))
  app.get('/api/agent/preferences', async () => defaultAgentPreferences)
  app.get('/api/ocr', async () => ocr)
  app.put<{ Body: OcrConfig }>('/api/ocr', async ({ body }) => {
    if (body.mode === 'shared') ocr = { ...ocr, mode: 'shared', sharedModel: body.model, profileId: body.profileId }
    return ocr
  })
  app.get('/api/groups/:id/threads', async () => [])
  if (feature) {
    app.get('/api/skills', async () => [])
    app.get('/api/commissions', async () => { listing++; return [...jobs.values()] })
    app.get('/api/commissions/events', async (_, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      reply.raw.write(`data: ${JSON.stringify([...jobs.values()])}\r\n\r\n`)
      if (dropStream) { reply.raw.end(); return }
      connections.add(reply.raw)
      reply.raw.once('close', () => connections.delete(reply.raw))
    })
    app.post<{ Body: { title?: string; question?: string } }>('/api/commissions', async ({ body }) => {
      creation.push(body)
      const task = draft(crypto.randomUUID(), body.title, body.question)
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
      uploads.push({ name, body: request.body.toString(), replace })
      const task = jobs.get(id)!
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
    app.post<{ Params: { id: string }; Body: Action }>('/api/commissions/:id/actions', async ({ params: { id }, body }) => {
      const task = jobs.get(id)!
      assert.equal(body.revision, task.revision)
      assert.match(body.operationId, /^[\da-f-]{36}$/)
      const logged = operations.get(id) ?? []
      assert.ok(logged.every(previous => previous.operationId !== body.operationId))
      operations.set(id, [...logged, body])
      switch (body.action) {
        case 'decide': {
          const book = task.materials.find(item => item.id === body.bookId)!
          book.issues.find(issue => issue.id === body.issueId)!.decision = body.decision
          book.status = book.issues.some(issue => !issue.page && issue.decision === 'skip') ? 'skipped' : 'ready'
          inspectState(task)
          return changeJob(id, {})
        }
        case 'retryBook': return changeJob(id, { detail: '已重试单书。' })
        case 'outline': return changeJob(id, { status: 'needs_confirmation', stage: 'outline', question: body.question,
          selection: body.selection, outline: { ...publication, question: body.question }, outlineVersion: 'v1', estimatedMinutes: [2, 4] })
        case 'revise': return changeJob(id, { outline: { ...publication, question: body.question ?? task.question, title: '修订后的计划' }, outlineVersion: 'v2' })
        case 'confirm':
          assert.equal(body.outlineVersion, task.outlineVersion)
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
  const vite = await createServer({ root: studio, configFile: false, plugins: [react()], cacheDir: join(dir, 'vite'),
    optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff'] },
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: backend } }, hmr: false, watch: null } })
  await vite.listen()
  const address = vite.httpServer?.address()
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
    close: async () => {
      await context.close()
      for (const connection of connections) connection.end()
      await vite.close()
      await app.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    } }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })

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
    await button(page, '创建书组').click()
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
    await button(page, model.name).click()
    await dialog(page, '研究模型').getByLabel('思考等级').selectOption('high')
    await button(page, '使用此模型').click()
    await task.getByLabel('想读懂什么？（可选）').fill(publication.question)
    await button(page, '拟定研究计划').click()
    const plan = task.getByRole('region', { name: '研究计划' })
    await expect(plan).toContainText('预计 2–4 分钟')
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
    await button(page, '创建书组').click()
    await expect(task).toContainText('独立材料.txt')
    assert.deepEqual(run.creation, [{ question: '两本原著如何互相印证？', mode: 'light' }])
    assert.equal(run.calls.some(call => call.url.endsWith('/agent')), false)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
    assert.deepEqual(run.errors, [])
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
