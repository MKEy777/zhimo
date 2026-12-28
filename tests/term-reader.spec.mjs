import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { automaticTermBooks, matchAnnotations } from '../reader/frontend/src/termMatching.ts'

const book = (id, title, author) => ({ id, title, author })
const original = (id, book) => ({ id, kind: 'book', book })
const chapter = (id, ...books) => ({ id, kind: 'chapter', books })
const term = (id, title, book, aliases = []) => ({ id, title, book, kind: 'term', aliases })

const marx = term('t02-value', '价值', 'b02', ['value', '商品价值'])
const wieser = term('t03-value', '价值', 'b03', ['value'])
const social = term('t02-social-time', '社会必要劳动时间', 'b02')
const necessary = term('t02-necessary-time', '必要劳动时间', 'b02')
const marginal = term('t03-marginal', '边际效用', 'b03', ['marginal utility', 'MU'])
const need = term('t03-need', '需要', 'b03', ['want'])
const utility = term('t03-utility', '效用', 'b03', ['utility'])
const capital = term('t02-capital', '资本', 'b02', ['資本'])
const theme = { id: 'theme', title: '价值', kind: 'concept', books: ['b02'] }
const comparison = chapter('ch02', 'b02', 'b03')

function library(docs = [marx, wieser, social, necessary, marginal, need, utility, theme]) {
  return {
    docs: Object.fromEntries(docs.map(doc => [doc.id, doc])),
    books: [book('b01', '序言与导言', '马克思'), book('b02', '资本论', '马克思'),
      book('b03', '自然价值', '维塞尔'), book('b11', 'Natural Value · 英文参考版', '维塞尔')],
  }
}

function annotate(text, doc, options = {}) {
  const { lib = library(), seen = { terms: new Set(), concepts: new Set() }, notes = [],
    runs = [{ from: 0, to: text.length }] } = options
  return matchAnnotations(lib, doc, { i: 7 }, text, runs, seen, automaticTermBooks(doc), notes)
    .filter(match => match.kind === 'term').map(match => [match.label, match.ids])
}

test('《资本论》三卷、相关读本和主题卡的标注范围', () => {
  for (const id of ['b02-1', 'b02-2', 'b02-3']) {
    assert.deepEqual(annotate('商品价值与价值。', original(id, 'b02')), [['商品价值', ['t02-value']]])
  }
  assert.deepEqual(annotate('价值。', chapter('ch06', 'b02', 'b04')), [['价值', ['t02-value']]])
  assert.deepEqual(annotate('价值。', theme), [['价值', ['t02-value']]])
  assert.deepEqual(annotate('边际效用。', original('b03', 'b03')), [])
  assert.deepEqual(annotate('价值。', chapter('ch09', 'b10')), [])
  assert.deepEqual(annotate('边际效用。', chapter('ch07', 'b02', 'b03', 'b05')), [])
})

test('同词释义按原文锚点和作者消歧，语境含混时保留两种释义', () => {
  assert.deepEqual(annotate('价值一词两边都用。', comparison), [['价值', ['t02-value', 't03-value']]])
  assert.deepEqual(annotate('马克思论价值。维塞尔也讨论价值。', comparison), [
    ['价值', ['t02-value']], ['价值', ['t03-value']],
  ])
  const excerpt = '维塞尔讨论价值。'
  const anchored = { ...marx, citations: [{ doc: 'ch02', i: 7, quote: excerpt, offset: 0 }] }
  assert.deepEqual(annotate(excerpt, comparison, { lib: library([anchored, wieser]) }), [['价值', ['t02-value']]])
})

test('最长匹配、英文边界、泛用词及批注优先', () => {
  const section = { terms: new Set(), concepts: new Set() }
  const phrase = '社会必要劳动时间'
  assert.deepEqual(annotate(`${phrase}、${phrase}和必要劳动时间`, comparison, {
    seen: section,
    notes: [{ from: 0, to: phrase.length }],
  }), [['社会必要劳动时间', ['t02-social-time']], ['必要劳动时间', ['t02-necessary-time']]])
  assert.deepEqual(annotate(phrase, comparison, { seen: section }), [])
  assert.deepEqual(annotate('讨价还价需要时间。效用。维塞尔讨论 MUSE、a_MU、MU 和 marginal utility。', comparison), [
    ['MU', ['t03-marginal']],
  ])
  assert.deepEqual(annotate('devalue、valuer、value', comparison), [['value', ['t02-value', 't03-value']]])
  assert.deepEqual(annotate('资本家、资本主义、资本论、資本家、資本主義、資本論。资本。', original('b02-3', 'b02'), {
    lib: library([capital]),
  }), [['资本', ['t02-capital']]])
  const link = { dataset: {}, getAttribute: () => '#doc-t02-social-time', textContent: phrase }
  const plain = `${phrase}，随后再次出现${phrase}`
  assert.deepEqual(annotate(plain, comparison, {
    runs: [{ from: 0, to: phrase.length, link }, { from: phrase.length, to: plain.length }],
  }), [])
  assert.equal(link.dataset.termIds, 't02-social-time')
})

test('读本术语的键盘小窗、消歧、原文回跳、自评及主题返回', {
  skip: process.env.ZHIMO_TERM_BROWSER !== '1', timeout: 90000,
}, async t => {
  const { serve, expect, localPort } = await import('../reader/frontend/tests/fixtures.mjs')
  const { chromium } = await import('../reader/frontend/node_modules/playwright/index.mjs')
  const { createServer } = await import('../reader/frontend/node_modules/vite/dist/node/index.js')
  const folder = fileURLToPath(new URL('../reader/.runtime/term-reader/', import.meta.url))
  await mkdir(folder, { recursive: true })
  const run = await mkdtemp(join(folder, 'browser-'))
  const server = await serve(join(run, 'data'))
  t.after(() => server.stop())
  const html = await fetch(server.url).then(response => response.text())
  const token = html.match(/name="zhimo-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const port = await localPort()
  const origin = `http://127.0.0.1:${port}`
  const frontend = await createServer({
    configFile: false, root: fileURLToPath(new URL('../reader/frontend/', import.meta.url)),
    cacheDir: join(run, 'vite'), esbuild: { jsx: 'automatic' },
    plugins: [{ name: 'term-reader-token', transformIndexHtml: page => page.replace('ZHIMO_LOCAL_TOKEN', token) }],
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false,
      proxy: { '/api': { target: server.url, changeOrigin: false } } },
  })
  t.after(() => frontend.close())
  await frontend.listen()
  const context = await chromium.launchPersistentContext(join(run, 'profile'), {
    channel: 'chrome', viewport: { width: 390, height: 844 }, serviceWorkers: 'block',
    args: ['--disable-background-networking'],
  })
  t.after(() => context.close())
  const page = context.pages()[0]
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await server.api('settings', { lastDoc: 'ch02', left: false }, 'PATCH')
  await page.goto(origin)

  const reading = page.locator('.central .paper-scroll')
  const socialTime = reading.locator('[data-doc="ch02"] .term[data-concept="t02-social-time"]').first()
  await socialTime.focus()
  const preview = page.getByRole('tooltip')
  await expect(preview).toContainText('马克思')
  const rect = await preview.boundingBox()
  assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 390 && rect.y + rect.height <= 844)
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(socialTime).toBeFocused()
  await socialTime.hover()
  await expect(preview).toContainText('马克思')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Space')

  const card = page.locator('[data-term-card="t02-social-time"]')
  await expect(card).toBeVisible()
  await expect.poll(async () => (await server.api('state')).settings.reference?.doc).toBe('t02-social-time')
  assert.equal((await server.api('state')).settings.reference?.snippet, undefined)
  const back = page.getByRole('button', { name: '返回查阅', exact: true })
  const source = card.locator('[data-term-source="0"]')
  await source.click()
  await expect(page.locator('.knowledge-pane [data-doc="b02-1"] .found-text').first()).toBeInViewport()
  await back.click()
  await expect(source).toBeInViewport()

  await card.getByText('查看参考答案', { exact: true }).click()
  await card.locator('[data-term-assess="practice"]').click()
  await expect(card.getByRole('status')).toHaveText('待巩固')
  await card.locator('[data-term-assess="correct"]').click()
  await expect(card.getByRole('status')).toHaveText('已自评答对')
  await expect.poll(async () => (await server.api('state')).progress['t02-social-time']?.needsPractice).toBe(false)
  await card.locator('[data-term-topic="c21c6195963"]').click()
  await expect(page.locator('.concept-preview h2')).toHaveText('商品二因素与价值')
  await expect(page.locator('.concept-preview > .term-links [data-term-link="t02-social-time"]')).toBeVisible()
  await back.click()
  await expect(card).toBeVisible()
  await page.getByRole('button', { name: '关闭侧栏' }).click()

  const ambiguous = reading.locator('[data-doc="ch02"] .term[data-term-ids*="t02-value"][data-term-ids*="t03-value"]').first()
  await ambiguous.press('Enter')
  const choices = page.locator('.term-chooser')
  await expect(choices.getByRole('button', { name: /马克思/ })).toBeFocused()
  await expect(choices.getByRole('button', { name: /维塞尔/ })).toBeVisible()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  const wieserCard = page.locator('[data-term-card="t03-value"]')
  await expect(wieserCard).toBeVisible()
  await wieserCard.locator('[data-term-sense="t02-value"]').click()
  await expect(page.locator('[data-term-card="t02-value"]')).toBeVisible()
  await back.click()
  await expect(wieserCard).toBeVisible()
  await page.getByRole('button', { name: '关闭侧栏' }).click()

  await socialTime.evaluate(element => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await page.getByRole('toolbar', { name: '选段工具' }).getByRole('button', { name: '划线', exact: true }).click()
  const underline = reading.locator('[data-note].mark-underline').filter({ hasText: '社会必要劳动时间' }).first()
  await underline.click()
  await expect(page.locator('.dialog-editor')).toBeVisible()
  await page.keyboard.press('Escape')
  assert.deepEqual(errors, [])

  await server.api('settings', { page: 'single', panel: null, reference: null }, 'PATCH')
  const { docs } = await server.api('library')
  for (const id of ['b02-1', 'b02-2', 'b02-3']) {
    const volume = await context.newPage()
    const start = Math.floor(docs[id].count * 0.62 / 30) * 30
    const requests = []
    volume.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === `/api/documents/${id}/blocks`) requests.push(Number(url.searchParams.get('start')))
    })
    await volume.goto(`${origin}/#read=${id}&i=${start + 15}`)
    await expect(volume.locator(`.central [data-doc="${id}"][data-block="${start + 15}"]`)).toBeAttached()
    assert.ok(requests.includes(start))
    assert.ok(requests.every(index => index >= start - 60), `${id}: ${requests.join(', ')}`)
    await volume.close()
  }
})
