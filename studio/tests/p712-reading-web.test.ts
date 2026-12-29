import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect, type Browser, type Page } from '@playwright/test'
import staticFiles from '@fastify/static'
import react from '@vitejs/plugin-react'
import Fastify, { type FastifyInstance } from 'fastify'
import { build, type Manifest } from 'vite'
import { hasAnnotations, noteSearchRows, registerAnnotations } from '../server/annotations/index.js'
import { registerReader } from '../server/reader.js'
import { registerReportGraph } from '../server/report-graph.js'
import { sampleBundle } from '../server/sample.js'
import { registerSearch } from '../server/search/index.js'
import { defaultAgentPreferences } from '../shared/types.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const sample = sampleBundle()
sample.group.workbench = true
const report = sampleBundle()
const wideTitle = 'SyntheticReadingTitle'.repeat(20) + ' · 合成长书名'
report.group = { ...report.group, id: 'synthetic-report', title: wideTitle, sample: false, format: 'report', workbench: true }
const attachedConcept = report.group.concepts.find(concept => concept.links.length) || report.group.concepts[0]
attachedConcept.artifactId = 'test-flowchart'

const searchModule = 'web/search/index.tsx'
const notesModule = 'web/annotations/index.tsx'
const agentModule = 'web/agent.tsx'
const conceptModule = 'web/graph.tsx'
const reportModule = 'web/workbench/report-graph.tsx'
const canvasModule = 'web/workbench/graph-canvas.tsx'
const mermaidModule = 'web/workbench/mermaid-view.tsx'
const onDemand = [searchModule, notesModule, agentModule, conceptModule, reportModule, canvasModule, mermaidModule]

let dir: string
let base: string
let manifest: Manifest
let mermaidRuntime: string
let browser: Browser
let app: FastifyInstance
let db: DatabaseSync
let sendPublished: (() => void) | undefined
let published = false

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zhimo-p712-reading-'))
  const outDir = join(dir, 'dist')
  await mkdir(outDir)
  await build({ root, configFile: false, cacheDir: join(dir, 'vite-cache'), logLevel: 'warn',
    plugins: [react(), {
      name: 'reading-resource-audit',
      generateBundle(_, files) {
        for (const file of Object.values(files)) {
          if (file.type === 'chunk' && Object.keys(file.modules).some(id =>
            id.replaceAll('\\', '/').endsWith('/mermaid/dist/mermaid.core.mjs'))) mermaidRuntime = '/' + file.fileName
        }
      },
    }],
    build: { outDir, manifest: true, emptyOutDir: false },
  })
  manifest = JSON.parse(await readFile(join(outDir, '.vite', 'manifest.json'), 'utf8')) as Manifest
  assert.ok(mermaidRuntime, 'Mermaid 运行时应有独立的输出资源')

  db = new DatabaseSync(':memory:')
  app = Fastify()
  app.addHook('onRequest', async (_req, reply) => { reply.header('X-Zhimo-Library', 'reading-fixture') })
  const getBundle = registerReader(app, db, [sample, report], (id, chapter, block) => hasAnnotations(db, id, chapter, block))
  registerAnnotations(app, db, getBundle)
  registerSearch(app, getBundle, id => noteSearchRows(db, id))
  registerReportGraph(app, getBundle)
  app.get('/api/groups/synthetic-report/artifacts/test-flowchart', () => ({
    id: 'test-flowchart', title: '合成流程图', citations: [],
    content: { kind: 'mermaid', text: 'flowchart LR\nA[阅读] --> B[核验]' },
  }))
  app.get('/api/health', () => ({ app: 'zhimo-studio', offlineReading: true, commissions: true }))
  app.get('/api/model', () => ({ hasKey: false }))
  app.get('/api/models', () => ({ defaultId: '', profiles: [] }))
  app.get('/api/agent/preferences', () => defaultAgentPreferences)
  app.get('/api/ocr', () => ({}))
  app.get('/api/reading-preferences', () => ({ version: 1 }))
  app.put('/api/reading-preferences', () => ({ version: 1 }))
  function tasks() {
    return [{ id: 'synthetic-report', title: wideTitle, format: 'report', revision: published ? 2 : 1, status: published ? 'published' : 'running' }]
  }
  app.get('/api/commissions', tasks)
  app.get('/api/commissions/events', (_req, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' })
    reply.raw.write(': ready\n\n')
    const publish = () => {
      published = true
      reply.raw.write('data: ' + JSON.stringify(tasks()) + '\n\n')
    }
    sendPublished = publish
    reply.raw.on('close', () => { if (sendPublished === publish) sendPublished = undefined })
  })
  await app.register(staticFiles, { root: outDir, cacheControl: false })
  const block = sample.group.chapters[0].blocks[0]
  const response = await app.inject({ method: 'POST', url: '/api/groups/learning/annotations', payload: {
    kind: 'note', body: '合成批注', opId: crypto.randomUUID(),
    target: { kind: 'reader', chapterId: 'borrow', blockId: block.id, from: 0, to: 5, text: block.text.slice(0, 5) },
  } })
  assert.equal(response.statusCode, 201, response.body)
  base = await app.listen({ host: '127.0.0.1', port: 0 })
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { browser = await chromium.launch({ headless: true }) }
}, { timeout: 120_000 })

after(async () => {
  await browser?.close()
  await app?.close()
  db?.close()
  if (dir) await rm(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
})

function trace(page: Page) {
  const requests: string[] = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  return requests
}

function requested(requests: string[], module: string) {
  const entry = manifest[module]
  assert.ok(entry, module)
  return requests.includes('/' + entry.file)
}

async function resourceSnapshot(page: Page, start: number) {
  return page.evaluate(since => {
    const network = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
    const assets = network.filter(entry => entry.startTime >= since && new URL(entry.name).pathname.startsWith('/assets/') &&
      /\.(css|js)$/.test(new URL(entry.name).pathname))
    return {
      ms: Math.round(performance.now() - since),
      assets: assets.map(entry => new URL(entry.name).pathname.split('/').at(-1)),
      bytes: assets.reduce((total, entry) => total + entry.encodedBodySize, 0),
    }
  }, start)
}

async function noHorizontalOverflow(page: Page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('.reader-topbar button')].every(button => {
      const bounds = button.getBoundingClientRect()
      return !bounds.width || (bounds.left >= 0 && bounds.right <= innerWidth + 1)
    })), true)
}

test('生产资源按需加载，五种宽度保留公版阅读、窄屏焦点和 Esc 返回', { timeout: 85_000 }, async t => {
  for (const width of [1920, 1366, 1330, 1024, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } })
    try {
      const requests = trace(page)
      await page.goto(base + '/#read/learning')
      const search = page.getByRole('button', { name: '全文检索', exact: true })
      const notes = page.getByRole('button', { name: '笔记与划线', exact: true })
      const concept = page.getByRole('button', { name: '概念索引' })
      const mark = page.getByRole('button', { name: '查看本段 1 条划线和笔记' })
      await expect(mark).toBeVisible()
      await expect(search).toBeVisible()
      await noHorizontalOverflow(page)
      for (const module of onDemand) assert.equal(requested(requests, module), false, module)
      assert.ok(!requests.includes(mermaidRuntime), '正文首屏无需 Mermaid 运行时')
      assert.ok(requests.includes('/api/groups/learning/annotations/marks'))
      assert.ok(!requests.includes('/api/groups/learning/annotations'))
      assert.ok(!requests.includes('/api/groups/learning/search/facets'))
      const initial = await resourceSnapshot(page, 0)

      const searchAt = await page.evaluate(() => performance.now())
      await search.click()
      const input = page.getByRole('searchbox', { name: '搜索当前书组' })
      await expect(input).toBeFocused()
      assert.ok(requested(requests, searchModule))
      assert.equal(requested(requests, notesModule), false)
      await noHorizontalOverflow(page)
      const firstSearch = await resourceSnapshot(page, searchAt)
      await page.keyboard.press('Escape')
      await expect(search).toBeFocused()

      const notesAt = await page.evaluate(() => performance.now())
      await mark.focus()
      await mark.press('Enter')
      await expect(page.getByRole('heading', { name: '笔记与划线' })).toBeVisible()
      assert.ok(requested(requests, notesModule))
      await noHorizontalOverflow(page)
      const firstNotes = await resourceSnapshot(page, notesAt)
      await page.keyboard.press('Escape')
      await expect(mark).toBeFocused()
      await expect(notes).toHaveAttribute('aria-expanded', 'false')

      await concept.click()
      await expect(page.getByRole('button', { name: '概念列表' })).toBeVisible()
      assert.equal(requested(requests, conceptModule), false)
      const conceptAt = await page.evaluate(() => performance.now())
      await page.getByRole('button', { name: '关系图', exact: true }).click()
      await expect(page.locator('.graph-canvas .react-flow')).toBeVisible()
      assert.ok(requested(requests, conceptModule))
      assert.equal(requested(requests, canvasModule), false)
      const firstGraph = await resourceSnapshot(page, conceptAt)
      assert.ok(!requests.includes(mermaidRuntime), '概念图无需 Mermaid 运行时')
      await page.keyboard.press('Escape')
      await expect(concept).toBeFocused()
      const spine = page.getByRole('button', { name: '试读卷主干图' })
      await spine.click()
      const graph = page.getByRole('dialog', { name: /试读卷主干图/ })
      const cites = graph.locator('.wb-graph-node.is-cite')
      await expect(cites).toHaveCount(Object.keys(sample.group.citations).length)
      await expect(graph.locator('.wb-graph-node.is-gap')).toHaveCount(0)
      await cites.filter({ hasText: '舟楫' }).click()
      await graph.getByRole('button', { name: '核验原文出处' }).click()
      await expect(page.locator('.source-target mark')).toHaveText(sample.group.citations.boat.quote)
      await page.keyboard.press('Escape')
      await expect(graph).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(spine).toBeFocused()
      assert.equal(requested(requests, agentModule), false)
      const agentAt = await page.evaluate(() => performance.now())
      const openAgent = page.getByRole('button', { name: '打开精读 Agent' })
      await openAgent.click()
      const compose = page.getByLabel('给 Agent 的消息')
      await expect(compose).toBeFocused()
      assert.ok(requested(requests, agentModule))
      const firstAgent = await resourceSnapshot(page, agentAt)
      await compose.fill('未发出的本地草稿')
      await page.getByRole('button', { name: '展开 Agent 工作台' }).click()
      await expect(page.getByRole('button', { name: '返回精读' })).toBeFocused()
      await expect(compose).toHaveValue('未发出的本地草稿')
      await page.keyboard.press('Escape')
      await expect(page.getByRole('button', { name: '收起 Agent' })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(openAgent).toBeFocused()
      await noHorizontalOverflow(page)
      t.diagnostic(JSON.stringify({ width, initial, firstSearch, firstNotes, firstGraph, firstAgent }))
    } finally { await page.close() }
  }
})

test('长报告书名和主干图按需加载，成书通知不改变正在阅读的位置', { timeout: 30_000 }, async t => {
  for (const width of [1366, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 760 } })
    try {
      const requests = trace(page)
      await page.goto(base + '/#read/synthetic-report')
      await expect(page.getByRole('heading', { name: wideTitle, exact: true })).toBeVisible()
      await noHorizontalOverflow(page)
      const graph = page.getByRole('button', { name: '报告主干图' })
      await expect(graph).toBeVisible()
      assert.equal(requested(requests, reportModule), false)
      assert.equal(requested(requests, canvasModule), false)
      const reportAt = await page.evaluate(() => performance.now())
      await graph.click()
      await expect(page.getByRole('region', { name: '报告主干图画布' })).toBeVisible()
      await expect(page.getByRole('button', { name: /^关闭报告主干图/ })).toBeInViewport()
      assert.ok(requested(requests, reportModule))
      assert.ok(requested(requests, canvasModule))
      assert.ok(!requests.includes(mermaidRuntime), '报告主干图无需 Mermaid 运行时')
      t.diagnostic(JSON.stringify({ width, firstReportGraph: await resourceSnapshot(page, reportAt) }))
      await page.keyboard.press('Escape')
      await expect(graph).toBeFocused()
      const mermaidAt = await page.evaluate(() => performance.now())
      await page.getByRole('button', { name: '概念索引' }).click()
      await expect(page.locator('.wb-mermaid-canvas svg')).toBeVisible()
      assert.ok(requested(requests, mermaidModule))
      assert.ok(requests.includes(mermaidRuntime))
      t.diagnostic(JSON.stringify({ width, firstMermaid: await resourceSnapshot(page, mermaidAt) }))
    } finally { await page.close() }
  }
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } })
  try {
    await page.goto(base + '/#read/learning')
    const reading = page.getByRole('main', { name: '读本正文' })
    await expect(reading).toBeVisible()
    await expect.poll(() => Boolean(sendPublished)).toBe(true)
    await reading.focus()
    const persisted = page.waitForResponse(response => response.url().endsWith('/progress') && response.request().method() === 'PUT')
    await reading.evaluate(element => { element.scrollTop = 440 })
    assert.equal((await persisted).ok(), true)
    const scroll = await reading.evaluate(element => element.scrollTop)
    sendPublished?.()
    await expect(page.getByRole('complementary', { name: '成书通知', exact: true })).toBeVisible()
    await expect(reading).toBeFocused()
    assert.equal(await reading.evaluate(element => element.scrollTop), scroll)
    await noHorizontalOverflow(page)
    await page.getByRole('button', { name: '关闭成书通知' }).click()
    assert.equal(await reading.evaluate(element => element.scrollTop), scroll)
    await page.reload()
    await expect.poll(() => reading.evaluate((element, expected) => Math.abs(element.scrollTop - expected), scroll)).toBeLessThan(36)
  } finally { await page.close() }
})

test('位置落在段落之间时重开仍保留可见行，直接打开工作台加载失败也能返回阅读', { timeout: 25_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 840 } })
  try {
    await page.goto(base + '/#read/learning')
    const box = page.getByRole('main', { name: '读本正文' })
    await expect(box).toBeVisible()
    const saved = page.waitForResponse(response => response.url().endsWith('/progress') &&
      response.request().method() === 'PUT' && response.request().postDataJSON().relativeTop > 48)
    const before = await box.evaluate(node => {
      const section = node.querySelector<HTMLElement>('[data-reading-block="puzzle"]')!
      node.scrollTop += section.getBoundingClientRect().top - node.getBoundingClientRect().top - 80
      return node.scrollTop
    })
    assert.equal((await saved).ok(), true)
    await page.reload()
    await expect.poll(() => box.evaluate(node => node.scrollTop)).toBe(before)
    await page.route('**/' + manifest[agentModule].file, route => route.abort())
    await page.goto(base + '/#work/learning')
    await expect(page.getByRole('alert').filter({ hasText: '精读 Agent加载失败' })).toBeVisible()
    await page.getByRole('button', { name: '返回精读' }).click()
    await page.getByRole('button', { name: '收起 Agent' }).click()
    await expect(box).toBeVisible()
    await expect(page.getByRole('button', { name: '打开精读 Agent' })).toBeFocused()
  } finally { await page.close() }
})

test('分块失败时保留正文，可重试或重新载入后打开面板', { timeout: 25_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
  try {
    const path = '/' + manifest[searchModule].file
    let blocked = true
    await page.route('**' + path, route => blocked ? route.abort() : route.continue())
    await page.goto(base + '/#read/learning')
    const search = page.getByRole('button', { name: '全文检索', exact: true })
    await search.click()
    const failure = page.getByRole('alert').filter({ hasText: '全文检索加载失败' })
    await expect(failure).toBeVisible()
    await expect(page.locator('.reading-title h1')).toHaveText(sample.group.title)
    blocked = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    const input = page.getByRole('searchbox', { name: '搜索当前书组' })
    await expect(failure.or(input)).toBeVisible()
    if (await failure.isVisible()) {
      await Promise.all([page.waitForEvent('load'), failure.getByRole('button', { name: '重新载入页面' }).click()])
      await search.click()
    }
    await expect(input).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(search).toBeFocused()
  } finally { await page.close() }
})

test('桌面阅读首次发送选区后，Agent 分块加载完成时聚焦输入框', { timeout: 20_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1330, height: 850 } })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    await page.route('**/' + manifest[agentModule].file, async route => {
      await held
      await route.continue()
    })
    await page.goto(base + '/#read/learning')
    const reading = page.getByRole('main', { name: '读本正文' })
    await reading.focus()
    await page.locator('[data-reading-block="decision"] [data-reading-text]').evaluate(element => {
      const range = document.createRange()
      range.setStart(element.firstChild!, 0)
      range.setEnd(element.firstChild!, 6)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    const request = page.waitForRequest(url => new URL(url.url()).pathname.endsWith('/' + manifest[agentModule].file))
    await page.getByRole('button', { name: '发送到对话', exact: true }).click()
    await request
    release()
    await expect(page.getByLabel('给 Agent 的消息')).toBeFocused()
  } finally { release(); await page.close() }
})

test('首次划线按需加载并保存，保持正文焦点且不打开笔记面板', { timeout: 20_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1330, height: 850 } })
  try {
    const requests = trace(page)
    const lists: string[] = []
    page.on('request', request => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/groups/learning/annotations') lists.push(request.url())
    })
    await page.goto(base + '/#read/learning')
    const reading = page.getByRole('main', { name: '读本正文' })
    await reading.focus()
    const target = page.locator('[data-reading-block="decision"] [data-reading-text]')
    await target.evaluate(element => {
      const node = element.firstChild!
      const selection = window.getSelection()!
      const range = document.createRange()
      range.setStart(node, 0)
      range.setEnd(node, 6)
      selection.removeAllRanges()
      selection.addRange(range)
    })
    assert.equal(requested(requests, notesModule), false)
    await page.getByRole('button', { name: '划线', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: '已保存黄色划线' })).toBeVisible()
    await expect(target.locator('.reading-ink')).toHaveText('你可以再从头')
    assert.ok(requested(requests, notesModule))
    assert.deepEqual(lists, [])
    await expect(reading).toBeFocused()
    await expect(page.getByRole('complementary', { name: '笔记与划线面板' })).toBeHidden()
  } finally { await page.close() }
})

test('冷加载连续划线按顺序保存，分块中断重载与回执丢失不会漏存或重复', { timeout: 35_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1330, height: 850 } })
  let resume!: () => void
  const released = new Promise<void>(resolve => { resume = resolve })
  const posts: { opId: string; target: { from: number; to: number } }[] = []
  try {
    await page.route('**/' + manifest[notesModule].file, async route => {
      await released
      return route.abort()
    }, { times: 1 })
    await page.route('**/api/groups/learning/annotations', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      posts.push(route.request().postDataJSON())
      if (posts.length !== 1) return route.continue()
      assert.equal((await route.fetch()).status(), 201)
      return route.fulfill({ status: 503, json: { error: '合成回执中断' } })
    })
    await page.goto(base + '/#read/learning')
    const target = page.locator('[data-reading-block="record"] [data-reading-text]')
    for (const [from, to] of [[0, 3], [4, 6]]) {
      await target.evaluate((el, offsets) => {
        const range = document.createRange()
        range.setStart(el.firstChild!, offsets[0])
        range.setEnd(el.firstChild!, offsets[1])
        window.getSelection()!.removeAllRanges()
        window.getSelection()!.addRange(range)
      }, [from, to])
      await page.getByRole('button', { name: '划线', exact: true }).click()
      await expect(page.getByRole('status').filter({ hasText: '正在打开笔记与划线' })).toBeVisible()
    }
    assert.equal(posts.length, 0)
    resume()
    const failure = page.getByRole('alert').filter({ hasText: '笔记与划线加载失败' })
    await Promise.all([page.waitForEvent('load'), failure.getByRole('button', { name: '重新载入页面' }).click()])
    const error = page.getByRole('alert').filter({ hasText: '合成回执中断' })
    await expect(error).toBeVisible()
    assert.equal(posts.length, 1)
    await error.getByRole('button', { name: '重试' }).click()
    await expect.poll(() => posts.map(({ target }) => [target.from, target.to])).toEqual([[0, 3], [0, 3], [4, 6]])
    assert.equal(posts[0].opId, posts[1].opId)
    assert.notEqual(posts[0].opId, posts[2].opId)
    await expect(target.locator('.reading-ink')).toHaveCount(2)
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('zhimo:highlights:'))), false)
    const { marks } = (await app.inject('/api/groups/learning/annotations/marks')).json()
    assert.equal(marks.filter((mark: { blockId: string }) => mark.blockId === 'record').length, 2)
  } finally { resume(); await page.close() }
})
