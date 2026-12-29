// Run after npm run build. --live explicitly enables the configured model only for the built-in public sample.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { modelSettings } from '../../build/server/agent/model.js'
import { threadHistory } from '../../build/server/agent/history.js'
import { liveModel } from './live-model.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const program = process.env.ZHIMO_TEST_PROGRAM || root
const dir = await mkdtemp(join(tmpdir(), 'zhimo-p6-'))
const data = join(dir, '.local')
const live = process.argv.includes('--live')
const group = 'groups/learning'
const headers = { 'X-Zhimo': 'studio', 'Content-Type': 'application/json' }
let origin, server, browser
const browserIssues = []

function configureSample() {
  const { selected, keyId, ciphertext } = liveModel()
  const db = new DatabaseSync(join(data, 'studio.sqlite3'))
  try {
    const settings = modelSettings(db)
    if (selected.id) {
      db.prepare('INSERT INTO agent_model_profile VALUES(?,?,?,?,?)')
        .run(selected.id, selected.base_url, selected.model, selected.endpoint, selected.options)
      db.prepare('INSERT INTO agent_default_profile VALUES(1,?)').run(selected.id)
    } else {
      db.prepare('INSERT INTO agent_model VALUES(1,?,?,?)').run(selected.base_url, selected.model, selected.endpoint)
    }
    if (ciphertext) db.prepare('INSERT INTO agent_credential VALUES(?,?)').run(keyId, ciphertext)
    console.log('Public sample only, provider model', settings.info().model)
  } finally {
    db.close()
  }
}

async function call(path, body, method = body ? 'POST' : 'GET') {
  const binary = Buffer.isBuffer(body)
  const res = await fetch(origin + '/api/' + path, {
    method, headers: binary ? { ...headers, 'Content-Type': 'application/octet-stream' } : headers,
    body: binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(path.endsWith('/agent') ? 190000 : 15000),
  })
  if (!res.ok) throw Error(path + ' ' + res.status + ' ' + (await res.text()).slice(0, 120))
  return res
}

const api = async (...args) => (await call(...args)).json()
const local = (path, ...args) => api(group + '/' + path, ...args)
async function start() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  origin = 'http://127.0.0.1:' + port
  const runtime = process.env.ZHIMO_TEST_PROGRAM ? join(program, 'runtime/node.exe') : process.execPath
  server = spawn(runtime, [join(program, 'build/server/main.js')], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ZHIMO_DATA_DIR: undefined, ZHIMO_PORTABLE_ROOT: undefined, ZHIMO_PORT: String(port) },
  })
  await once(server.stdout, 'data', { signal: AbortSignal.timeout(20000) })
  assert.equal((await api(group)).workbench, true)
}

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return
  const exit = once(server, 'exit')
  const force = setTimeout(() => server.kill(), 6500)
  try {
    await api('quit', {}).catch(() => server.kill())
    await exit
  } finally { clearTimeout(force) }
}

async function roundTrip() {
  let job = await api('backups', {})
  const path = 'backups/' + job.id
  for (let i = 0; job.state === 'running' && i < 300; i++) {
    await delay(100)
    job = await api(path)
  }
  assert.equal(job.state, 'ready', job.error)
  const bytes = Buffer.from(await (await call(path + '/download')).arrayBuffer())
  const { preflightId, archiveSha256 } = await api('backups/preflight', bytes)
  const restored = await api('backups/restore', { preflightId, archiveSha256, confirm: true })
  assert.equal(restored.unlocatableAnnotations.length + restored.invalidPositions + restored.unappliedEdits, 0)
  await api('backups/switch', { libraryId: restored.libraryId, confirm: true, restart: false })
  await stop()
  await start()
  assert.equal((await api('backups/overview')).activeLibraryId, restored.libraryId)
  console.log('Restored isolated library', bytes.length, 'bytes')
}

function stats(name, times) {
  times.sort((a, b) => a - b)
  console.log(name, 'p95 ms', Math.round(times[Math.ceil(times.length * .95) - 1]), 'samples', times.length)
}

function seedConversation() {
  const db = new DatabaseSync(join(data, 'studio.sqlite3'))
  try {
    const history = threadHistory(db)
    const selection = { profileId: 'primary', thinking: 'off' }
    const { id, turnId } = history.start('learning', undefined,
      { id: randomUUID(), role: 'user', text: '如何借助外物？' }, selection)
    history.finish('learning', id, turnId, {
      id: randomUUID(), role: 'assistant', text: '借船可以渡河。', citations: ['boat'],
    }, { selection, entries: [] })
  } finally { db.close() }
}

async function exerciseHistory(reopen) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => browserIssues.push(error.message))
  try {
    await page.goto(origin + '/#work/learning')
    await page.locator('.work-history .history-item').filter({ hasText: '如何借助外物' }).click()
    const turn = page.locator('.agent-work .turn.assistant').first()
    await expect(turn).toContainText('借船可以渡河')
    if (!reopen) {
      const [response] = await Promise.all([
        page.waitForResponse(res => res.request().method() === 'POST' &&
          (res.url().endsWith('/save') || !res.ok())),
        turn.getByRole('button', { name: '存为笔记' }).click({ timeout: 5000 }),
      ])
      const action = await response.json()
      assert.ok(response.ok(), JSON.stringify(action))
      assert.equal(action.target.kind, 'note')
      await expect(turn.locator('.wb-action-card').first()).toBeVisible()
      const { item } = await local('annotations/' + action.target.id)
      assert.ok(item.body.includes('借船可以渡河'))
      return item.artifactIds[0]
    }
    const noteAction = turn.locator('.wb-action-card').filter({ hasText: '已保存笔记' })
    await noteAction.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(turn.locator('.wb-action-card.status-undone')).toContainText('已撤销')
    await page.reload()
    await page.locator('.work-history .history-item').first().click()
    await expect(turn.locator('.wb-action-card.status-undone')).toContainText('已撤销')
  } catch (error) {
    console.error(await page.locator('.agent-work').ariaSnapshot(), browserIssues)
    throw error
  } finally { await page.close() }
}

async function timeCall(times, operation) {
  const start = performance.now()
  const result = await operation()
  times.push(performance.now() - start)
  return result
}

async function benchmark(candidate, artifactId) {
  const reads = [], writes = [], applies = [], undos = []
  for (let i = 0; i < 21; i++) {
    const artifact = await timeCall(reads, () => local('artifacts/' + artifactId))
    assert.equal(artifact.content.text, '借船可以渡河。')
    const { item } = await timeCall(writes, () => local('annotations', {
      opId: randomUUID(), kind: 'note', body: '独立记录 ' + i,
    }))
    assert.ok(item.id)
    const preview = await local('rewrites/preview', candidate)
    const result = await timeCall(applies, () => local('rewrites/' + preview.id + '/apply', { opId: randomUUID() }))
    await timeCall(undos, () => local('rewrites/' + result.revisionId + '/undo', { opId: randomUUID() }))
  }
  for (const [name, series] of Object.entries({ reads, writes, applies, undos })) stats(name, series.slice(1))
}

async function exerciseReader(id, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => browserIssues.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue()
    browserIssues.push(url.origin)
    return route.abort()
  })
  try {
    await page.goto(origin + '/#read/' + encodeURIComponent(id))
    await page.locator('.reading-scroll').waitFor()
    const times = await page.evaluate(async () => {
      const blocks = [...document.querySelectorAll('.reading-chapter')].map(section =>
        [...section.querySelectorAll('[data-kind="p"] [data-reading-text]')]).find(list => list.length > 1)
      if (!blocks) throw Error('Missing test selection')
      const [first, second] = blocks
      first.scrollIntoView({ block: 'center' })
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      await frame()
      await frame()
      const samples = []
      for (let i = 0; i < 21; i++) {
        const range = document.createRange()
        range.setStart(first, 0)
        range.setEnd(second, second.childNodes.length)
        const now = performance.now()
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        while (!document.querySelector('.selection-menu')?.checkVisibility({ visibilityProperty: true })) {
          await frame()
          if (performance.now() - now > 2500) throw Error('No selection menu')
        }
        if (i > 0) samples.push(performance.now() - now)
        if (i === 20) break
        selection.removeAllRanges()
        await frame()
        await frame()
      }
      return samples
    })
    stats('Selection ' + width, times)
    const menu = page.locator('.selection-menu')
    const box = await menu.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1)
    const highlight = page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/annotations'))
    await menu.getByRole('button', { name: '划线' }).click()
    const saved = await highlight
    assert.ok(saved.ok(), 'Failed to save highlight: ' + saved.status())
    const { item } = await saved.json()
    assert.equal(item.kind, 'highlight')
    assert.equal(item.anchors.length, 2)
    await page.reload()
    await expect(page.locator('.reading-ink').first()).toBeVisible()
  } finally { await page.close() }
}

async function seedNotes(parts) {
  const notes = []
  for (const [i, kind] of ['note', 'note', 'highlight'].entries()) {
    const target = { ...parts[i % 2], kind: 'reader' }
    notes.push((await local('annotations', { opId: randomUUID(), target, kind, body: i < 2 ? '我的思考 ' + i : '' })).item)
  }
  return notes
}

async function verifyEndMarks() {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => browserIssues.push(error.message))
  try {
    await page.goto(origin + '/#read/learning')
    const badge = page.locator('.reader-block[data-chapter="teach"] .end-marks')
    await expect(badge).toHaveCount(1)
    await expect(badge).toContainText('2 条笔记 · 1 处划线')
    await badge.click()
    await expect(page.getByText('此处记录（3）', { exact: true })).toBeVisible()
    await expect(page.locator('.ann-list:visible > li')).toHaveCount(3)
    await expect(page.locator('.ann-list:visible')).toContainText('我的思考 0')
    await expect(page.locator('.ann-list:visible')).toContainText('我的思考 1')
  } finally { await page.close() }
}

async function offline() {
  browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())
  const artifactId = await exerciseHistory(false)
  const concept = await local('artifacts/' + artifactId + '/save',
    { opId: randomUUID(), as: 'concept', title: '借船渡河的例子' })
  assert.equal(concept.target.kind, 'concept')
  const { item: cardNote } = await local('annotations', { kind: 'note', body: '我自己的词卡笔记',
    target: concept.target, opId: randomUUID() })
  const groups = await api('groups')
  for (const item of groups.filter(g => g.id === 'learning' || g.books.length === 10)) {
    const path = 'groups/' + encodeURIComponent(item.id)
    await exerciseReader(item.id, 1330)
    await exerciseReader(item.id, 390)
    const times = []
    for (let j = 0; j < 21; j++) {
      const t = performance.now()
      const map = await api(path + '/map')
      if (j) times.push(performance.now() - t)
      assert.equal(map.books.length, item.books.length)
      assert.equal(map.chapters.length, item.chapters.length)
      if (item.books.length === 10) assert.equal(new Set(map.books.flatMap(book => book.sourceIds)).size, 12)
    }
    stats('Map for ' + item.books.length + ' books', times)
  }
  const { chapters } = await api(group)
  const parts = chapters[1].blocks.slice(0, 2).map(block => ({
    chapterId: chapters[1].id, blockId: block.id, text: block.text, from: 0, to: block.text.length,
  }))
  const notes = await seedNotes(parts)
  const candidate = { range: { parts }, paragraphs: [{ text: '韩愈说老师能帮助解惑。朋友听录音时，帮你指出了弹琴的问题。', citations: ['ask'] }] }
  await benchmark(candidate, artifactId)
  const preview = await local('rewrites/preview', candidate)
  assert.equal(preview.blocked, undefined, preview.blocked)
  assert.deepEqual([preview.notes, preview.highlights], [2, 1])
  const apply = 'rewrites/' + preview.id + '/apply'
  const operation = { opId: randomUUID() }
  const result = await local(apply, operation)
  assert.equal((await local(apply, operation)).revisionId, result.revisionId)
  const block = result.group.chapters[1].blocks[0]
  assert.equal(block.text, candidate.paragraphs[0].text)
  const later = await local('annotations', { kind: 'note', body: '采纳后新增', opId: randomUUID(),
    target: { kind: 'reader', chapterId: 'teach', blockId: block.id, from: 0, to: 2, text: block.text.slice(0, 2) } })
  const saved = await local('preferences', { text: '先举例，再解释。', scope: 'group' })
  await roundTrip()
  assert.equal((await local('annotations/' + cardNote.id)).item.anchor.status, 'verified')
  assert.ok((await local('map')).concepts.some(card => card.id === concept.target.conceptId))
  assert.equal((await local('artifacts/' + artifactId)).content.text, '借船可以渡河。')
  assert.ok((await local('preferences')).some(entry => entry.id === saved.id))
  for (const note of notes) assert.ok((await local('annotations/' + note.id)).item.anchor.atEnd)
  await verifyEndMarks()
  const undone = await local('rewrites/' + result.revisionId + '/undo', { opId: randomUUID() })
  assert.deepEqual(undone.group.chapters[1].blocks.map(b => b.text), chapters[1].blocks.map(b => b.text))
  for (const note of notes) assert.deepEqual((await local('annotations/' + note.id)).item.anchor.target, note.anchor.target)
  assert.equal((await local('annotations/' + later.item.id)).item.body, '采纳后新增')
  await exerciseHistory(true)
  assert.deepEqual(browserIssues, [])
  console.log('Offline selection, notes, version replay, restart, undo OK')
}

async function modelExercise() {
  const { chapters } = await api(group)
  const parts = chapters[0].blocks.slice(2, 4).map(block => ({
    chapterId: 'borrow', blockId: block.id, text: block.text, from: 0, to: block.text.length,
  }))
  const range = { parts }
  const notes = await seedNotes(parts)
  const cases = [
    ['查证', '请回查《劝学》和《师说》原著，分别引用原句解释借助外物和从师解惑，附可点击的双边出处。'],
    ['富展示', '请用工作台创建一张两位作者对比表，再用流程图画出向别人请教的步骤。'],
    ['沉淀', '请把刚才的对比表存成普通笔记，再为“请教”新建一张补充概念卡。'],
    ['改写', '请把选中的两段合成一段，解释渡船的例子，保留两条原著出处，生成可采纳的改写预览。', { intent: 'rewrite', range }],
    ['偏好', '请记住我在本书组的偏好，以后讲抽象概念先举一个练琴的例子。'],
    ['新对话', '请解释“善假于物”，按我已保存的习惯回答。'],
    ['组合', '请查两本书的原著，做一张对比表并存为普通笔记。同时把选中的两段改得更好懂，保留原著引文，给出改写预览。', { range }],
  ]
  let threadId, previousTable, preferenceThread
  const records = []
  const failures = []
  for (const [name, question, options] of cases) {
    if (process.argv.includes('--combo') && name !== '组合') continue
    if (name === '新对话') { preferenceThread = threadId; threadId = undefined }
    const response = await call(group + '/agent', { question, threadId, requestId: randomUUID(), intent: 'ask', ...options })
    const events = (await response.text()).split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    const last = events.at(-1)
    if (last?.error && /HTTP 402|计费|额度不足/.test(last.error)) throw Error('模型服务拒绝计费，本轮测试已停止。')
    assert.equal(events[0]?.type, 'start')
    threadId = events[0].threadId
    const message = last?.message
    const record = { name, error: last?.error, steps: events.filter(e => e.type === 'step').map(e => e.text),
      artifacts: message?.artifacts?.map(a => a.content.kind), actions: message?.actions?.map(a => a.status),
      evidence: message?.evidence?.length, citations: message?.citations?.length, preview: message?.preview?.blocked ?? !!message?.preview,
      previews: events.filter(e => e.type === 'rewrite_preview').map(e => e.preview.blocked ?? 'ready'),
      tokens: message?.usage }
    records.push(record)
    console.log(JSON.stringify(record))
    if (name === '查证') {
      const { citations } = await api(group)
      const books = new Set()
      const targets = (message?.citations ?? []).map(id => {
        const { sourceId, block, offset, quote } = citations[id]
        return { sourceId, block, from: offset, to: offset + quote.length, text: quote }
      })
      for (const { target } of message?.evidence ?? []) if (target.kind === 'source') targets.push(target)
      for (const target of targets) {
        const doc = await local('sources/' + encodeURIComponent(target.sourceId) + '?at=' + target.block)
        const block = doc.blocks[target.block - doc.start]
        assert.ok(target.text && target.from >= 0 && target.to <= block.text.length &&
          block.text.slice(target.from, target.to) === target.text, '原文定位错误')
        books.add(target.sourceId)
      }
      if (!books.has('learning-xunzi') || !books.has('learning-han')) failures.push('双书出处')
    }
    if (name === '富展示' && (!record.artifacts?.includes('table') ||
        !record.artifacts.some(kind => kind === 'graph' || kind === 'mermaid'))) failures.push('表格和流程图')
    if (name === '富展示') previousTable = message?.artifacts?.find(a => a.content.kind === 'table')
    if (name === '沉淀') {
      const applied = message?.actions?.filter(a => a.status === 'applied') ?? []
      const note = applied.find(a => a.target?.kind === 'note')
      const card = applied.find(a => a.target?.kind === 'concept')
      if (applied.length !== 2 || !previousTable || !note || !card ||
          !(await local('annotations/' + note.target.id)).item.artifactIds?.includes(previousTable.id) ||
          !(await api(group)).concepts.some(c => c.personal && c.id === card.target.conceptId && c.title === '请教'))
        failures.push('笔记与词卡')
    }
    if (name === '偏好' && !(await local('preferences')).some(p => p.scope === 'group' && p.enabled)) failures.push('书组偏好')
    if (name === '新对话') {
      const prefs = (await local('preferences')).filter(p => p.enabled && p.scope === 'group')
      const db = new DatabaseSync(join(data, 'studio.sqlite3'), { readOnly: true })
      try {
        const state = threadHistoryReadOnly(db, threadId)
        const sent = state.entries.filter(e => e.type === 'message' && e.message.role === 'user')
          .flatMap(e => e.message.content).map(part => typeof part === 'string' ? part : part.text)
        if (threadId === preferenceThread || !prefs.length || !prefs.every(p =>
          sent.some(text => text?.includes(JSON.stringify(p.text))))) failures.push('跨会话偏好')
      } finally { db.close() }
    }
    if (name === '组合') {
      const table = message?.artifacts?.find(a => a.content.kind === 'table')
      const saved = message?.actions?.filter(a => a.target?.kind === 'note' && a.status === 'applied') ?? []
      if (saved.length !== 1 || !table ||
          !(await local('annotations/' + saved[0].target.id)).item.artifactIds?.includes(table.id)) failures.push('组合保存对比表')
      assert.deepEqual((await api(group)).chapters, chapters)
    }
    if (options?.range && record.preview !== true) failures.push(name + '可采纳预览')
    if (message?.preview && !message.preview.blocked && options?.range) {
      assert.ok(message.preview.notes >= 2 && message.preview.highlights >= 1)
      assert.ok(message.preview.paragraphs.some(p => p.citations.length))
      assert.equal(message.preview.citationIssues, undefined)
      assert.deepEqual((await api(group)).chapters, chapters)
      const applied = await local('rewrites/' + message.preview.id + '/apply', { opId: randomUUID() })
      for (const note of notes) assert.ok((await local('annotations/' + note.id)).item.anchor.atEnd)
      const undone = await local('rewrites/' + applied.revisionId + '/undo', { opId: randomUUID() })
      assert.deepEqual(undone.group.chapters, chapters)
      for (const note of notes) assert.deepEqual((await local('annotations/' + note.id)).item.anchor.target, note.anchor.target)
      console.log('Live rewrite, 2 notes and 1 highlight, undo OK')
    }
  }
  console.log('Saved', { notes: (await local('annotations')).total, preferences: (await local('preferences')).length,
    personal: (await api(group)).concepts.filter(c => c.personal).length })
  return [...failures, ...records.filter(r => r.error).map(r => r.name)]
}

function threadHistoryReadOnly(db, threadId) {
  const row = db.prepare('SELECT value FROM agent_pi_session WHERE group_id = ? AND thread_id = ?').get('learning', threadId)
  return row?.value ? JSON.parse(row.value) : { entries: [] }
}

// Compare durable content only. Pending previews may expire during restart.
async function snapshot() {
  const threads = (await local('threads')).map(({ id, messages }) => ({
    id, messages: messages.map(({ id, text, artifacts, citations }) => ({ id, text, artifacts, citations })),
  }))
  const { chapters, concepts } = await api(group)
  const { items } = await local('annotations')
  assert.ok(threads.some(t => t.messages.length) && items.length)
  return { threads, chapters, cards: concepts.filter(c => c.personal), notes: items,
    preferences: await local('preferences') }
}

async function reopenWithoutCredentials() {
  const before = await snapshot()
  if (live) {
    // This loopback service is bound to the disposable sample above.
    const { profiles, defaultId } = await api('models')
    assert.equal(profiles.length, 1)
    const { hasKey, ...profile } = profiles[0]
    assert.equal(profile.id, defaultId)
    if (hasKey) await api('models', { ...profile, makeDefault: true, removeKey: true }, 'PUT')
  }
  await stop()
  await start()
  assert.equal((await api('model')).hasKey, false)
  assert.deepEqual(await snapshot(), before)
  console.log(live ? 'Live history and saved work reopened without credentials' :
    'Offline history and saved work reopened without credentials')
}

try {
  await mkdir(data)
  if (live) configureSample()
  else {
    seedConversation()
    await cp(join(program, 'dist'), join(dir, 'dist'), { recursive: true })
    if (process.env.ZHIMO_WEB_LIBRARY) await cp(join(process.env.ZHIMO_WEB_LIBRARY, 'legacy.json'), join(data, 'legacy.json'))
  }
  await start()
  let failures = []
  if (live) failures = await modelExercise()
  else await offline()
  await reopenWithoutCredentials()
  assert.deepEqual(failures, [])
} finally {
  await browser?.close()
  await stop()
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
