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
const production = term('t01-production', '生产一般', 'b01', ['生产'])
const introRelations = term('t01-relations', '生产关系', 'b01')
const capitalRelations = term('t02-relations', '生产关系', 'b02')
const price = term('t02-price', '价格', 'b02')
const wieserPrice = term('t03-price', '价格', 'b03')
const interest = term('t02-interest', '利息', 'b02')
const wieserInterest = term('t03-interest', '利息', 'b03')
const rent = term('t02-rent', '地租', 'b02')
const wieserRent = term('t03-rent', '地租', 'b03')
const naturalValue = term('t03-natural-value', '自然价值', 'b03')
const theme = { id: 'theme', title: '价值', kind: 'concept', books: ['b02'] }
const comparison = chapter('ch02', 'b02', 'b03')

function library(docs = [marx, wieser, social, necessary, marginal, need, utility, theme]) {
  return {
    docs: Object.fromEntries(docs.map(doc => [doc.id, doc])),
    books: [book('b01', '《政治经济学批判》序言与导言', '马克思'), book('b02', '资本论', '马克思'),
      book('b03', '自然价值', '维塞尔'), book('b05', '21世纪资本论', '皮凯蒂'),
      book('b06', '制度、制度变迁与经济绩效', '诺思'), book('b11', 'Natural Value · 英文参考版', '维塞尔')],
  }
}

function annotate(text, doc, options = {}) {
  const { lib = library(), seen = { terms: new Set(), concepts: new Set() }, notes = [],
    runs = [{ from: 0, to: text.length }] } = options
  return matchAnnotations(lib, doc, { i: 7 }, text, runs, seen, automaticTermBooks(lib, doc), notes)
    .filter(match => match.kind === 'term').map(match => [match.label, match.ids])
}

test('独立术语随各原著、读本与主题卡的来源标注', () => {
  for (const id of ['b02-1', 'b02-2', 'b02-3']) {
    assert.deepEqual(annotate('商品价值与价值。', original(id, 'b02')), [['商品价值', ['t02-value']]])
  }
  assert.deepEqual(annotate('生产一般与边际效用。', original('b01', 'b01'), { lib: library([production, marginal]) }), [
    ['生产一般', ['t01-production']],
  ])
  assert.deepEqual(annotate('价值。', chapter('ch06', 'b02', 'b04')), [['价值', ['t02-value']]])
  assert.deepEqual(annotate('价值。', theme), [['价值', ['t02-value']]])
  assert.deepEqual(annotate('边际效用。', original('b03', 'b03')), [['边际效用', ['t03-marginal']]])
  assert.deepEqual(annotate('边际效用。', original('b11', 'b11')), [])
  assert.deepEqual(annotate('边际效用。', original('b06', 'b06')), [])
  assert.deepEqual(annotate('价值。', chapter('ch10', 'b07')), [])
  assert.deepEqual(annotate('边际效用。', chapter('ch07', 'b02', 'b03', 'b05')), [['边际效用', ['t03-marginal']]])
  const naturalTheme = { id: 'natural-theme', kind: 'concept', sources: [{ book: 'b03' }] }
  assert.deepEqual(annotate('边际效用与社会必要劳动时间。', naturalTheme), [['边际效用', ['t03-marginal']]])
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

test('同一作者的著作按书名和引文出处区分，沿用紧邻的句间所指', () => {
  const lib = library([introRelations, capitalRelations, production, naturalValue, marginal])
  const doc = chapter('ch09', 'b01', 'b02', 'b06')
  assert.deepEqual(annotate('马克思在《政治经济学批判》序言讨论生产关系。《资本论》另从分配讨论。马克思据此解释生产关系。', doc, { lib }), [
    ['生产关系', ['t01-relations']], ['生产关系', ['t02-relations']],
  ])
  assert.deepEqual(annotate('马克思讨论：「这些生产关系的总和构成社会的经济结构。」（序言）', doc, { lib }), [
    ['生产关系', ['t01-relations']],
  ])
  assert.deepEqual(annotate('诺思分析制度的生产关系。维塞尔研究边际效用。', chapter('ch09', 'b01', 'b06'), { lib }), [
    ['边际效用', ['t03-marginal']],
  ])
  assert.deepEqual(annotate('《自然价值》里，维塞尔谈到自然价值。', chapter('ch01', 'b01'), { lib }), [
    ['自然价值', ['t03-natural-value']],
  ])
  const crossTheme = { id: 'cross-theme', kind: 'concept', sources: [{ book: 'b01' }, { book: 'b02' }] }
  assert.deepEqual(annotate('《政治经济学批判》说生产关系，《资本论》对照生产关系。', crossTheme, { lib }), [
    ['生产关系', ['t01-relations']], ['生产关系', ['t02-relations']],
  ])
})

test('价格、利息和地租有作者线索时保留对应释义', () => {
  const lib = library([price, wieserPrice, interest, wieserInterest, rent, wieserRent])
  const prices = chapter('ch03', 'b02', 'b03')
  const income = chapter('ch07', 'b02', 'b03', 'b05')
  assert.deepEqual(annotate('市场有价格。马克思讨论价格，维塞尔也讨论价格。', prices, { lib }), [
    ['价格', ['t02-price']], ['价格', ['t03-price']],
  ])
  assert.deepEqual(annotate('马克思的价格和维塞尔的价格有不同含义。', prices, { lib }), [
    ['价格', ['t02-price']], ['价格', ['t03-price']],
  ])
  assert.deepEqual(annotate('马克思讲价格。他又说：「价格是社会的事实。」（《自然价值》第109页）', prices, { lib }), [
    ['价格', ['t02-price']], ['价格', ['t03-price']],
  ])
  assert.deepEqual(annotate('马克思解释利息与地租。维塞尔说明收益如何分配。其后讨论地租与利息。', income, { lib }), [
    ['利息', ['t02-interest']], ['地租', ['t02-rent']], ['地租', ['t03-rent']], ['利息', ['t03-interest']],
  ])
  assert.deepEqual(annotate('皮凯蒂解释利息。有哪些地租？', income, { lib }), [])
  assert.deepEqual(annotate('利息和地租由谁获得？两边都讨论价格。', income, { lib }), [])
  assert.deepEqual(annotate('维塞尔解释价格、利息与地租。', original('b02-3', 'b02'), { lib }), [
    ['价格', ['t02-price']], ['利息', ['t02-interest']], ['地租', ['t02-rent']],
  ])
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
  const common = ['生产', '社会', '个人', '具体', '抽象'].map((title, i) => term(`t01-short-${i}`, title, 'b01'))
  assert.deepEqual(annotate('个人在社会中生产产品。具体情况仍可抽象讨论。生产一般。', original('b01', 'b01'), {
    lib: library([...common, production]),
  }), [['生产一般', ['t01-production']]])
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
  for (const id of ['b01', 'b02-1', 'b02-2', 'b02-3', 'b03']) {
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

  const findTerm = (book, title) => {
    const entry = Object.values(docs).find(doc => doc.kind === 'term' && doc.book === book && doc.title === title)
    assert.ok(entry, `${book} ${title}`)
    return entry
  }
  const light = findTerm('b01', '普照的光')
  const base = findTerm('b01', '经济基础')
  const marketPrice = findTerm('b03', '价格')
  const landRent = findTerm('b03', '地租')
  const utility = docs['t03-marginal']
  const checks = [
    ['ch01', light], ['ch03', marketPrice], ['ch07', landRent], ['ch09', base],
    ['c9c4769838d', findTerm('b01', '思维中的具体')], ['c9c4769838d', findTerm('b02', '抽象力')],
  ]
  for (const [doc, term] of checks) {
    await page.goto(`${origin}/?case=${doc}#read=${doc}&i=0`)
    await expect(reading.locator(`[data-doc="${doc}"] [data-term-ids="${term.id}"]`).first()).toBeAttached()
  }
  for (const term of [light, utility]) {
    const citation = term.citations[0]
    await page.goto(`${origin}/?case=${citation.doc}#read=${citation.doc}&i=${citation.i}`)
    const originalBlocks = reading.locator(`[data-doc="${citation.doc}"]`)
    await expect(originalBlocks.locator('[data-term-ids]').first()).toBeAttached()
    const ids = await originalBlocks.locator('[data-term-ids]').evaluateAll(marks => marks.flatMap(mark => mark.dataset.termIds.split(',')))
    assert.ok(ids.every(id => docs[id].book === term.book), ids.join(', '))
  }

  await server.api('settings', { tips: false, page: 'scroll', panel: null, reference: null }, 'PATCH')
  await page.goto(`${origin}/?case=manual#read=ch02&i=0`)
  const paragraph = reading.locator('[data-doc="ch02"] .block-content').filter({ hasText: utility.title }).first()
  await expect(paragraph).toBeAttached()
  await expect(reading.locator('[data-term-ids]')).toHaveCount(0)
  await paragraph.evaluate((element, title) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      const start = node.textContent.indexOf(title)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + title.length)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return
    }
    throw new Error(`找不到可选中的文字 ${title}`)
  }, utility.title)
  await page.getByRole('toolbar', { name: '选段工具' }).getByRole('button', { name: '查概念' }).click()
  await expect(page.locator(`[data-source="${utility.id}"]`).first()).toBeVisible()
  assert.deepEqual(errors, [])
})
