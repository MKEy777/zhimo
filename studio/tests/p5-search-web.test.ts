import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'
import type { Browser, Page } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer, type Plugin } from 'vite'
import type { NoteSearchRow, ReadingTarget } from '../shared/location.js'
import type { ReadingBundle } from '../shared/types.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { registerSearch } from '../server/search/index.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
let browser: Browser

before(async () => {
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  } catch {
    browser = await chromium.launch({ headless: true })
  }
})

after(async () => {
  await browser?.close()
})

function buildUiFixtureBundle(): ReadingBundle {
  const bundle = sampleBundle()
  bundle.group.id = 'ui-search-group'
  bundle.group.title = '全文检索界面回归卷'
  bundle.group.chapters.push({
    id: 'ch-extra',
    title: '重复命中与多语言测试',
    blocks: [
      {
        id: 'blk-repeat',
        kind: 'p',
        text: '资本推动分工，资本创造市场，资本也带来新问题。',
        terms: [],
        citations: [],
      },
      {
        id: 'blk-turkish',
        kind: 'p',
        text: 'İstanbul 与 Capital 对照段落。',
        terms: [],
        citations: [],
      },
    ],
  })
  bundle.sources.push({
    id: 'src-paged',
    title: '分页原著卷',
    bookId: 'xun',
    blocks: Array.from({ length: 36 }, (_, i) => ({
      text: `原著第 ${i + 1} 段：包含资本与资本（重复出现），以及分页测试字样。`,
      label: `卷一 · 第 ${i + 1} 节`,
      page: i + 1,
    })),
  })
  return bundle
}

async function createSearchHarness(viewport = { width: 1330, height: 860 }) {
  const tempDir = mkdtempSync(join(tmpdir(), 'zhimo-search-web-'))
  const bundle = buildUiFixtureBundle()
  let notes: NoteSearchRow[] = [
    {
      id: 'note-pub-1',
      body: '普通笔记里记录的资本疑问与PRIVATE_UI_CANARY',
      excerpt: '君子生非异也，善假于物也。',
      tags: ['精读疑问', '私密前标签'],
      revision: 1,
    },
  ]

  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const getBundle = registerReader(app, db, [bundle])
  let slowQueryDelayMs = 0
  const searchRequests: { query: string; url: string; libraryHeader?: string }[] = []
  const facetLibraryHeaders: (string | undefined)[] = []

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Zhimo-Library', 'lib-test-1')
    if (request.headers['x-zhimo'] !== 'studio') {
      return reply.code(403).send({ error: 'Missing X-Zhimo' })
    }
    if (request.url.endsWith('/search/facets')) {
      facetLibraryHeaders.push(request.headers['x-zhimo-library'] as string | undefined)
    }
  })
  app.addHook('preHandler', async request => {
    if (request.url.endsWith('/search') && request.method === 'POST') {
      const body = request.body as { query?: string } | undefined
      searchRequests.push({
        query: String(body?.query ?? ''),
        url: request.url,
        libraryHeader: request.headers['x-zhimo-library'] as string | undefined,
      })
      if (slowQueryDelayMs > 0 && body?.query === '慢查询词') {
        await delay(slowQueryDelayMs)
      }
    }
  })

  registerSearch(app, getBundle, groupId => (groupId === bundle.group.id ? notes : []))

  const backend = await app.listen({ host: '127.0.0.1', port: 0 })

  const harnessCode = `
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '/web/styles.css'
import { SearchPanel } from '/web/search/index.tsx'

const initialGroup = ${JSON.stringify(bundle.group)}
const visits = []
let closes = 0

function Harness() {
  const [visible, setVisible] = useState(true)
  const [revision, setRevision] = useState(1)
  window.__searchHarness = {
    setVisible: (v) => setVisible(v),
    bumpRevision: () => setRevision(r => r + 1),
    visits,
    get closes() { return closes },
  }
  return (
    <div className="harness-shell" style={{ display: 'flex', width: '100vw', height: '100vh', overflow: 'hidden' }}>
      <main style={{ flex: 1, minWidth: 0, padding: 16 }}>
        <button type="button" id="outside-btn">正文外部按钮</button>
      </main>
      <aside
        id="right-rail"
        style={{
          width: window.innerWidth <= 420 ? '100vw' : '370px',
          maxWidth: '100vw',
          height: '100%',
          flex: 'none',
          borderLeft: '1px solid var(--line)',
          display: visible ? 'block' : 'none',
        }}
      >
        <SearchPanel
          group={initialGroup}
          visible={visible}
          revision={revision}
          onClose={() => { closes++; setVisible(false) }}
          onVisit={target => { visits.push(target) }}
        />
      </aside>
    </div>
  )
}

createRoot(document.getElementById('root')).render(<Harness />)
`

  const virtualEntryId = '/__p5_search_harness__.tsx'
  const harnessPlugin: Plugin = {
    name: 'p5-search-test-harness',
    resolveId(id) {
      if (id === virtualEntryId) return id
      return null
    },
    load(id) {
      if (id === virtualEntryId) return harnessCode
      return null
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/search-harness.html') {
          const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>SearchPanel Harness</title></head><body><div id="root"></div><script type="module" src="${virtualEntryId}"></script></body></html>`
          void server.transformIndexHtml('/search-harness.html', html).then(transformed => {
            res.statusCode = 200
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(transformed)
          })
          return
        }
        next()
      })
    },
  }

  const vite = await createServer({
    root: studio,
    configFile: false,
    plugins: [harnessPlugin, react()],
    cacheDir: join(tempDir, 'vite-cache'),
    server: {
      host: '127.0.0.1',
      port: 0,
      proxy: { '/api': { target: backend } },
      hmr: false,
      watch: null,
    },
  })
  await vite.listen()
  const addr = vite.httpServer?.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = `http://127.0.0.1:${addr.port}`

  const context = await browser.newContext({ viewport })
  const externalUrls: string[] = []
  await context.route('**/*', route => {
    const url = route.request().url()
    if (url.startsWith(base + '/')) return route.continue()
    externalUrls.push(url)
    return route.abort()
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  return {
    page,
    base: `${base}/search-harness.html`,
    bundle,
    searchRequests,
    facetLibraryHeaders,
    externalUrls,
    pageErrors,
    setNotes(next: NoteSearchRow[]) {
      notes = next
    },
    setSlowDelay(ms: number) {
      slowQueryDelayMs = ms
    },
    async close() {
      await context.close()
      await vite.close()
      await app.close()
      db.close()
      rmSync(tempDir, { recursive: true, force: true })
    },
  }
}

async function getVisits(page: Page): Promise<ReadingTarget[]> {
  return page.evaluate(() => (window as unknown as { __searchHarness: { visits: ReadingTarget[] } }).__searchHarness.visits)
}

test('SearchPanel 桌面 370px 面板：分区结果、同块多处定位、简繁/大小写、隐藏保态、分页409恢复、revision 刷新、X-Zhimo-Library 与竞态取消', { timeout: 60_000 }, async () => {
  const run = await createSearchHarness({ width: 1330, height: 860 })
  const { page, base } = run
  try {
    await page.goto(base)
    const panel = page.getByLabel('全文检索', { exact: true })
    await expect(panel).toBeVisible()
    // Must not use <dialog>
    assert.equal(await page.locator('dialog').count(), 0)

    // Zero horizontal overflow inside 370px right panel
    const overflowDesktop = await panel.evaluate(el => el.scrollWidth - el.clientWidth)
    assert.equal(overflowDesktop, 0, '370px 右侧面板不应横向溢出')

    // Empty / whitespace input does not send search requests
    const input = page.getByLabel('搜索当前书组')
    await input.fill('   ')
    await input.press('Enter')
    await delay(250)
    assert.equal(run.searchRequests.length, 0, '空输入不应发送检索请求')

    // Search '善假于物' -> sectioned hits across concept, reader, note, source
    await input.fill('善假于物')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-section="concept"]')).toBeVisible()
    await expect(panel.locator('[data-zs-section="reader"]')).toBeVisible()
    await expect(panel.locator('[data-zs-section="note"]')).toBeVisible()
    await expect(panel.locator('[data-zs-section="source"]')).toBeVisible()

    // Ensure query never entered URL and X-Zhimo-Library is bound after initial facets response
    assert.ok(run.searchRequests.every(req => !req.url.includes('善假于物') && !req.url.includes('?')))
    assert.equal(run.searchRequests[0].libraryHeader, 'lib-test-1', '检索请求应通过 bindLibrary 携带 X-Zhimo-Library')

    // Click reader hit -> onVisit receives exact UTF-16 reader target
    await panel.locator('[data-zs-section="reader"] .zs-hit-main').first().click()
    let visits = await getVisits(page)
    assert.equal(visits.length, 1)
    assert.equal(visits[0].kind, 'reader')
    if (visits[0].kind === 'reader') {
      assert.equal(visits[0].text, '善假于物')
      assert.equal(visits[0].to - visits[0].from, 4)
    }

    // Search '资本' -> test repeated occurrences inside one block (blk-repeat has 3 occurrences)
    await input.fill('资本')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-hit="reader:ch-extra:blk-repeat"]')).toBeVisible()
    const repeatCard = panel.locator('[data-zs-hit="reader:ch-extra:blk-repeat"]')
    await repeatCard.getByRole('button', { name: '定位第 2 处命中' }).click()
    await repeatCard.getByRole('button', { name: '定位第 3 处命中' }).click()
    visits = await getVisits(page)
    const occ2 = visits[visits.length - 2]
    const occ3 = visits[visits.length - 1]
    assert.equal(occ2.kind, 'reader')
    assert.equal(occ3.kind, 'reader')
    if (occ2.kind === 'reader' && occ3.kind === 'reader') {
      assert.ok(occ3.from > occ2.from, '同块第 3 处命中偏移必须大于第 2 处')
      assert.equal(occ2.text, '资本')
      assert.equal(occ3.text, '资本')
    }

    // Toggle 简繁互通 and search Traditional '資本' -> matches Simplified '资本'
    await page.getByRole('button', { name: '简繁互通', exact: true }).click()
    await input.fill('資本')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-hit="reader:ch-extra:blk-repeat"]')).toBeVisible()
    await page.getByRole('button', { name: '简繁互通', exact: true }).click()

    // Toggle 忽略大小写 -> Turkish 'İ' produces '相关结果' badge and block target
    await page.getByRole('button', { name: '忽略大小写', exact: true }).click()
    await input.fill('i')
    await input.press('Enter')
    const turkishCard = panel.locator('[data-zs-hit="reader:ch-extra:blk-turkish"]')
    await expect(turkishCard).toContainText('相关结果')
    await turkishCard.locator('.zs-hit-main').click()
    visits = await getVisits(page)
    assert.deepEqual(visits[visits.length - 1], {
      kind: 'block',
      chapterId: 'ch-extra',
      blockId: 'blk-turkish',
    })
    await page.getByRole('button', { name: '忽略大小写', exact: true }).click()

    // Pagination + visible=false preserves query, scrollTop, and focus
    await page.getByRole('button', { name: /^原著/ }).click()
    await input.fill('分页测试')
    await input.press('Enter')
    const loadMoreBtn = page.getByRole('button', { name: /加载更多/ })
    await expect(loadMoreBtn).toBeVisible()
    await expect(panel.locator('.zs-hit')).toHaveCount(30)

    const resultsList = panel.locator('.zs-results')
    const targetHitBtn = panel.locator('[data-zs-hit="source:src-paged:8"] .zs-hit-main')
    await targetHitBtn.focus()
    await expect(targetHitBtn).toBeFocused()
    await resultsList.evaluate(el => { el.scrollTop = 420 })
    const savedBeforeHide = await resultsList.evaluate(el => el.scrollTop)
    assert.ok(savedBeforeHide > 150)

    // Hide panel (visible=false) while keeping SearchPanel mounted
    await page.evaluate(() => {
      ;(window as unknown as { __searchHarness: { setVisible(v: boolean): void } }).__searchHarness.setVisible(false)
      document.getElementById('outside-btn')?.focus()
    })
    await expect(panel).toBeHidden()
    assert.equal(await panel.count(), 1, 'visible=false 时组件必须保持挂载')

    // Re-show panel (visible=true) -> query, scrollTop, and focus all restored
    await page.evaluate(() => {
      ;(window as unknown as { __searchHarness: { setVisible(v: boolean): void } }).__searchHarness.setVisible(true)
    })
    await expect(panel).toBeVisible()
    await expect(input).toHaveValue('分页测试')
    await expect(targetHitBtn).toBeFocused()
    const restoredScroll = await resultsList.evaluate(el => el.scrollTop)
    assert.ok(Math.abs(restoredScroll - savedBeforeHide) <= 4, `滚动位置应恢复 (${savedBeforeHide} vs ${restoredScroll})`)

    // Simulate stale cursor 409 on Load More -> UI transparently reloads page 1 with notice
    run.setNotes([])
    await loadMoreBtn.click()
    await expect(panel.locator('.zs-notice')).toContainText('书组内容已更新')
    await expect(panel.locator('.zs-hit')).toHaveCount(30)

    // Restore note, search canary, then turn private + bump revision while hidden -> canary purged!
    run.setNotes([
      {
        id: 'note-pub-1',
        body: '普通笔记里记录的资本疑问与PRIVATE_UI_CANARY',
        excerpt: '君子生非异也，善假于物也。',
        tags: ['私密前标签'],
        revision: 2,
      },
    ])
    await page.getByRole('button', { name: /^全部/ }).click()
    await input.fill('PRIVATE_UI_CANARY')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-hit="note:note-pub-1"]')).toBeVisible()

    // Hide panel, turn note private, bump revision -> stale private content must vanish + facets refresh sends X-Zhimo-Library
    await page.evaluate(() => {
      ;(window as unknown as { __searchHarness: { setVisible(v: boolean): void } }).__searchHarness.setVisible(false)
    })
    run.setNotes([])
    await page.evaluate(() => {
      ;(window as unknown as { __searchHarness: { bumpRevision(): void } }).__searchHarness.bumpRevision()
    })
    await delay(200)
    assert.equal(run.facetLibraryHeaders.at(-1), 'lib-test-1', 'facets 刷新请求应携带 X-Zhimo-Library')
    await page.evaluate(() => {
      ;(window as unknown as { __searchHarness: { setVisible(v: boolean): void } }).__searchHarness.setVisible(true)
    })
    await expect(panel).toContainText('未找到与「PRIVATE_UI_CANARY」匹配的内容')
    assert.equal(await panel.locator('[data-zs-hit="note:note-pub-1"]').count(), 0)

    // Rapid query edit cancellation: slow earlier query never overwrites newer query
    run.setSlowDelay(450)
    await input.fill('慢查询词')
    await input.press('Enter')
    await delay(60)
    await input.fill('善假于物')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-section="concept"]')).toBeVisible()
    await delay(550)
    await expect(panel.locator('[data-zs-section="concept"]')).toBeVisible()
    await expect(input).toHaveValue('善假于物')

    // Zero external requests, zero page errors, zero localStorage/sessionStorage persistence
    const storageLen = await page.evaluate(() => localStorage.length + sessionStorage.length)
    assert.equal(storageLen, 0, '不应持久化保存上一次会话检索内容')
    assert.deepEqual(run.externalUrls, [])
    assert.deepEqual(run.pageErrors, [])
  } finally {
    await run.close()
  }
})

test('SearchPanel 窄屏 390px 可用性、筛选抽屉与无横向溢出', { timeout: 45_000 }, async () => {
  const run = await createSearchHarness({ width: 390, height: 844 })
  const { page, base } = run
  try {
    await page.goto(base)
    const panel = page.getByLabel('全文检索', { exact: true })
    await expect(panel).toBeVisible()

    // Open filter drawer and search
    await page.getByRole('button', { name: /筛选/ }).click()
    await expect(page.getByLabel('按原著卷册筛选')).toBeVisible()
    await page.getByLabel('按笔记标签筛选').selectOption('精读疑问')

    const input = page.getByLabel('搜索当前书组')
    await input.fill('资本')
    await input.press('Enter')
    await expect(panel.locator('[data-zs-hit="note:note-pub-1"]')).toBeVisible()

    // Verify 390px narrow screen has zero horizontal overflow
    const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    const panelOverflow = await panel.evaluate(el => el.scrollWidth - el.clientWidth)
    assert.equal(docOverflow, 0, '390px 页面不应出现横向滚动')
    assert.equal(panelOverflow, 0, '390px 检索面板内部不应出现横向溢出')

    // Close button calls onClose
    await page.getByRole('button', { name: '关闭全文检索' }).click()
    await expect(panel).toBeHidden()
    assert.deepEqual(run.externalUrls, [])
    assert.deepEqual(run.pageErrors, [])
  } finally {
    await run.close()
  }
})
