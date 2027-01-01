import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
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
import { serviceOrigin, type Commission, type CommissionAction, type Material } from '../shared/commission.js'
import { defaultAgentPreferences, type ModelCatalog, type ModelConfig, type ModelProfile } from '../shared/types.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const runtime = join(root, '.runtime', 'p7', 'ui')
const sample = sampleBundle()
const emptyModel = { baseUrl: '', model: '', hasKey: false }
const systemInfo = {
  appVersion: '1.0.0-rc.1', portable: true, dataLocation: '知墨目录下的「资料」文件夹',
  retrieval: { mode: 'basic', status: 'invalid' },
}
const diagnostics = { ...systemInfo, platform: 'win32', arch: 'x64', node: 'v24.0.0', uptimeSeconds: 4,
  events: [{ time: '2026-12-29T00:00:00.000Z', code: 'started' }] }

let browser: Browser
let fixtureDir: string
let base: string
let close: () => Promise<void>
let state: ReturnType<typeof newState>

function newState() {
  return {
    jobs: new Map<string, Commission>(), uploadNames: [] as string[], actions: [] as CommissionAction[],
    catalog: { defaultId: '', profiles: [] } as ModelCatalog, probe: 0, save: 0, export: 0,
    failProbe: false, failSave: false, failUpload: false, failDiagnostics: false, preferences: { version: 1 },
  }
}

before(async () => {
  await mkdir(runtime, { recursive: true })
  fixtureDir = await mkdtemp(join(runtime, 'vite-'))
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const reader = registerReader(app, db, [sample])
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/api/') && req.headers['x-zhimo'] !== 'studio') {
      return reply.code(403).send({ error: '缺少请求头' })
    }
  })
  app.get('/api/health', async () => ({ app: 'zhimo-studio', commissions: true, offlineReading: true }))
  app.get('/api/model', async () => state.catalog.profiles[0] ?? emptyModel)
  app.get('/api/models', async () => state.catalog)
  app.post<{ Body: ModelConfig }>('/api/models/test', async ({ body }, reply) => {
    state.probe++
    assert.equal(body.baseUrl, 'http://127.0.0.1:1/v1')
    assert.equal(body.model, 'p7-fixture')
    assert.equal(body.key, 'fixture-only')
    if (state.failProbe) {
      state.failProbe = false
      return reply.code(429).send({ error: '测试服务限流，请稍后重试。' })
    }
    return { ok: true }
  })
  app.put<{ Body: ModelProfile }>('/api/models', async ({ body }, reply) => {
    state.save++
    if (state.failSave) {
      state.failSave = false
      return reply.code(507).send({ error: '无法写入模型配置。' })
    }
    const profile: ModelProfile = {
      id: 'p7-model', name: body.name, baseUrl: body.baseUrl, model: body.model, hasKey: true,
      contextWindow: body.contextWindow, maxTokens: body.maxTokens,
      levels: body.levels, defaultThinking: body.defaultThinking, supportsImages: body.supportsImages,
    }
    state.catalog = { defaultId: profile.id, profiles: [profile] }
    return state.catalog
  })
  app.get('/api/ocr', async () => ({ mode: 'off', sharedModel: '', custom: emptyModel }))
  app.get('/api/agent/preferences', async () => defaultAgentPreferences)
  app.get('/api/reading-preferences', async () => state.preferences)
  app.put<{ Body: { version: number } }>('/api/reading-preferences', async ({ body }) => (state.preferences = body))
  app.get('/api/groups/:id/threads', async () => [])
  app.get('/api/hidden-groups', async () => [])
  app.get('/api/groups/:id/removal', async () => ({ revision: 'fixture', generated: false }))
  app.delete<{ Params: { id: string } }>('/api/groups/:id', async ({ params }) => { reader.remove(params.id); return { ok: true } })
  app.post('/api/sample/restore', async () => { reader.install(sampleBundle()); return { ok: true } })
  app.get('/api/commissions', async () => [...state.jobs.values()])
  app.get('/api/commissions/events', async () => [])
  app.get<{ Params: { id: string } }>('/api/commissions/:id', async ({ params }) => state.jobs.get(params.id))
  app.post<{ Body: { title?: string; question?: string; mode: Commission['mode']; fromGroupId?: string } }>('/api/commissions', async ({ body }) => {
    if (body.fromGroupId) assert.equal(body.fromGroupId, sample.group.id)
    const task: Commission = {
      id: crypto.randomUUID(), title: body.title || '测试委托', question: body.question || '', mode: body.mode,
      revision: 0, status: 'draft', stage: 'inspect', materials: body.fromGroupId
        ? sample.group.books.map(book => material(book.title + '.txt', book.id)) : [],
      detail: '', usage: 0, completed: 0, total: 0,
    }
    state.jobs.set(task.id, task)
    return task
  })
  app.addContentTypeParser('application/octet-stream', { parseAs: 'string' }, (_, text, done) => done(null, text))
  app.post<{ Params: { id: string }; Body: string }>('/api/commissions/:id/books', async ({ params, body, headers }, reply) => {
    assert.equal(body, '本地夹具。')
    const name = decodeURIComponent(String(headers['x-file-name']))
    if (state.failUpload && name === '第二份.txt') {
      state.failUpload = false
      return reply.code(503).send({ error: '导入服务暂时不可用。' })
    }
    const task = state.jobs.get(params.id)!
    task.materials.push(material(name, crypto.randomUUID()))
    task.revision++
    state.uploadNames.push(name)
    return task
  })
  app.post<{ Params: { id: string }; Body: CommissionAction & { revision: number } }>('/api/commissions/:id/actions', async ({ params, body }) => {
    const task = state.jobs.get(params.id)!
    if (body.action === 'updateDraft') assert.ok(body.revision >= (task.draftRevision ?? 0) && body.revision <= task.revision)
    else assert.equal(body.revision, task.revision)
    state.actions.push(body)
    task.revision++
    if (body.action === 'updateDraft') {
      const { title, question, mode, selection } = body
      Object.assign(task, { title, question, mode, selection, draftRevision: task.revision })
    } else if (body.action === 'outline') {
      assert.equal(body.selection?.profileId, 'p7-model')
      assert.equal(body.mode, task.mode)
      task.status = 'needs_confirmation'
      task.stage = 'outline'
      task.selection = body.selection
      const profile = state.catalog.profiles[0]
      task.planModel = { name: profile.model, origin: serviceOrigin(profile.baseUrl), thinking: body.selection!.thinking }
      task.ocrSummary = { processed: 0, reused: 0 }
      task.outline = {
        title: task.title, question: body.question,
        books: task.materials.map(book => ({ bookId: book.id, role: '主读', scope: 'excerpt' })),
        sections: Array.from({ length: 3 }, (_, i) => ({ title: `要点 ${i + 1}`, question: '原文如何论述？' })),
      }
      task.outlineVersion = 'plan-v1'
    } else if (body.action === 'confirm') {
      assert.equal(body.outlineVersion, task.outlineVersion)
      task.status = 'running'
      task.stage = 'evidence'
    } else throw new Error('意外的委托操作')
    return task
  })
  app.get('/api/system/info', async () => systemInfo)
  app.get('/api/system/diagnostics', async (_, reply) => {
    if (state.failDiagnostics) {
      state.failDiagnostics = false
      return reply.code(503).send({ error: '暂时无法读取诊断。' })
    }
    return diagnostics
  })
  app.post('/api/system/diagnostics/export', async (_, reply) => {
    state.export++
    if (state.export === 1) return reply.code(507).send({ error: '暂时无法导出诊断。' })
    return reply.header('Content-Disposition', 'attachment; filename="fixture.json"').send(diagnostics)
  })
  const backend = await app.listen({ port: 0, host: '127.0.0.1' })
  const frontend = createHttpServer()
  const vite = await createServer({
    root, configFile: false, cacheDir: fixtureDir, plugins: [react()],
    optimizeDeps: { entries: ['index.html'], include: ['@xyflow/react', '@dagrejs/dagre',
      '@assistant-ui/react', '@floating-ui/dom', '@streamdown/math', '@streamdown/mermaid',
      'dompurify', 'katex', 'streamdown/core', 'diff'] },
    server: { middlewareMode: true, hmr: { server: frontend }, watch: null, proxy: { '/api': backend } },
  })
  frontend.on('request', vite.middlewares)
  frontend.listen(0, '127.0.0.1')
  await once(frontend, 'listening')
  const address = frontend.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}`
  close = async () => {
    await new Promise<void>((resolve, reject) => frontend.close(error => error ? reject(error) : resolve()))
    await vite.close()
    await app.close()
    db.close()
  }
  try { browser = await chromium.launch({ channel: 'chrome' }) }
  catch { browser = await chromium.launch() }
})

after(async () => {
  await browser?.close()
  await close?.()
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true })
})

function material(name: string, id: string): Material {
  return { id, name, title: name, author: '', format: 'txt', status: 'ready', characters: 8, recognized: [], issues: [] }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
async function openPage(width = 1366, height = 850, deviceScaleFactor = 1) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor, acceptDownloads: true })
  await context.route('**/*', request => request.request().url().startsWith(base + '/') ? request.continue() : request.abort())
  return { context, page: await context.newPage() }
}

test('P7 从示例或拖入原著走到一次确认，探测、保存及上传失败后保留进度', { timeout: 100_000 }, async () => {
  for (const source of ['sample', 'drop'] as const) {
    state = newState()
    state.failUpload = state.failProbe = state.failSave = source === 'drop'
    const { context, page } = await openPage(source === 'drop' ? 390 : 1366)
    try {
      if (source === 'drop') {
        await page.route('**/api/health', route => route.fulfill({ json: {
          app: 'zhimo-studio', commissions: true, offlineReading: true, shelfCodex: true,
        } }))
        await page.route('**/api/agent/codex/selection', route => route.fulfill({ json: {} }))
      }
      await page.goto(base)
      await expect(page.getByRole('link', { name: '开始试读' })).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      if (source === 'sample') await button(page, `用《${sample.group.title}》的原著新建委托`).click()
      else {
        await expect(button(page, '新建书组')).toBeVisible()
        const transfer = await page.evaluateHandle(() => {
          const files = new DataTransfer()
          for (const name of ['第一份.txt', '第二份.txt']) files.items.add(new File(['本地夹具。'], name))
          return files
        })
        await page.locator('.shelf-screen').dispatchEvent('drop', { dataTransfer: transfer })
        await transfer.dispose()
        await page.getByRole('radio', { name: '深度精读' }).check()
      }
      const task = dialog(page, '编书委托')
      const question = source === 'sample' ? '何时请教别人？' : '两篇如何对读？'
      await task.getByLabel('想读懂什么？（可选）').fill(question)
      await task.getByRole('button', { name: '前往 API 设置' }).click()
      const quick = dialog(page, '设置')
      await expect(quick.getByRole('button', { name: '模型服务' })).toHaveAttribute('aria-pressed', 'true')
      await quick.getByLabel('接口地址').fill('http://127.0.0.1:1/v1')
      await quick.getByLabel('模型名称').fill('p7-fixture')
      await quick.getByLabel('API 密钥').fill('fixture-only')
      await button(page, '测试连接').click()
      if (source === 'drop') {
        await expect(quick.getByRole('alert')).toContainText('测试服务限流')
        assert.equal(state.save, 0)
        await button(page, '测试连接').click()
      }
      await expect(quick.getByRole('status')).toContainText('连接成功')
      await button(page, '保存设置').click()
      if (source === 'drop') {
        await expect(quick.getByRole('alert')).toContainText('无法写入模型配置')
        await button(page, '保存设置').click()
        assert.equal(state.probe, 2)
      }
      await expect(quick).toHaveCount(0)
      await expect(task.getByLabel('想读懂什么？（可选）')).toHaveValue(question)
      await expect(task).toContainText(source === 'sample' ? sample.group.books[0].title : '第二份.txt')
      if (source === 'drop') {
        await expect(task.getByRole('alert')).toContainText('导入服务暂时不可用')
        await expect(button(page, '拟定研究计划')).toBeDisabled()
        await button(page, '重试上传（1）').click()
        await expect(task).toContainText('第二份.txt')
        assert.deepEqual(state.uploadNames, ['第一份.txt', '第二份.txt'])
        await expect(button(page, '拟定研究计划')).toBeDisabled()
        await button(page, '使用 API · p7-fixture').click()
        await expect(task.getByLabel('API 密钥')).toHaveCount(0)
      }
      await expect(task.getByLabel('想读懂什么？（可选）')).toHaveValue(question)
      await expect(task).toContainText('短篇可能整篇发送')
      assert.ok(state.actions.every(action => action.action === 'updateDraft'))
      await button(page, '拟定研究计划').click()
      const plan = task.getByRole('region', { name: '研究计划' })
      await expect(plan).toContainText(source === 'sample' ? '检索得到的原著片段' : '原著会分段发送')
      await expect(plan).toContainText('p7-fixture')
      await expect(plan).toContainText('模型服务商可能对请求收费')
      assert.deepEqual(state.actions.map(action => action.action).filter(action => action !== 'updateDraft'), ['outline'])
      await button(page, '开始研究').click()
      await expect(task).toContainText('研究中')
      assert.deepEqual(state.actions.map(action => action.action).filter(action => action !== 'updateDraft'), ['outline', 'confirm'])
      assert.equal(state.jobs.size, 1)
      await page.goto(base + '/?view=tasks')
      await expect(dialog(page, '编书委托')).toContainText('研究中')
      await page.keyboard.press('Escape')
      await expect(page).toHaveURL(base + '/')
    } finally { await context.close() }
  }
})

test('P7 关于与托盘诊断可重试，预览后显式导出', { timeout: 50_000 }, async () => {
  state = newState()
  state.failDiagnostics = true
  const { context, page } = await openPage(390, 720)
  try {
    await page.goto(base)
    await button(page, '关于').click()
    const about = dialog(page, '关于知墨')
    await expect(about).toContainText('本机基础检索')
    await expect(about).toContainText('已回退')
    await expect(about.getByRole('link', { name: '隐私说明' })).toHaveAttribute('href', '/help/privacy.html')
    await expect(about.getByRole('link', { name: '使用说明' })).toHaveAttribute('href', '/help/guide.html')
    await expect(about.getByRole('link', { name: '第三方许可' })).toHaveAttribute('href', '/help/licenses.txt')
    await expect(about).toContainText('荀子《劝学》')
    await button(page, '诊断与导出').click()
    await expect(page).toHaveURL(base + '/?view=diagnostics')
    await expect(page.getByRole('alert')).toContainText('暂时无法读取诊断')
    await expect(button(page, '导出诊断')).toBeDisabled()
    await button(page, '重试').click()
    await expect(page.getByLabel('诊断预览')).toContainText('started')
    assert.equal(state.export, 0)
    await button(page, '导出诊断').click()
    await expect(page.getByRole('alert')).toContainText('暂时无法导出诊断')
    const event = page.waitForEvent('download')
    await button(page, '导出诊断').click()
    const download = await event
    assert.equal(download.suggestedFilename(), '知墨诊断.json')
    assert.deepEqual(JSON.parse(await readFile((await download.path())!, 'utf8')), diagnostics)
    await page.goto(base + '/?view=diagnostics')
    await expect(page.getByLabel('诊断预览')).toContainText('1.0.0-rc.1')
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(base + '/')
  } finally { await context.close() }
})

test('P7 试读、出处、延迟图形与多视口布局', { timeout: 120_000 }, async () => {
  state = newState()
  for (const [width, height, scale] of [
    [1920, 1080, 1], [1366, 768, 1], [1330, 850, 1], [1024, 768, 1], [390, 720, 1],
    [Math.floor(1366 / 1.25), Math.floor(900 / 1.25), 1.25],
    [Math.floor(1366 / 1.5), Math.floor(900 / 1.5), 1.5],
  ]) {
    const { context, page } = await openPage(width, height, scale)
    const requests = new Set<string>()
    page.on('request', request => requests.add(new URL(request.url()).pathname))
    try {
      await page.goto(base)
      const read = page.getByRole('link', { name: /^(开始试读|继续阅读)$/ })
      await expect(read).toBeInViewport()
      const reuse = page.getByRole('button', { name: `用《${sample.group.title}》的原著新建委托` })
      await expect(reuse).toBeInViewport({ ratio: 1 })
      assert.ok(await reuse.evaluate(element => {
        const { left, top, width, height } = element.getBoundingClientRect()
        return element.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      }))
      await verifyWidth(page, width)
      if (process.env.ZHIMO_P7_UI_SCREENSHOTS === '1') await page.screenshot({ path: join(runtime, `shelf-${width}-${scale}.png`) })
      await read.click()
      await expect(page.getByRole('heading', { name: sample.group.title })).toBeVisible()
      await verifyWidth(page, width)
      assert.ok(![...requests].some(path => /\/web\/(graph\.tsx|workbench\/(graph-canvas|report-graph)\.tsx)$|@xyflow|@dagrejs/.test(path)))
      if (width !== 390) continue
      await page.locator('.reading-sample-sources summary').click()
      await expect(page.getByRole('link', { name: /韩愈《师说》/ })).toBeVisible()
      await button(page, '核验引文 1').first().click()
      await expect(page.locator('.source-paper mark')).toHaveText(sample.group.citations.boat.quote)
      await button(page, '返回读本').click()
      await expect(page.locator('.source-paper')).toHaveCount(0)
      await button(page, '概念索引').click()
      await button(page, '关系图').click()
      await expect(page.locator('.react-flow')).toBeVisible()
      assert.ok(requests.has('/web/graph.tsx'))
      await verifyWidth(page, width)
      await page.keyboard.press('Escape')
      await page.getByRole('link', { name: '书架', exact: true }).click()
      await button(page, '管理书组').click()
      await button(page, `移除 ${sample.group.title}`).click()
      await button(page, '确认移除').click()
      await expect(read).toHaveCount(0)
      await button(page, '恢复公版示例').click()
      await button(page, '关闭管理书组').click()
      await expect(read).toBeVisible()
    } finally { await context.close() }
  }
})

async function verifyWidth(page: Page, width: number) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
}
