// Run after npm run build. Only the model provider is simulated. The browser,
// production server, Pi transport, file inspection, SQLite and SSE are real.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { deepReply } from '../../tests/support/p4-wire.ts'

const cwd = process.env.ZHIMO_TEST_PROGRAM || fileURLToPath(new URL('../../', import.meta.url))
await Promise.all(['build/server/main.js', 'dist/index.html'].map(path => access(join(cwd, path))))
const dir = await mkdtemp(join(tmpdir(), 'zhimo-p4-smoke-'))
const host = '127.0.0.1'
const headers = { 'X-Zhimo': 'studio', 'Content-Type': 'application/json' }
const question = '何时需要请教？'
const files = [
  ['提问.txt', '提问之前要先说清楚自己在哪里遇到了困难。'],
  ['练习.txt', '练习能检验学生在请教之后是否理解了解答。'],
]
const errors = []
const interrupt = process.argv.includes('--interrupt')
let browser, server, origin, mode, failOnce = true
let calls = 0
const closeReader = Promise.withResolvers()

function lightReply(input) {
  if (input.candidates) return { passages: [{ candidate: 0, quote: input.candidates[0].quote }] }
  if (input.rows) return { issues: [] }
  if (input.subject) {
    const refs = input.passages.map(row => row.ref)
    return { paragraphs: [
      { kind: 'quote', refs: [refs[0]] },
      { kind: 'analysis', text: '试着复述问题，再用练习检查自己的理解。', refs },
    ] }
  }
  return { title: '学会提问', question,
    books: input.books.map(({ bookId }) => ({ bookId, role: '找出提问和练习的条件' })),
    sections: ['发现疑惑', '如何请教', '独立练习'].map(title => ({ title, question: '如何' + title + '？' })),
  }
}

const model = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const wire = JSON.parse(Buffer.concat(chunks).toString())
    const { content } = wire.messages.find(row => row.role === 'user')
    const input = JSON.parse(typeof content === 'string' ? content : content[0].text)
    calls++
    const retry = mode === 'deep' && failOnce && input.operation === 'layout'
    if (retry) {
      failOnce = false
      await closeReader.promise
      if (interrupt) return
    }
    const result = retry ? {} : mode === 'light' ? lightReply(input) : deepReply(input)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: JSON.stringify(result) }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'local', model: 'local', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}\n\ndata: [DONE]\n\n')
  } catch (error) {
    errors.push(error.message)
    res.writeHead(400).end()
  }
})

async function api(path, options = {}) {
  const response = await fetch(origin + '/api/' + path, { headers, signal: AbortSignal.timeout(5000), ...options })
  assert.equal(response.status, 200, path)
  return response.json()
}

async function start() {
  const probe = createServer()
  probe.listen(0, host)
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  origin = 'http://' + host + ':' + port
  server = spawn(process.execPath, ['build/server/main.js'], { cwd, windowsHide: true,
    env: { ...process.env, ZHIMO_DATA_DIR: dir, ZHIMO_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] })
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

async function restartDuringLayout(taskPath) {
  // Only the child we just spawned is terminated. The model has observed
  // the request and deliberately sent no response, so billing is unknown.
  const before = await api(taskPath)
  const sent = calls
  const exit = once(server, 'exit')
  assert.ok(server.kill('SIGKILL'))
  await exit
  closeReader.resolve()
  await start()
  const paused = await api(taskPath)
  assert.equal(paused.status, 'paused')
  assert.match(paused.error, /尚未确认/)
  assert.equal(paused.outlineVersion, before.outlineVersion)
  assert.equal(paused.usage, before.usage)
  const page = await browser.newPage()
  const actions = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', req => {
    if (req.url().endsWith('/actions')) actions.push(req.postDataJSON().action)
  })
  try {
    await page.goto(origin)
    await page.getByRole('button', { name: /^编书委托/ }).click()
    await page.getByRole('button', { name: '查看委托', exact: true }).click()
    const resume = page.getByRole('button', { name: '恢复委托', exact: true })
    await expect(resume).toBeEnabled()
    assert.equal(calls, sent)
    const replied = page.waitForResponse(r => r.url() === origin + '/api/' + taskPath + '/actions')
    await resume.click()
    assert.equal((await replied).status(), 200)
    assert.deepEqual(actions, ['resume'])
    console.log('Restart paused an unresolved request. No resend before explicit resume.')
  } finally { await page.close() }
}

async function run(target, previous) {
  mode = target
  const deep = mode === 'deep'
  const startCalls = calls
  const page = await browser.newPage({ viewport: deep ? { width: 1330, height: 900 } : { width: 390, height: 844 } })
  const actions = []
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.protocol.startsWith('http') && url.origin !== origin) errors.push(url.hostname)
    if (url.pathname.endsWith('/actions')) actions.push(req.postDataJSON().action)
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const newJob = page.getByRole('dialog', { name: '新建书组' })
  const job = page.getByRole('dialog', { name: '编书委托' })
  const plan = job.getByRole('region', { name: '研究计划', exact: true })
  try {
    await page.goto(origin)
    await button(deep ? '新建书组' : '用《提问与练习》的原著新建委托').click()
    await newJob.getByRole('radio', { name: deep ? '深度精读' : '轻量研究' }).check()
    await newJob.getByLabel(/想读懂什么/).fill(question)
    if (deep) await newJob.getByLabel('选择原著文件').setInputFiles(files.map(([name, text]) =>
      ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })))
    const created = page.waitForResponse(r => r.url() === origin + '/api/commissions' && r.request().method() === 'POST')
    await button('创建书组').click()
    const { id } = await (await created).json()
    const taskPath = 'commissions/' + id
    await expect(button('拟定研究计划')).toBeEnabled()
    const task = await api(taskPath)
    assert.equal(task.mode, target)
    assert.equal(task.materials.length, 2)
    if (previous) assert.ok(task.materials.every(item => !previous.materials.some(old => old.id === item.id)))
    assert.equal(calls, startCalls)
    await button('拟定研究计划').click()
    await expect(plan.getByLabel('研究主题')).toHaveValue(question)
    assert.equal((await api(taskPath)).status, 'needs_confirmation')
    const planCalls = calls
    if (deep) {
      await plan.getByText('直接编辑标题、要点与原著分工').click()
      await plan.getByRole('group', { name: '要点 1' }).getByLabel('要点问题').fill('怎样找出疑问？')
      await button('保存计划修改').click()
      await expect(button('开始研究')).toBeEnabled()
      assert.equal(calls, planCalls)
    }
    await button('开始研究').click()
    let completed = []
    if (deep) {
      // Prove that a disconnected browser cannot interrupt the server's
      // repair, publication or the earlier approved changes to the plan.
      await expect.poll(() => !failOnce, { timeout: 30000 }).toBe(true)
      assert.equal((await api(taskPath)).status, 'running')
      completed = (await api(taskPath + '/tasks')).filter(task => task.status === 'completed')
      assert.equal(completed.filter(task => task.id.startsWith('read-pack-')).length, 2)
      await page.close()
      if (interrupt) await restartDuringLayout(taskPath)
      else closeReader.resolve()
      await expect.poll(async () => (await api(taskPath)).status, { timeout: 45000 }).toBe('published')
    } else await job.getByRole('link', { name: '打开报告' }).click({ timeout: 60000 })
    assert.deepEqual(actions, deep ? ['outline', 'updatePlan', 'confirm'] : ['outline', 'confirm'])
    const done = await api(taskPath)
    assert.equal(done.status, 'published')
    assert.equal(done.incomplete, false, JSON.stringify(done.gaps))
    const unanswered = deep && interrupt ? 1 : 0
    assert.equal(done.usage, (calls - startCalls - unanswered) * 25)
    const group = await api('groups/' + id)
    assert.equal(group.format, deep ? 'reader' : 'report')
    const tasks = await api(taskPath + '/tasks')
    if (deep) {
      for (const earlier of completed) assert.deepEqual(tasks.find(t => t.id === earlier.id), earlier)
      assert.equal(tasks.find(t => t.id === 'edit-plan-layout').attempts, 2)
      assert.deepEqual(tasks.filter(t => t.id.startsWith('read-pack-')).map(t => t.attempts), [1, 1])
      assert.ok(group.concepts.some(term => term.links.some(link => link.citations.length === 2)))
      assert.equal(done.outline.sections[0].question, '怎样找出疑问？')
      assert.deepEqual(group.topics, (await api(taskPath + '/coverage')).topics)
      assert.deepEqual(group.topics.map(topic => topic.question), done.outline.sections.map(section => section.question))
      assert.ok(group.topics[0].argumentIds.length)
    } else {
      assert.equal(group.concepts.length, 0)
      assert.equal(group.chapters.at(-1).id, 'sources')
    }
    const reading = deep ? await browser.newPage() : page
    if (deep) {
      reading.on('pageerror', error => errors.push(error.message))
      await reading.goto(origin)
      await reading.getByRole('link', { name: '打开《提问与练习》', exact: true }).click()
      await reading.getByText('按研究要点查看正文').click()
      await reading.getByRole('button', { name: '怎样找出疑问？', exact: true }).click()
      await expect(reading.locator('[data-reading-block="' + group.topics[0].argumentIds[0] + '"]')).toBeFocused()
    } else {
      const beforeGraph = calls
      await reading.getByRole('button', { name: '报告主干图' }).click()
      const graph = reading.getByRole('dialog', { name: /报告主干图/ })
      await graph.locator('.wb-graph-node.is-cite').first().click()
      await graph.getByRole('button', { name: '核验原文出处' }).click()
      const original = await reading.locator('.source-target mark').textContent()
      assert.ok(files.some(([, text]) => text === original))
      await reading.keyboard.press('Escape')
      if (await graph.isVisible()) await reading.keyboard.press('Escape')
      await expect(graph).toBeHidden()
      assert.equal(calls, beforeGraph)
    }
    const cite = reading.locator('.citation').first()
    await cite.click()
    const quote = await reading.locator('.source-target mark').textContent()
    assert.ok(files.some(([, text]) => text === quote))
    await reading.keyboard.press('Escape')
    await expect(cite).toBeFocused()
    assert.equal(await reading.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
    if (deep) await reading.close()
    console.log(mode, { calls: calls - startCalls, units: tasks.length, preserved: completed.length, actions, chapters: group.chapters.length })
    return done
  } catch (error) {
    if (!page.isClosed()) console.error(await page.locator('body').innerText().catch(() => ''))
    throw error
  } finally { await page.close() }
}

// Optional P5 integration with real published bundles, source files and research checkpoints.
async function verifyLibrary(deep, report) {
  const call = async (path, method = 'GET', body, extra = {}, status = 200) => {
    const result = await fetch(origin + '/api/' + path, { method, headers: { ...(body === undefined ? { 'X-Zhimo': 'studio' } : headers), ...extra },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body) })
    if (result.status !== status) throw Error(path + ' ' + result.status + ': ' + (await result.text()).slice(0, 230))
    return result
  }
  for (const job of [deep, report]) {
    const path = 'groups/' + job.id
    const results = await (await call(path + '/search', 'POST', { scope: 'source', query: '请教' })).json()
    assert.ok(results.items.length)
    const target = results.items[0].target
    assert.equal(target.kind, 'source')
    await call(path + '/annotations', 'POST', { kind: 'note', target, body: 'edition-' + job.id }, {}, 201)
  }
  const isolated = await (await call('groups/' + report.id + '/search', 'POST', { query: 'edition-' + deep.id })).json()
  assert.equal(isolated.totalBlocks, 0)
  const job = await (await call('backups', 'POST', {}, {}, 202)).json()
  await expect.poll(async () => (await api('backups/' + job.id)).state).toBe('ready')
  const data = Buffer.from(await (await call('backups/' + job.id + '/download')).arrayBuffer())
  const { preflightId, archiveSha256 } = await (await call('backups/preflight', 'POST', data, { 'Content-Type': 'application/octet-stream' })).json()
  const restored = await (await call('backups/restore', 'POST', { preflightId, archiveSha256, confirm: true })).json()
  assert.equal(restored.manifest.stats.publishedGroups, 2)
  assert.equal(restored.unlocatableAnnotations.length, 0)
  assert.ok(restored.manifest.stats.manuscripts >= 2)
  assert.equal(restored.canSwitch, false)
  const path = 'groups/' + deep.id
  const summary = await api(path + '/removal')
  assert.equal(summary.notes, 1)
  await call(path, 'DELETE', undefined, {}, 409)
  await call(path + '/preferences', 'POST', { text: '先给原文再解释', scope: 'group' }, {}, 201)
  await call(path, 'DELETE', undefined, { 'X-Zhimo-Removal': summary.revision }, 409)
  const updated = await api(path + '/removal')
  assert.equal(updated.preferences, 1)
  await call(path, 'DELETE', undefined, { 'X-Zhimo-Removal': updated.revision })
  await call(path + '/annotations', 'GET', undefined, {}, 404)
  await call(path + '/preferences', 'GET', undefined, {}, 404)
  assert.equal((await api('groups/' + report.id + '/removal')).notes, 1)
  console.log('Verified both published formats, source anchors, isolated backup and removal.')
}

try {
  model.listen(0, host)
  await once(model, 'listening')
  await start()
  await api('model', { method: 'PUT', body: JSON.stringify({ baseUrl: 'http://' + host + ':' + model.address().port + '/v1', model: 'local' }) })
  browser = await chromium.launch({ channel: 'chrome', headless: true }).catch(() => chromium.launch({ headless: true }))
  const deep = await run('deep')
  const report = await run('light', deep)
  await stop()
  const count = calls
  await start()
  for (const job of [deep, report]) {
    assert.equal((await api('commissions/' + job.id)).status, 'published')
    assert.equal((await api('groups/' + job.id)).title, job.title)
  }
  if (process.argv.includes('--verify-library')) await verifyLibrary(deep, report)
  assert.equal(calls, count)
  assert.deepEqual(errors, [])
  console.log('Restarted with both editions and no additional requests.')
} finally {
  closeReader.resolve()
  await browser?.close()
  await stop()
  model.closeAllConnections()
  await new Promise(resolve => model.close(resolve))
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
