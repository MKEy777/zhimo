// Run from studio after npm run build. Everything writable, including restore state, lives under tmpdir().
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const program = process.env.ZHIMO_TEST_PROGRAM || cwd
const dir = await mkdtemp(join(tmpdir(), 'zhimo-p5-'))
const host = '127.0.0.1'
const headers = { 'X-Zhimo': 'studio', 'Content-Type': 'application/json' }
const output = join(cwd, '.runtime/p5/smoke')
const errors = []
const ten = process.env.ZHIMO_WEB_LIBRARY
let browser, server, origin, calls = 0
const model = createServer((_request, response) => { calls++; response.writeHead(503).end() })
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) })
const group = 'groups/learning'
const annotations = group + '/annotations'
const shot = (page, name) => page.screenshot({ path: join(output, name + '.png') })
const stats = (label, times) => {
  times.sort((a, b) => a - b)
  console.log(label + ' ms', { n: times.length, p50: Math.round(times[9]), p95: Math.round(times[18]), max: Math.round(times.at(-1)) })
}

async function api(path, options = {}) {
  const response = await fetch(origin + '/api/' + path, { headers, signal: AbortSignal.timeout(5000), ...options })
  if (!response.ok) throw Error(path + ' ' + response.status + ' ' + (await response.text()).slice(0, 180))
  return response.json()
}

async function start() {
  const probe = createServer()
  probe.listen(0, host)
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  origin = 'http://' + host + ':' + port
  const runtime = process.env.ZHIMO_TEST_PROGRAM ? join(program, 'runtime/node.exe') : process.execPath
  server = spawn(runtime, ['--import', './observe.mjs', join(program, 'build/server/main.js')], { cwd: dir, windowsHide: true,
    env: { ...process.env, ZHIMO_DATA_DIR: undefined, ZHIMO_PORTABLE_ROOT: undefined, ZHIMO_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(20000) })
  assert.ok(String(line).includes(origin))
  assert.equal((await api('health')).app, 'zhimo-studio')
}

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return
  const exit = once(server, 'exit')
  const force = setTimeout(() => server.kill(), 6000)
  try {
    await api('quit', { method: 'POST', body: '{}' }).catch(() => server.kill())
    await exit
  } finally { clearTimeout(force) }
}

async function reader(width, id = 'learning') {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(6500)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 100)) })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === origin || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
    errors.push('external request ' + url.origin)
    return route.abort()
  })
  await page.goto(origin + '/#read/' + encodeURIComponent(id))
  await page.locator('.reading-scroll').waitFor()
  return page
}

async function exercise(width) {
  const page = await reader(width)
  const button = name => page.getByRole('button', { name, exact: true })
  const escape = () => page.keyboard.press('Escape')
  const means = page.locator('[data-reading-block="means"]')
  const term = means.locator('.inline-term')
  try {
    await button('阅读设置').click()
    await expect(page.locator('.read-settings')).toBeVisible()
    await escape()
    await button('打开精读 Agent').click()
    await button('历史会话').click()
    await expect(page.getByText('暂无历史会话')).toBeVisible()
    await page.reload()
    await term.click()
    await button('在概念图中查看').click()
    await expect(page.locator('.graph-node')).toHaveCount(4)
    await page.getByLabel('按原著过滤').selectOption('xun')
    await expect(page.locator('.graph-node')).toHaveCount(2)
    await page.getByRole('button', { name: /取消筛选/ }).click()
    await expect(page.locator('.graph-node')).toHaveCount(4)
    await page.getByRole('combobox', { name: '关系依据' }).selectOption({ index: 1 })
    await expect(page.getByText(/未附独立出处/)).toBeVisible()
    await page.getByRole('combobox', { name: '关系依据' }).selectOption({ index: 0 })
    await page.getByLabel('搜索图中概念').fill('解惑')
    await page.locator('.graph-results button').first().click()
    await button('上个中心').click()
    await expect(page.locator('.graph-node')).not.toHaveCount(0)
    await shot(page, 'graph-' + width)
    const view = page.locator('.react-flow__viewport')
    const transform = await view.evaluate(el => el.style.transform)
    await page.locator('.index-detail .reference-link').first().click()
    await expect(page.locator('dialog mark').first()).toBeVisible()
    await escape()
    await expect(button('在读本中查看')).toBeVisible()
    assert.equal(await view.evaluate(el => el.style.transform), transform)
    await button('在读本中查看').click()
    await expect(button('返回概念索引')).toBeVisible()
    await escape()
    await expect(button('在读本中查看')).toBeVisible()
    await escape()
    if (await page.locator('.term-peek').isVisible()) await escape()
    const text = means.locator('[data-reading-text]')
    await text.evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await button('划线').click()
    await expect(means.locator('.inline-term .reading-ink')).toHaveText('善假于物')
    assert.equal(await text.textContent(), (await api(group)).chapters[0].blocks.find(b => b.id === 'means').text)
    await term.click()
    await expect(page.locator('.term-peek')).toBeVisible()
    await escape()
    await means.locator('.citation').click()
    await expect(page.locator('dialog mark').first()).toBeVisible()
    await escape()
    await shot(page, 'reading-' + width)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await searchUI(page, width)
    console.log('Reader, graph, original text, history, marks, search OK', width)
  } catch (error) {
    await shot(page, 'failure-' + width)
    throw error
  } finally { await page.close() }
}

async function searchUI(page, width) {
  await page.keyboard.press('Control+Shift+f')
  await expect(page.locator('.reading-tools-panel')).toBeVisible()
  const input = page.getByLabel('搜索当前书组')
  await input.fill('节拍')
  await input.press('Enter')
  const hit = page.locator('.zs-hit-main').first()
  await expect(hit).toContainText('节拍')
  await shot(page, 'search-' + width)
  await page.waitForTimeout(450) // Allow a pending manual scroll to reach SQLite before taking the baseline.
  const prior = (await api(group)).progress
  await hit.click()
  await expect(page.locator('.reading-hit').first()).toHaveText('节拍')
  await page.waitForTimeout(450)
  assert.deepEqual((await api(group)).progress, prior)
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('节拍')
  await input.fill('善假于物')
  await input.press('Enter')
  await page.locator('.zs-hit-main').filter({ has: page.locator('.zs-cat-source') }).first().click()
  await expect(page.locator('dialog mark').first()).toHaveText('善假于物')
  await page.getByRole('button', { name: '记原文笔记' }).click()
  const editor = page.getByLabel('笔记正文', { exact: true })
  await editor.fill('读到这里，先回想一个自己的例子。')
  await shot(page, 'note-' + width)
  await page.getByRole('button', { name: '立即保存' }).click()
  await expect(page.locator('.ann-panel')).toContainText('已保存')
  await page.getByRole('button', { name: '关闭笔记面板' }).click()
  await expect(input).toHaveValue('善假于物')
  await page.getByRole('button', { name: '关闭全文检索' }).click()
}

async function checkResume() {
  const page = await reader(1330)
  const scroller = page.locator('.reading-scroll')
  // Allow Chromium to deliver the scroll event but close before the normal 350 ms save.
  await scroller.evaluate(box => new Promise(resolve => {
    box.scrollTop = box.scrollHeight
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await page.close({ runBeforeUnload: true })
  await expect.poll(async () => (await api(group)).progress?.percent).toBe(100)
  const reopened = await reader(1330)
  try {
    const box = reopened.locator('.reading-scroll')
    assert.ok(await box.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1))
    await reopened.keyboard.press('Control+Shift+f')
    const input = reopened.getByLabel('搜索当前书组')
    await input.fill('节拍')
    await input.press('Enter')
    await reopened.locator('.zs-hit-main').first().click()
    await expect(reopened.locator('.reading-hit').first()).toHaveText('节拍')
    await reopened.reload()
    await box.waitFor()
    assert.ok(await box.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1))
    assert.equal((await api(group)).progress.percent, 100)
    console.log('Early close, reopen and reload during preview preserved the last page.')
  } finally { await reopened.close() }
}

async function exportsTest() {
  for (const hidden of [false, true]) {
    const note = { kind: 'note', opId: 'test-' + hidden, body: hidden ? 'P5PRIVATE' : '先录一遍自己的练习。\n请朋友指出哪一拍开始落后。', private: hidden, tags: ['复读'] }
    await post(annotations, note)
    await post(annotations, note)
  }
  for (const format of ['markdown', 'json']) {
    const res = await fetch(origin + '/api/' + annotations + '/export', { headers, method: 'POST', body: JSON.stringify({ format, mode: 'all' }) })
    assert.ok(res.ok)
    const body = await res.text()
    assert.ok(body.includes('哪一拍开始落后') && !body.includes('P5PRIVATE'))
    assert.equal(res.headers.get('X-Zhimo-Export-Count'), process.argv.includes('--api') ? '2' : '3')
    if (format === 'json') JSON.parse(body)
    await writeFile(join(output, 'sample.' + (format === 'json' ? 'json' : 'md')), body)
  }
}

async function verifySearch() {
  const find = (query, scope = 'note') => post(group + '/search', { query, scope })
  assert.equal((await find('P5PRIVATE')).totalBlocks, 0)
  assert.equal((await find('哪一拍开始落后')).totalBlocks, 1)
  const original = (await api(group)).chapters[0].blocks[0].text
  const where = { chapterId: 'borrow', blockId: 'opening' }
  const replacement = '一次新的尝试 P5CHANGED'
  await post(group + '/replace', { ...where, original, replacement })
  assert.equal((await find('P5CHANGED', 'reader')).totalBlocks, 1)
  await post(group + '/undo', { ...where, original: replacement })
  assert.equal((await find('P5CHANGED', 'reader')).totalBlocks, 0)
  const hidden = await fetch(origin + '/api/' + group, { method: 'DELETE', headers: { 'X-Zhimo': 'studio' } })
  assert.equal(hidden.status, 200)
  const missing = await fetch(origin + '/api/' + group + '/search', { method: 'POST', headers, body: JSON.stringify({ query: '哪一拍开始落后' }) })
  assert.equal(missing.status, 404)
  await post('sample/restore', {})
  assert.equal((await find('哪一拍开始落后')).totalBlocks, 1)
  if (!ten) return
  const library = (await api('groups')).find(g => g.books.length === 10)
  assert.ok(library)
  const resolve = query => post('groups/' + encodeURIComponent(library.id) + '/search',
    { query, scope: 'source', options: { zhVariant: false, ignoreCase: true } })
  const samples = []
  const counts = { '人': 9394, '资本': 7024, '剩余价值': 1303, '生产资料': 643, 'capital': 156, '，': 18289 }
  for (const [query, n] of Object.entries(counts)) {
    const t = performance.now()
    const result = await resolve(query)
    assert.equal(result.totalBlocks, n)
    console.log(query, result.totalBlocks, result.engine, Math.round(performance.now() - t))
    for (const item of result.items) for (const m of item.matches) assert.equal(m.target.text.toLowerCase(), query)
  }
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    await resolve(Object.keys(counts)[i % 6])
    samples.push(performance.now() - t)
  }
  stats('Ten books API', samples)
}

async function perf() {
  const library = (await api('groups')).find(g => g.books.length === 10)
  const page = await reader(1330, library.id)
  try {
    const series = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      const wait = async predicate => {
        const end = performance.now() + 12000
        while (!predicate()) {
          if (performance.now() > end) throw Error('Timed out: ' + predicate)
          await frame()
        }
        await frame()
      }
      const el = selector => document.querySelector(selector)
      const times = { term: [], source: [], local: [], search: [] }
      const term = [...document.querySelectorAll('.inline-term')].find(b => b.textContent.length > 1)
      const citation = el('.citation')
      await wait(() => el('[aria-label="全文检索"]'))
      for (let i = 0; i < 21; i++) {
        term.scrollIntoView({ block: 'center' })
        const a = performance.now()
        term.click()
        await wait(() => el('.term-peek'))
        if (i) times.term.push(performance.now() - a)
        el('[aria-label="关闭词卡"]').click()
        await wait(() => !el('.term-peek'))
        citation.scrollIntoView({ block: 'center' })
        const b = performance.now()
        citation.click()
        await wait(() => el('.source-dialog mark'))
        if (i) times.source.push(performance.now() - b)
        el('.source-dialog .dialog-bar button').click()
        await wait(() => !el('.source-dialog'))
      }
      el('[aria-label="概念索引"]').click()
      await wait(() => el('.index-toolbar'))
      const find = label => [...document.querySelectorAll('.index-toolbar button')].find(btn => btn.textContent.includes(label))
      find('关系图').click()
      await wait(() => el('.graph-node'))
      for (let i = 0; i < 22; i++) {
        const count = document.querySelectorAll('.graph-node').length
        const t = performance.now()
        find(i % 2 ? '收起外围' : '展开两层').click()
        await wait(() => el('.graph-node') && document.querySelectorAll('.graph-node').length !== count)
        if (i >= 2) times.local.push(performance.now() - t)
      }
      const full = performance.now()
      const scope = el('.graph-scope select')
      scope.value = 'global'
      scope.dispatchEvent(new Event('change', { bubbles: true }))
      await wait(() => document.querySelectorAll('.graph-node').length === 180)
      const graph = Math.round(performance.now() - full)
      el('.concept-dialog .dialog-bar button').click()
      await wait(() => !el('.concept-dialog'))
      el('button[aria-label="全文检索"]').click()
      await wait(() => el('.zs-form input'))
      const input = el('.zs-form input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      const queries = ['人', '资本', '剩余价值', '生产资料']
      for (let i = 0; i < 24; i++) {
        const q = queries[i % queries.length]
        setter.call(input, q)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await frame()
        const start = performance.now()
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await wait(() => el('.zs-hit-main .zs-snippet mark')?.textContent === q && !el('.zs-submit-btn').disabled)
        if (i >= 4) times.search.push(performance.now() - start)
      }
      return { times, graph }
    })
    console.log('Global layout ms', series.graph)
    for (const [name, values] of Object.entries(series.times)) stats('Browser ' + name, values)
  } finally { await page.close() }
}

async function backup() {
  const before = await api('backups/overview')
  assert.equal(before.customDir, false)
  const where = { chapterId: 'borrow', blockId: 'opening' }
  const original = (await api(group)).chapters[0].blocks[0].text
  const replacement = '保留撤销依据的测试段落。'
  await post(group + '/replace', { ...where, original, replacement })
  const place = { ...where, offset: 2, percent: 8 }
  await api(group + '/progress', { method: 'PUT', body: JSON.stringify(place) })
  const startTime = performance.now()
  let job = await post('backups', { browserSettings: { version: 1, readingPreferences: { size: 20, theme: 'night' } } })
  const jobPath = 'backups/' + job.id
  for (let i = 0; i < 600 && job.state === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    job = await api(jobPath)
  }
  assert.equal(job.state, 'ready', job.error)
  const archive = await fetch(origin + '/api/' + jobPath + '/download', { headers })
  const bytes = Buffer.from(await archive.arrayBuffer())
  assert.equal(bytes.length, job.archiveSize)
  console.log('Archive', bytes.length, 'bytes', Math.round(performance.now() - startTime), 'ms')
  const preflight = body => fetch(origin + '/api/backups/preflight', {
    headers: { ...headers, 'Content-Type': 'application/octet-stream' }, method: 'POST', body })
  assert.equal((await preflight(bytes.subarray(0, bytes.length - 8))).ok, false)
  const restoreTime = performance.now()
  const response = await preflight(bytes)
  if (!response.ok) throw Error(await response.text())
  const { verified, preflightId, archiveSha256 } = await response.json()
  assert.ok(verified)
  assert.equal(archiveSha256, job.archiveSha256)
  const restored = await post('backups/restore', { preflightId, archiveSha256, confirm: true })
  assert.equal(restored.unlocatableAnnotations.length + restored.invalidPositions + restored.unappliedEdits, 0)
  assert.equal(restored.browserSettings.readingPreferences.theme, 'night')
  assert.equal(restored.manifest.stats.annotations, before.stats.annotations)
  console.log('Preflight + restore', Math.round(performance.now() - restoreTime), 'ms', restored.manifest.stats.annotations, 'annotations')
  await post(annotations, { kind: 'note', body: 'AFTER_SNAPSHOT' })
  await post('backups/switch', { libraryId: restored.libraryId, confirm: true, restart: false })
  await stop()
  await start()
  assert.equal((await api('backups/overview')).activeLibraryId, restored.libraryId)
  const stale = await fetch(origin + '/api/' + annotations, { method: 'POST', headers: { ...headers, 'X-Zhimo-Library': 'original' },
    body: JSON.stringify({ kind: 'note', body: 'stale tab' }) })
  assert.equal(stale.status, 409)
  const recovered = await api(group)
  assert.deepEqual(recovered.progress, place)
  assert.equal(recovered.chapters[0].blocks[0].text, replacement)
  assert.equal((await post(group + '/undo', { ...where, original: replacement })).text, original)
  assert.equal((await post(group + '/search', { query: 'AFTER_SNAPSHOT' })).totalBlocks, 0)
  assert.equal((await api('backups/overview')).stats.privateAnnotations, 1)
  await post('backups/rollback', { confirm: true, restart: false })
  await stop()
  await start()
  assert.equal((await post(group + '/search', { query: 'AFTER_SNAPSHOT' })).totalBlocks, 1)
  assert.equal((await api(group)).chapters[0].blocks[0].text, replacement)
  console.log('Switched, verified and rolled back isolated library.')
}

try {
  await mkdir(output, { recursive: true })
  // Observe outbound TCP from the application process and its Node workers, without logging addresses or credentials.
  await writeFile(join(dir, 'observe.mjs'), `
    import { subscribe } from 'node:diagnostics_channel'
    import { appendFileSync } from 'node:fs'
    subscribe('net.client.socket', () => appendFileSync('connections.log', '1'))
  `)
  await cp(join(program, 'dist'), join(dir, 'dist'), { recursive: true })
  if (ten) {
    await mkdir(join(dir, '.local'))
    await copyFile(join(ten, 'legacy.json'), join(dir, '.local/legacy.json'))
  }
  model.listen(0, host)
  await once(model, 'listening')
  await start()
  browser = await chromium.launch({ channel: 'chrome', headless: true }).catch(() => chromium.launch({ headless: true }))
  console.log(process.version, browser.version())
  if (process.argv.includes('--perf-only')) {
    await perf()
  } else {
    if (process.argv.includes('--api')) {
      const text = (await api(group)).chapters[0].blocks[3].text
      await post(annotations, { kind: 'highlight', target: { kind: 'reader', chapterId: 'borrow', blockId: 'means', from: 0, to: text.length, text } })
    } else await exercise(1330)
    if (!process.argv.includes('--api')) await checkResume()
    await exportsTest()
    await api('model', { method: 'PUT', body: JSON.stringify({ baseUrl: 'http://' + host + ':' + model.address().port + '/v1', model: 'local' }) })
    await stop()
    await start()
    if (!process.argv.includes('--api')) await exercise(390)
    await verifySearch()
    await backup()
    if (ten && !process.argv.includes('--api')) await perf()
  }
  assert.equal(calls, 0)
  assert.equal((await readdir(dir)).includes('connections.log'), false, 'Unexpected outbound TCP in offline app')
  assert.deepEqual(errors, [])
  console.log('Offline OK, model requests', calls)
} finally {
  await browser?.close()
  await stop()
  model.closeAllConnections()
  await new Promise(resolve => model.close(resolve))
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
