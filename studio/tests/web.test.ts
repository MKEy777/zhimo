import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'
import type { Browser, Locator, Page } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer } from 'vite'
import { registerReader } from '../server/reader.js'
import { registerCodex } from '../server/agent/provider-routes.js'
import type { AgentProvider } from '../server/agent/provider.js'
import { codexTrialModel } from '../shared/agent-provider.js'
import { sampleBundle } from '../server/sample.js'
import { loadLegacy } from '../server/library/index.js'
import type { BrowserSettingsSnapshot } from '../shared/backup.js'
import { defaultAgentPreferences, type AgentPreferences, type OcrConfig, type OcrInfo } from '../shared/types.js'
import type { AgentEvent, AgentRequest, Message, ModelConfig, ModelCatalog, ModelInfo, ModelProfile,
  ModelSelection, Passage, ReadingBundle, ReadingPosition, Thread } from '../shared/types.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const evidence = process.env.ZHIMO_WEB_EVIDENCE || resolve(studio, '.runtime/web')
const unconfigured: ModelInfo = { baseUrl: '', model: '', hasKey: false }
let browser: Browser
let legacy: ReadingBundle[] = []

before(async () => {
  mkdirSync(evidence, { recursive: true })
  if (process.env.ZHIMO_WEB_LIBRARY) legacy = await loadLegacy(process.env.ZHIMO_WEB_LIBRARY)
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { browser = await chromium.launch({ headless: true }) }
})
after(async () => { await browser?.close() })

async function shot(page: Page, name: string) { await page.screenshot({ path: resolve(evidence, `${name}.png`), animations: 'disabled' }) }

async function session(sample = sampleBundle(), viewport = { width: 1440, height: 900 }, codex?: AgentProvider) {
  const context = await browser.newContext({ viewport })
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  if (codex) registerCodex(app, db, codex)
  const groups = [...structuredClone(legacy), sample]
  const getBundle = registerReader(app, db, groups)
  const requests: AgentRequest[] = []
  const history = new Map<string, Thread[]>()
  let model = unconfigured
  const catalog: ModelCatalog = { defaultId: '', profiles: [] }
  let preferences = defaultAgentPreferences
  let readingPreferences: BrowserSettingsSnapshot = { version: 1 }
  let ocr: OcrInfo = { mode: 'off', sharedModel: '', custom: unconfigured }
  let stopped = false
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers['x-zhimo'] !== 'studio') return reply.code(403).send({ error: 'Missing X-Zhimo' })
  })
  app.get('/api/health', async () => ({ app: 'zhimo-studio' }))
  app.get('/api/reading-preferences', async () => readingPreferences)
  app.put<{ Body: BrowserSettingsSnapshot }>('/api/reading-preferences', async ({ body }) => {
    readingPreferences = { ...readingPreferences, ...body }
    return readingPreferences
  })
  app.get('/api/model', async () => model)
  app.get('/api/models', async () => catalog)
  app.put<{ Body: Omit<ModelProfile, 'hasKey'> & { key?: string; makeDefault?: boolean } }>('/api/models', async ({ body }) => {
    const { key, makeDefault, ...fields } = body
    const profile = { ...fields, hasKey: Boolean(key), id: body.id || `fixture-${catalog.profiles.length + 1}` }
    catalog.profiles = [...catalog.profiles.filter(item => item.id !== profile.id), profile]
    if (!catalog.defaultId || makeDefault) { catalog.defaultId = profile.id; model = profile }
    return catalog
  })
  app.get('/api/agent/preferences', async () => preferences)
  app.put<{ Body: AgentPreferences }>('/api/agent/preferences', async ({ body }) => { preferences = body; return preferences })
  app.get('/api/ocr', async () => ocr)
  app.put<{ Body: OcrConfig }>('/api/ocr', async ({ body }) => {
    ocr.mode = body.mode
    if (body.mode === 'shared') { ocr.sharedModel = body.model; ocr.profileId = body.profileId }
    if (body.mode === 'custom') ocr.custom = { baseUrl: body.baseUrl, model: body.model, hasKey: Boolean(body.key) }
    return ocr
  })
  app.post('/api/ocr/test', async () => ({ ok: true }))
  app.put<{ Body: ModelConfig }>('/api/model', async ({ body }) => {
    assert.ok(body.baseUrl && body.model)
    model = { baseUrl: body.baseUrl, model: body.model, hasKey: body.removeKey ? false : Boolean(body.key || model.hasKey) }
    return model
  })
  app.post<{ Body: ModelConfig }>('/api/models/test', async ({ body }) => {
    assert.equal(body.baseUrl, 'http://127.0.0.8:8080/v1')
    assert.equal(body.key, undefined)
    return { ok: true }
  })
  app.get<{ Params: { id: string } }>('/api/groups/:id/threads', async ({ params }) => history.get(params.id) || [])
  app.put<{ Params: { id: string; thread: string }; Body: ModelSelection }>('/api/groups/:id/threads/:thread/model', async ({ params, body }) => {
    const thread = history.get(params.id)?.find(item => item.id === params.thread)
    assert.ok(thread)
    thread.selection = body
    const profile = catalog.profiles.find(item => item.id === body.profileId)
    if (profile && thread.contextUsage) thread.contextUsage = { ...thread.contextUsage, contextWindow: profile.contextWindow }
    return { ...body, contextUsage: thread.contextUsage }
  })
  app.post<{ Params: { id: string }; Body: AgentRequest }>('/api/groups/:id/agent', async (request, reply) => {
    const { body, params: { id } } = request
    requests.push(body)
    if (!model.model) return reply.code(422).send({ error: '请先配置主模型' })
    if (body.question === '测试失败') return reply.code(503).send({ error: '测试接口暂时不可用' })
    const group = getBundle(id)?.group
    assert.ok(group)
    if (body.passage) {
      const { chapterId, blockId, from, to, text } = body.passage
      assert.equal(group.chapters.find(chapter => chapter.id === chapterId)?.blocks.find(block => block.id === blockId)?.text.slice(from, to), text)
    }
    let threads = history.get(id)
    if (!threads) { threads = []; history.set(id, threads) }
    const thread = threads.find(thread => thread.id === body.threadId) || { id: `thread-${threads.length + 1}`, title: body.question, messages: [] }
    if (!threads.includes(thread)) threads.unshift(thread)
    thread.selection = body.selection
    thread.messages.push({ id: `user-${requests.length}`, role: 'user', text: body.question, passage: body.passage })
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    const send = (event: AgentEvent) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    send({ type: 'start', threadId: thread.id })
    send({ type: 'step', text: '查阅《劝学》' })
    const cancel = new AbortController()
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) { stopped = true; cancel.abort() } })
    const answer = '先把两手分开练，再请人指出合奏时的问题。'
    const delta = Buffer.from(`data: ${JSON.stringify({ type: 'delta', text: answer })}\r\n\r\n`, 'utf8')
    reply.raw.write(delta.subarray(0, 27))
    await delay(30)
    reply.raw.write(delta.subarray(27))
    try { await delay(body.question === '测试停止' ? 5000 : 300, undefined, { signal: cancel.signal }) }
    catch { return }
    const message: Message = { id: `answer-${requests.length}`, role: 'assistant', text: answer, citations: ['boat'], usage: 46 }
    if (body.intent === 'rewrite') message.replacement = '你在自学弹钢琴'
    thread.messages.push(message)
    const profile = catalog.profiles.find(item => item.id === body.selection?.profileId)
    thread.contextUsage = { contextWindow: profile?.contextWindow ?? 16000, tokens: 6096 }
    send({ type: 'done', message, contextUsage: thread.contextUsage })
    reply.raw.end()
  })
  const backend = await app.listen({ host: '127.0.0.1', port: 0 })
  const vite = await createServer({ root: studio, configFile: false, plugins: [react()], cacheDir: resolve(evidence, 'vite-cache'),
    optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff'] },
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: backend } }, hmr: false, watch: null } })
  await vite.listen()
  const address = vite.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort())
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  return { page, base, sample, groups, requests, errors, cancelled: () => stopped,
    close: async () => { await context.close(); await vite.close(); await app.close(); db.close() } }
}

function scrollTop(page: Page) { return page.locator('.reading-scroll').evaluate(node => node.scrollTop) }

async function selectText(block: Locator, from: number, to: number) {
  await block.scrollIntoViewIfNeeded()
  return block.evaluate((node, { from, to }) => {
    const text = node.firstChild
    if (!text) throw new Error('Expected paragraph text')
    const range = document.createRange()
    range.setStart(text, from)
    range.setEnd(text, to)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return range.toString()
  }, { from, to })
}

test('桌面书架与离线精读，包含目录、查词、图谱与原著往返', { timeout: 60_000 }, async () => {
  const run = await session()
  const { page, base, sample, groups } = run
  try {
    await page.goto(base)
    await expect(page.getByRole('heading', { name: '书架', exact: true })).toBeVisible()
    await expect(page.locator('.book-card')).toHaveCount(groups.length)
    await shot(page, groups.length > 1 ? '01-书架' : '01-书架-单卷')
    await page.getByRole('link', { name: '开始试读' }).click()
    await expect(page.getByRole('heading', { name: sample.group.title, exact: true })).toBeVisible()
    await shot(page, '02-精读')
    const cite = page.getByRole('button', { name: '核验引文 1', exact: true })
    await cite.scrollIntoViewIfNeeded()
    const position = await scrollTop(page)
    await cite.click()
    await expect(page.locator('mark')).toHaveText(sample.group.citations.boat.quote)
    await shot(page, '03-原文高亮')
    await page.keyboard.press('Escape')
    await expect(cite).toBeFocused()
    assert.equal(await scrollTop(page), position)
    const term = page.getByRole('button', { name: '善假于物', exact: true })
    await term.click()
    await expect(page.getByLabel('概念词卡')).toContainText('借助外物')
    await shot(page, '04-词卡')
    await page.getByLabel('概念词卡').getByRole('button', { name: '劝学（节选）' }).first().click()
    await expect(page.locator('mark')).toHaveText(sample.group.citations.help.quote)
    await page.getByRole('button', { name: '返回查阅' }).click()
    await expect(page.getByLabel('概念词卡')).toBeVisible()
    await page.getByRole('button', { name: '在概念图中查看' }).click()
    await expect(page.locator('.graph-node')).toHaveCount(4)
    await expect(page.locator('.edge-label')).toHaveCount(3)
    await page.locator('.graph-node').filter({ hasText: '术业有专攻' }).click()
    await expect(page.getByLabel('所选概念')).toContainText('人各有专门钻研的学问')
    await page.getByRole('button', { name: '放大图谱' }).click()
    await page.getByRole('button', { name: '查看全图' }).click()
    await shot(page, '05-概念关系图')
    await page.getByRole('button', { name: '在读本中查看' }).click()
    await expect(page.locator('[data-reading-block="skill"]')).toBeFocused()
    const anchor = page.locator('[data-reading-block="puzzle"]')
    await anchor.evaluate(node => {
      const container = node.closest<HTMLElement>('.reading-scroll')!
      container.scrollTop += node.getBoundingClientRect().top - container.getBoundingClientRect().top - 44
    })
    const anchorTop = () => anchor.evaluate(node => node.getBoundingClientRect().top)
    const before = await anchorTop()
    await page.getByRole('button', { name: '打开精读 Agent' }).click()
    await expect(page.getByLabel('精读 Agent', { exact: true })).toContainText('配置你的主模型')
    assert.ok(Math.abs(before - await anchorTop()) < 2)
    await page.getByRole('button', { name: '收起 Agent' }).click()
    assert.ok(Math.abs(before - await anchorTop()) < 2)
    const settings = page.getByRole('button', { name: '设置', exact: true })
    await settings.click()
    await page.getByRole('button', { name: '阅读与外观' }).click()
    await page.getByRole('button', { name: '放大字号' }).click()
    await page.getByRole('button', { name: '素白' }).click()
    await page.keyboard.press('Escape')
    await expect(settings).toBeFocused()
    await expect(page.locator('.reading-article')).toHaveCSS('font-size', '20px')
    assert.ok(Math.abs(before - await anchorTop()) < 2)
    assert.equal(run.requests.length, 0)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('窄窗口目录、主题、阅读位置与 0% 续读', { timeout: 60_000 }, async () => {
  const sample = sampleBundle()
  sample.group.progress = { chapterId: 'borrow', blockId: 'record', offset: 0, percent: 0 }
  const run = await session(sample, { width: 390, height: 844 })
  const { page, base } = run
  try {
    await page.goto(base)
    await expect(page.getByRole('link', { name: '继续阅读' })).toBeVisible()
    await shot(page, '06-窄窗口书架')
    await page.getByRole('link', { name: '继续阅读' }).click()
    await expect(page.locator('[data-reading-block="record"]')).toBeVisible()
    assert.ok(await scrollTop(page) > 180, '同一章非首段的 0% 进度仍须恢复')
    await page.getByRole('button', { name: '目录', exact: true }).click()
    await page.getByRole('dialog', { name: '目录' }).getByRole('button', { name: /该向谁请教/ }).click()
    await expect(page.locator('[data-chapter-heading="teach"]')).toBeFocused()
    await page.getByRole('button', { name: '阅读设置' }).click()
    const before = await page.locator('[data-chapter-heading="teach"]').evaluate(node => node.getBoundingClientRect().top)
    await page.getByRole('button', { name: '放大字号' }).click()
    await page.getByRole('button', { name: '夜读' }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '阅读设置' })).toBeFocused()
    const after = await page.locator('[data-chapter-heading="teach"]').evaluate(node => node.getBoundingClientRect().top)
    assert.ok(Math.abs(before - after) < 20, `字号变化保持位置 ${before} → ${after}`)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
    await shot(page, '07-窄窗口夜读')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '设置', exact: true })
    await dialog.getByRole('button', { name: '阅读与外观' }).click()
    await expect(dialog.getByLabel('当前字号')).toHaveText('20')
    await expect(dialog.getByRole('button', { name: '夜读' })).toHaveAttribute('aria-pressed', 'true')
    assert.equal(await dialog.evaluate(node => node.scrollWidth - node.clientWidth), 0)
    await dialog.getByRole('button', { name: '关闭设置' }).click()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
    await page.locator('.reading-scroll').evaluate(node => { node.scrollTop = Math.floor((node.scrollHeight - node.clientHeight) * .996) })
    await expect.poll(() => sample.group.progress?.percent).toBe(99)
    const saved = sample.group.progress as ReadingPosition
    assert.ok(saved.chapterId && saved.blockId)
    await page.getByRole('link', { name: '书架', exact: true }).click()
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
    await page.getByRole('link', { name: '继续阅读' }).click()
    await expect(page.locator('.reading-article')).toHaveCSS('font-size', '20px')
    await expect(page.locator(`[data-reading-block="${saved.blockId}"]`)).toBeVisible()
    const opening = page.locator('[data-reading-block="opening"] [data-reading-text]')
    await opening.evaluate(node => {
      const box = node.closest<HTMLElement>('.reading-scroll')!
      box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top + 60
    })
    await expect.poll(() => sample.group.progress?.blockId).toBe('opening')
    const offset = sample.group.progress!.offset
    assert.ok(offset > 0)
    const characterTop = () => opening.evaluate((node, offset) => {
      const range = document.createRange()
      range.setStart(node.firstChild!, offset)
      range.setEnd(node.firstChild!, offset + 1)
      return range.getBoundingClientRect().top
    }, offset)
    const originalTop = await characterTop()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await dialog.getByRole('button', { name: '阅读与外观' }).click()
    for (let step = 0; step < 6; step++) await dialog.getByRole('button', { name: '放大字号' }).click()
    await page.keyboard.press('Escape')
    assert.ok(Math.abs(await characterTop() - originalTop) < 4, '在设置中连续放大后仍读到同一行')
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('本机无密钥模型、流式选段、工作台共享、改写采纳撤销与历史', { timeout: 75_000 }, async () => {
  const run = await session()
  const { page, base, sample } = run
  try {
    await page.goto(base)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByLabel('接口地址').fill('http://127.0.0.8:8080/v1')
    await page.getByLabel('模型名称').fill('fixture-local')
    await page.getByRole('button', { name: '阅读与外观' }).click()
    await page.getByRole('button', { name: '模型服务', exact: true }).click()
    await expect(page.getByLabel('模型名称')).toHaveValue('fixture-local')
    await page.getByRole('button', { name: '测试连接' }).click()
    await expect(page.getByRole('status')).toContainText('连接成功')
    await page.getByRole('button', { name: '保存设置' }).click()
    await page.getByRole('link', { name: '开始试读' }).click()
    const paragraph = page.locator('[data-reading-block="opening"] [data-reading-text]')
    const original = sample.group.chapters[0].blocks[0].text
    const passage = await selectText(paragraph, 0, 5)
    await page.getByRole('button', { name: '发送到对话' }).click()
    const side = page.getByLabel('精读 Agent', { exact: true })
    await expect(side.locator('.draft-passage')).toContainText(passage)
    const placed = await paragraph.evaluate(node => node.getBoundingClientRect().top)
    await page.getByRole('button', { name: '展开 Agent 工作台' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('模型名称')).toHaveValue('fixture-local')
    await page.keyboard.press('Escape')
    await expect(page.getByLabel('Agent 工作台').locator('.draft-passage')).toContainText(passage)
    await page.keyboard.press('Escape')
    await expect(side.locator('.draft-passage')).toContainText(passage)
    assert.ok(Math.abs(placed - await paragraph.evaluate(node => node.getBoundingClientRect().top)) < 2)
    await side.getByRole('button', { name: '改写选段' }).click()
    await side.getByRole('textbox').fill('让这个开头更顺口')
    await side.getByRole('button', { name: '发送消息' }).click()
    await expect(side.locator('.assistant')).toContainText('先把两手分开练')
    await expect(side.getByRole('button', { name: '停止回复' })).toBeVisible()
    await expect(side.getByRole('button', { name: '采纳替换' })).toBeEnabled()
    assert.deepEqual(run.requests[0].passage, { chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: passage } satisfies Passage)
    assert.equal(run.requests[0].intent, 'rewrite')
    await expect(paragraph).toHaveText(original)
    await page.getByRole('button', { name: '展开 Agent 工作台' }).click()
    const work = page.getByLabel('Agent 工作台')
    await expect(work.getByLabel('改写对比')).toBeVisible()
    await expect(work.getByLabel('读本材料')).toContainText(sample.group.citations.boat.quote)
    await shot(page, '08-Agent工作台与改写')
    await work.getByRole('button', { name: '采纳替换' }).click()
    await expect(work.getByText('已采纳', { exact: true })).toBeVisible()
    await work.getByRole('button', { name: '返回精读' }).click()
    await expect(paragraph).toHaveText('你在自学弹钢琴' + original.slice(5))
    await page.getByRole('button', { name: '撤销改写' }).click()
    await expect(paragraph).toHaveText(original)
    await side.getByRole('button', { name: '劝学（节选）' }).click()
    await expect(page.locator('mark')).toHaveText(sample.group.citations.boat.quote)
    await page.keyboard.press('Escape')
    await page.reload()
    await page.getByRole('button', { name: '打开精读 Agent' }).click()
    await side.getByRole('button', { name: '历史会话' }).click()
    await side.getByRole('button', { name: /让这个开头更顺口/ }).click()
    await expect(side.getByLabel('改写对比')).toBeVisible()
    await side.getByRole('textbox').fill('测试停止')
    await side.getByRole('button', { name: '发送消息' }).click()
    await expect(side.locator('.assistant').last()).toContainText('先把两手分开练')
    await side.getByRole('button', { name: '停止回复' }).click()
    await expect(side.getByText('已停止回复')).toBeVisible()
    await expect.poll(run.cancelled).toBe(true)
    await side.getByRole('textbox').fill('测试失败')
    await side.getByRole('button', { name: '发送消息' }).click()
    await expect(side.getByRole('alert')).toContainText('测试接口暂时不可用')
    await expect(side.getByRole('textbox')).toHaveValue('测试失败')
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('带引文的结构化改写刷新后仍能从正文撤销', { timeout: 60_000 }, async () => {
  const run = await session()
  const { page, base, sample } = run
  try {
    const chapter = sample.group.chapters[0]
    const original = chapter.blocks.find(block => block.id === 'boat')!
    const part = { chapterId: chapter.id, blockId: original.id, from: 0, to: original.text.length, text: original.text }
    const replacement = '借船可以渡河，向老师请教可以解惑。'
    const headers = { 'X-Zhimo': 'studio' }
    const path = base + '/api/groups/' + sample.group.id + '/rewrites/'
    const preview = await page.request.post(path + 'preview', {
      headers, data: { range: { parts: [part] }, paragraphs: [{ text: replacement, citations: ['boat', 'ask'] }] },
    })
    assert.ok(preview.ok(), await preview.text())
    const { id } = await preview.json()
    const applied = await page.request.post(path + id + '/apply', { headers, data: { opId: crypto.randomUUID() } })
    assert.ok(applied.ok(), await applied.text())
    await page.goto(base + '/#read/' + sample.group.id)
    await expect(page.getByText(replacement, { exact: true })).toBeVisible()
    await page.reload()
    const block = page.locator('[data-reading-block]').filter({ hasText: replacement })
    await expect(block.locator('button.citation')).toHaveCount(2)
    await block.getByRole('button', { name: '撤销改写' }).click()
    const restored = page.locator('[data-reading-block="boat"]')
    await expect(restored.locator('[data-reading-text]')).toHaveText(part.text)
    await expect(restored.locator('button.citation')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '撤销改写' })).toHaveCount(0)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('本机 Codex 按需检测、保存推理等级、试读、补充、停止与完整回复', { timeout: 60_000 }, async () => {
  let detections = 0
  let turns = 0
  let closed = 0
  let steered = ''
  let finish!: () => void
  const provider: AgentProvider = {
    id: 'codex',
    async discover() {
      if (++detections === 1) return { state: 'signed-out' }
      return { state: 'ready', version: '0.180.0', models: [
        { id: codexTrialModel, label: 'GPT-6 Luna', efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true },
        { id: 'other', label: '其他模型', efforts: ['high'], defaultEffort: 'high', isDefault: false },
      ] }
    },
    async open({ selection }) {
      assert.deepEqual(selection, { model: codexTrialModel, effort: 'low' })
      return {
        threadId: 'private', activeTurnId: 'active',
        async send(input, emit, signal) {
          assert.match(input.text, /善假于物也。/)
          assert.match(input.text, /受业解惑也。/)
          emit({ type: 'start', selection })
          emit({ type: 'delta', item: 0, text: '善假' })
          if (++turns === 1) {
            await new Promise<void>(resolve => {
              finish = resolve
              signal?.addEventListener('abort', finish, { once: true })
            })
            emit({ type: 'done', status: 'interrupted' })
          } else {
            emit({ type: 'message', item: 0, text: '善假于物。', phase: 'answer' })
            emit({ type: 'done', status: 'completed' })
          }
        },
        async steer(id, input) { assert.equal(id, 'active'); steered = input.text },
        async interrupt(id) { assert.equal(id, 'active'); finish() },
        async close() { closed++ },
      }
    },
  }
  const run = await session(sampleBundle(), { width: 1200, height: 820 }, provider)
  const { page, base } = run
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const level = settings.getByLabel('推理等级')
  const model = settings.getByLabel('Codex 模型')
  try {
    await page.goto(base)
    await button('设置').click()
    assert.equal(detections, 0)
    await button('Codex').click()
    await expect(settings).toContainText('请先在本机 Codex 登录')
    await button('重新检测').click()
    await expect(level).toHaveValue('medium')
    await model.selectOption('other')
    await expect(level).toHaveValue('high')
    await expect(settings.getByText('开始试读', { exact: true })).toHaveCount(0)
    await model.selectOption(codexTrialModel)
    await level.selectOption('low')
    await button('保存选择').click()
    await expect(settings).toContainText('已保存本资料库')
    await button('模型服务').click()
    await button('Codex').click()
    await expect(level).toHaveValue('low')
    await shot(page, 'p81-codex-desktop')
    await settings.getByRole('button', { name: '开始试读' }).click()
    await expect(settings.locator('.codex-answer')).toHaveText('善假')
    await settings.getByLabel('补充要求').fill('请举例')
    await button('补充').click()
    await expect(settings).toContainText('Codex 已收到补充要求')
    assert.equal(steered, '请举例')
    await button('停止试读').click()
    await expect(settings).toContainText('试读已停止。')
    await page.setViewportSize({ width: 360, height: 690 })
    await settings.getByRole('button', { name: '开始试读' }).click()
    await expect(settings).toContainText('试读完成。')
    await expect(settings.locator('.codex-answer')).toHaveText('善假于物。')
    await expect(settings.getByRole('region', { name: '试读回答' })).toBeInViewport({ ratio: 0.98 })
    await expect(settings).not.toContainText('private')
    assert.equal(await settings.evaluate(node => node.scrollWidth > node.clientWidth), false)
    await shot(page, 'p81-codex-mobile')
    assert.equal(turns, 2)
    assert.equal(closed, 2)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('Codex 项目在窄屏保留冲突草稿并同步跨端对话', { timeout: 60_000 }, async () => {
  const sample = sampleBundle()
  const run = await session(sample, { width: 360, height: 690 })
  const { page, base } = run
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const button = (name: string) => settings.getByRole('button', { name, exact: true })
  const shelf = { id: 'shelf', kind: 'shelf', title: '书架主对话' }
  const current = { ...shelf, revision: 0, messages: [], draft: '', pending: false }
  const opened = { workspace: 'workspace', name: '知墨 · 测试', mode: 'native', sessions: [shelf], current }
  const reading = { id: 'reading', kind: 'reading', title: sample.group.title }
  const citation = sample.group.citations.help
  let sends = 0
  try {
    await page.route(/\/api\/agent\/codex(?:\/|$)/, async route => {
      const name = new URL(route.request().url()).pathname
      if (name.endsWith('/codex')) return route.fulfill({ json: { state: 'ready', version: '0.180.0', projects: true, models: [
        { id: codexTrialModel, label: 'GPT-6 Luna', efforts: ['low'], defaultEffort: 'low', isDefault: true },
      ] } })
      if (name.endsWith('/restored')) return route.fulfill({ json: [reading] })
      if (name.endsWith('/restored/reading')) return route.fulfill({ json: {
        messages: [{ role: 'assistant', text: '备份中的旧回答' }], draft: '迁移时的草稿',
        groupId: sample.group.id, artifacts: [{ id: 'old-table', title: '备份表格', citations: [],
          content: { kind: 'table', columns: ['作者', '观点'], rows: [['荀子', '善假于物']] } }],
      } })
      if (name.endsWith('/project')) return route.fulfill({ json: opened })
      if (name.endsWith('/sessions')) return route.fulfill({ json: { ...opened, sessions: [shelf, reading], current: {
        ...current, ...reading, groupId: sample.group.id, results: [{
          id: 'receipt', title: '查证小结', summary: '借力的出处', citations: [{ ...citation, book: '劝学' }],
        }],
      } } })
      if (name.endsWith('/send')) {
        sends++
        return route.fulfill({ status: 409, json: { error: '另一端仍在使用此会话。草稿已保留。' } })
      }
      return route.fulfill({ json: { ...opened, current: {
        ...current, revision: 1, draft: '我的草稿', messages: [{ role: 'user', text: '桌面端补充的内容' }],
      } } })
    })
    await page.goto(base)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await button('Codex').click()
    await settings.getByText('查看备份中的 Codex 会话').click()
    await settings.getByLabel('备份会话').selectOption('reading')
    await expect(settings).toContainText('备份中的旧回答')
    await expect(settings).toContainText('迁移时的草稿')
    await expect(settings.getByRole('article', { name: '备份表格' })).toContainText('善假于物')
    assert.equal(sends, 0)
    await button('打开知墨项目').click()
    const message = settings.getByLabel('消息')
    await message.fill('我的草稿')
    await button('发送').click()
    await expect(settings).toContainText('草稿已保留')
    await expect(message).toHaveValue('我的草稿')
    await button('同步会话').click()
    await expect(settings.getByRole('log')).toContainText('桌面端补充的内容')
    await expect(message).toHaveValue('我的草稿')
    assert.equal(sends, 1)
    await settings.getByLabel('创建或打开会话').selectOption('reading:' + sample.group.id)
    await button('打开').click()
    await settings.getByText('查证小结 · 1 条原句', { exact: true }).click()
    await settings.getByRole('button', { name: /核对原文/ }).click()
    await expect(settings.locator('mark')).toHaveText(citation.quote)
    await settings.getByRole('button', { name: /收起原文/ }).click()
    await expect(settings.locator('mark')).toHaveCount(0)
    assert.equal(await settings.evaluate(node => node.scrollWidth > node.clientWidth), false)
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('精读恢复 Codex 历史会话后，草稿和发送使用同一条会话', { timeout: 60_000 }, async () => {
  const run = await session()
  const { page, base, sample } = run
  const reading = { id: 'restored-reading', title: '恢复的精读会话', kind: 'reading', scope: sample.group.id }
  const opened = { workspace: 'workspace', mode: 'directory', sessions: [reading], current: {
    ...reading, revision: 4, draft: '备份草稿', pending: false, messages: [{ role: 'assistant', text: '本地回答' }],
  } }
  const draft: string[] = []
  const sent: string[] = []
  try {
    await page.route(/\/api\/agent\/codex(?:\/|$)/, async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      if (path.endsWith('/selection')) return route.fulfill({ json: {
        saved: { model: codexTrialModel, effort: 'low' },
      } })
      if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [reading] } })
      if (path.endsWith('/draft')) {
        draft.push(path)
        return route.fulfill({ json: { saved: true } })
      }
      if (path.endsWith('/send')) {
        sent.push(path)
        const body = request.postDataJSON()
        const current = { ...opened.current, revision: 5, completedRequest: body.requestId }
        const events = [
          { type: 'message', item: 0, phase: 'answer', text: '新的精读回答' },
          { type: 'synced', view: { ...opened, current } }, { type: 'done', status: 'completed' },
        ]
        return route.fulfill({ contentType: 'text/event-stream', body: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') })
      }
      return route.fulfill({ json: opened })
    })
    await page.goto(base + '/#read/' + sample.group.id)
    await page.getByRole('button', { name: '打开精读 Agent' }).click()
    const side = page.getByLabel('精读 Agent', { exact: true })
    await expect(side.getByRole('button', { name: '改用 Codex' })).toBeVisible()
    await side.getByRole('button', { name: '历史会话' }).click()
    await side.getByRole('button', { name: /恢复的精读会话/ }).click()
    await expect(side.getByRole('textbox')).toHaveValue('备份草稿')
    await side.getByRole('textbox').fill('换一个例子')
    const path = '/api/agent/codex/project/workspace/sessions/restored-reading'
    await expect.poll(() => draft.at(-1)).toBe(path + '/draft')
    await side.getByRole('button', { name: '发送消息' }).click()
    await expect(side).toContainText('新的精读回答')
    assert.deepEqual(sent, [path + '/send'])
    assert.deepEqual(run.requests, [])
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('设置中的 OCR、Agent 偏好和侧栏与工作台共享的单次上下文', { timeout: 60_000 }, async () => {
  const run = await session()
  const { page, base } = run
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  try {
    await page.goto(base)
    await button('设置').click()
    await page.getByLabel('接口地址', { exact: true }).fill('http://127.0.0.8:8080/v1')
    await page.getByLabel('模型名称', { exact: true }).fill('fixture-local')
    await button('OCR 识别').click()
    await page.getByLabel('识别服务').selectOption('custom')
    await page.getByLabel('OCR 接口地址').fill('http://127.0.0.8:8081/v1')
    await page.getByLabel('OCR 模型名称').fill('fixture-vision')
    await button('测试识别').click()
    await expect(settings.getByRole('status')).toContainText('识别正确')
    await button('保存设置').click()
    await expect(settings.getByRole('status')).toContainText('设置已保存')
    await button('模型服务').click()
    await expect(page.getByLabel('模型名称', { exact: true })).toHaveValue('fixture-local')
    await button('保存设置').click()
    await expect(settings).toBeHidden()
    await page.reload()
    await button('设置').click()
    await button('OCR 识别').click()
    await expect(page.getByLabel('OCR 模型名称')).toHaveValue('fixture-vision')
    await page.getByLabel('识别服务').selectOption('shared')
    await expect(settings).toContainText('127.0.0.8:8080/v1')
    await button('保存设置').click()
    await expect(settings).toBeHidden()
    await button('设置').click()
    await button('Agent').click()
    await page.getByLabel('回答方式').selectOption('steps')
    await page.getByLabel('会话上下文').selectOption('manual')
    await page.getByLabel('个人偏好（可选）').fill('用日常词语。')
    await button('保存设置').click()
    await expect(settings).toBeHidden()
    await page.reload()
    await page.getByRole('link', { name: '开始试读' }).click()
    await button('打开精读 Agent').click()
    await page.getByLabel('给 Agent 的消息').fill('问题一')
    await button('本次上下文').click()
    const context = page.getByRole('dialog', { name: '本次上下文' })
    await expect(context).toContainText('用日常词语。')
    await context.getByRole('checkbox', { name: /查阅《/ }).uncheck()
    await context.getByRole('checkbox', { name: '使用回答偏好' }).uncheck()
    await button('完成').click()
    await button('展开 Agent 工作台').click()
    await expect(button('本次上下文')).toHaveAttribute('title', '本次上下文已精简')
    assert.equal(run.requests.length, 0)
    await button('发送消息').click()
    await expect(button('本次上下文')).toHaveAttribute('title', /上下文占用 3%/)
    await button('本次上下文').click()
    await expect(context.getByRole('region', { name: '上下文占用', exact: true })).toContainText('6,096 / 200,000 tokens')
    await shot(page, '10-上下文占用')
    await button('完成').click()
    assert.deepEqual(run.requests[0].context, { lookup: false, includeHistory: false, includePreferences: false })
    await page.getByRole('textbox', { name: '给 Agent 的消息' }).fill('问题二')
    await button('发送消息').click()
    await expect.poll(() => run.requests.length).toBe(2)
    assert.deepEqual(run.requests[1].context, { lookup: true, includeHistory: true, includePreferences: true })
    await expect(button('停止回复')).toBeHidden()
    await button('设置').click()
    await button('添加模型').click()
    await page.getByLabel('显示名称').fill('长上下文模型')
    await page.getByLabel('接口地址', { exact: true }).fill('http://127.0.0.8:8082/v1')
    await page.getByLabel('模型名称', { exact: true }).fill('fixture-long')
    const window = page.getByRole('combobox', { name: '上下文窗口', exact: true })
    await expect(window).toHaveValue('200000')
    await expect(window.locator('option')).toHaveText(['200K tokens', '400K tokens', '600K tokens', '800K tokens', '1M tokens', '自定义'])
    await window.selectOption('custom')
    await page.getByLabel('自定义上下文窗口（tokens）').fill('64000')
    await window.selectOption('400000')
    await page.getByLabel('最大输出（tokens）').fill('4096')
    await settings.getByText('思考等级与图片', { exact: true }).click()
    await page.getByLabel('高', { exact: true }).fill('high')
    await button('保存设置').click()
    await expect(settings).toBeHidden()
    const switchModel = button('切换模型与思考等级')
    await expect(switchModel).toContainText('fixture-local')
    await switchModel.click()
    const picker = page.getByRole('dialog', { name: '会话模型' })
    await expect(picker.getByRole('group', { name: '模型列表' }).getByRole('button')).toHaveCount(2)
    await shot(page, '09-模型列表')
    await picker.getByRole('button', { name: /长上下文模型/ }).click()
    await picker.getByLabel('思考等级').selectOption('high')
    await expect(picker).toContainText('400,000 tokens')
    await button('应用到当前会话').click()
    await expect(switchModel).toContainText('长上下文模型')
    await expect(switchModel.locator('.current-effort')).toHaveText('高')
    await expect(button('本次上下文')).toHaveAttribute('title', /上下文占用 2%/)
    assert.equal(run.requests.length, 2)
    await button('返回精读').click()
    await expect(switchModel).toContainText('长上下文模型')
    await button('新会话').click()
    await expect(switchModel).toContainText('fixture-local')
    await expect(button('本次上下文')).toHaveAttribute('title', /上下文占用 0%/)
    await button('历史会话').click()
    await page.getByRole('button', { name: /问题一/ }).click()
    await expect(switchModel).toContainText('长上下文模型')
    await expect(button('本次上下文')).toHaveAttribute('title', /上下文占用 2%/)
    await page.getByRole('textbox', { name: '给 Agent 的消息' }).fill('继续')
    await button('发送消息').click()
    await expect.poll(() => run.requests.length).toBe(3)
    assert.equal(run.requests[2].selection?.thinking, 'high')
    assert.deepEqual(run.errors, [])
  } finally { await run.close() }
})

test('挂载十书的真实多义词、原文和局部展开', { timeout: 75_000 }, async t => {
  if (!legacy.length) { t.skip('设置 ZHIMO_WEB_LIBRARY 可验证本机十书'); return }
  const run = await session()
  const { page, base } = run
  try {
    const group = legacy[0].group
    const candidate = group.chapters.flatMap(chapter => chapter.blocks.map(block => ({ chapter, block })))
      .find(({ block }) => block.text && !block.markdown && block.terms.some(term => term.ids.length > 1))
    assert.ok(candidate, '本机读本包含多义行内词')
    const term = candidate.block.terms.find(term => term.ids.length > 1)!
    await page.goto(`${base}/#read/${encodeURIComponent(group.id)}`)
    await expect(page.getByRole('navigation', { name: '正文目录' }).getByRole('button', { name: /导读.*如何读这份精华/ })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '正文目录' }).getByRole('button', { name: /02.*价值如何形成/ })).toBeVisible()
    await expect(page.locator('.reading-meta')).toContainText('导读 + 13 章')
    await expect(page.locator('[data-chapter-heading="ch13"]')).toContainText('13')
    const element = page.locator(`[data-reading-block=${JSON.stringify(candidate.block.id)}][data-chapter=${JSON.stringify(candidate.chapter.id)}]`)
    await element.getByRole('button', { name: candidate.block.text.slice(term.from, term.to), exact: true }).first().click()
    const peek = page.getByLabel('概念词卡')
    await expect(peek).toContainText('同词辨析')
    await expect(peek.locator('.sense-list button')).toHaveCount(term.ids.length)
    await peek.locator('.sense-list button').first().click()
    await expect(peek.locator('.concept-text')).toBeVisible()
    await page.keyboard.press('Escape')
    const firstCitation = group.chapters.flatMap(chapter => chapter.blocks.flatMap(block => block.citations))[0]
    await page.getByRole('button', { name: '核验引文 1', exact: true }).first().click()
    await expect(page.locator('mark')).toHaveText(group.citations[firstCitation].quote)
    if (await page.getByRole('button', { name: '加载下文' }).count()) await page.getByRole('button', { name: '加载下文' }).click()
    await page.getByRole('button', { name: '返回读本' }).click()
    const social = page.getByRole('button', { name: '社会必要劳动时间', exact: true }).first()
    await social.scrollIntoViewIfNeeded()
    await social.click()
    await expect(peek.getByRole('heading', { name: '社会必要劳动时间' })).toBeVisible()
    const termBox = await social.boundingBox()
    const cardBox = await peek.boundingBox()
    assert.ok(termBox && cardBox)
    assert.ok(termBox.x + termBox.width <= cardBox.x || cardBox.x + cardBox.width <= termBox.x ||
      termBox.y + termBox.height <= cardBox.y || cardBox.y + cardBox.height <= termBox.y)
    const references = peek.locator('.reference-link')
    const labels = await references.allTextContents()
    assert.ok(labels.length >= 2)
    assert.equal(new Set(labels).size, labels.length)
    const before = await scrollTop(page)
    await references.first().click()
    await expect(page.locator('mark')).toHaveText(group.citations['b02:c5:0'].quote)
    await page.getByRole('button', { name: '返回查阅' }).click()
    await peek.getByRole('button', { name: '关闭词卡' }).click()
    assert.equal(await scrollTop(page), before)
    await page.getByRole('button', { name: '概念索引' }).click()
    await page.getByRole('button', { name: '关系图', exact: true }).click()
    await expect(page.locator('.graph-node').first()).toBeVisible()
    await page.getByRole('button', { name: '展开两层关系' }).click()
    await expect(page.getByRole('button', { name: '收起外围关系' })).toBeVisible()
    assert.deepEqual(run.errors, [])
    assert.equal(run.requests.length, 0)
  } finally { await run.close() }
})
