import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { PDFDocument, createCanvas, type SKRSContext2D } from '@napi-rs/canvas'
import { registerAgent } from '../server/agent/index.js'
import { registerCommissions } from '../server/commission/index.js'
import { Store } from '../server/commission/store.js'
import { registerReader } from '../server/reader.js'
import { loadLegacy } from '../server/library/index.js'
import { sampleBundle } from '../server/sample.js'
import { selectedOcrPages, type Commission, type CommissionAction } from '../shared/commission.js'

const sentence = '师者，所以传道受业解惑也。'
const root = '/api/commissions'
type Wire = { messages: { role: string; content: string | { type: string; text?: string }[] }[]
  tools?: { function: { name: string } }[] }
type Input = Record<string, unknown>

async function fixture(t: TestContext, respond: (input: Input, wire: Wire) => object | string | number) {
  const folder = await mkdtemp(join(tmpdir(), 'zhimo-commission-'))
  const calls: Input[] = []
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const wire: Wire = JSON.parse(Buffer.concat(chunks).toString())
    const { messages } = wire
    const content = messages.find(item => item.role === 'user')!.content
    const input = Array.isArray(content) && content.some(part => part.type === 'image_url') ? { ocr: true } :
      JSON.parse(typeof content === 'string' ? content : content[0].text!)
    calls.push(input)
    const output = respond(input, wire)
    if (output === 'pending') return // leave this request open until cancellation
    if (typeof output === 'number') {
      if (!output) req.socket.destroy()
      else res.writeHead(output).end()
      return
    }
    const text = typeof output === 'string' ? output : JSON.stringify(output)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null) =>
      res.write('data: ' + JSON.stringify({ id: 'x', model: 'local', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    if (typeof output === 'object' && 'tool_calls' in output) {
      send({ role: 'assistant', ...output }, null)
      send({}, 'tool_calls')
    } else {
      send({ role: 'assistant', content: text }, null)
      send({}, text === 'truncated' ? 'length' : 'stop')
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const address = model.address()
  assert(address && typeof address === 'object')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'

  async function start() {
    const app = Fastify()
    const db = new DatabaseSync(join(folder, 'studio.sqlite3'))
    const store = new Store(db)
    const reader = registerReader(app, db, store.shelf([...await loadLegacy(folder), sampleBundle()]))
    app.addHook('onClose', async () => db.close())
    await registerAgent(app, { db, dataDir: folder, getBundle: reader })
    await app.register(registerCommissions, { store, reader, directory: folder })
    await app.ready()
    return app
  }
  let app = await start()
  t.after(async () => {
    await app.close()
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  assert.equal((await app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl, model: 'local' } })).statusCode, 200)
  const create = async () => (await app.inject({ method: 'POST', url: root, payload: {} })).json<Commission>()
  const job = await create()
  const url = root + '/' + job.id
  const get = async () => (await app.inject(url)).json<Commission>()
  async function action(command: CommissionAction, revision?: number, operationId = randomUUID(), expected = 200) {
    const response = await app.inject({ method: 'POST', url: url + '/actions',
      payload: { ...command, revision: revision ?? (await get()).revision, operationId } })
    assert.equal(response.statusCode, expected, response.body)
    return response.json<Commission>()
  }
  const upload = async (name: string, payload: Buffer) => {
    const response = await app.inject({ method: 'POST', url: url + '/books', payload, headers: {
      'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name),
    } })
    assert.equal(response.statusCode, 200, response.body)
  }
  const wait = async (expected: Commission['status']) => {
    for (let i = 0; i < 600; i++) {
      const state = await get()
      if (state.status === expected) return state
      if (!['preparing', 'running'].includes(state.status)) break
      await delay(50)
    }
    assert.fail(JSON.stringify(await get()))
  }
  return { job, url, calls, action, wait, get, upload, create, folder, app: () => app,
    async restart() { await app.close(); app = await start() } }
}

function outline(input: Input) {
  return {
    title: '怎样学会提问', question: '怎样学会提问？',
    books: (input.books as { bookId: string }[]).map(book => ({ bookId: book.bookId, role: '说明解惑的作用' })),
    sections: ['找出困惑', '请教他人', '独立实践'].map(title => ({ title, question: '如何' + title + '？' })),
  }
}

test('hidden imported libraries and removable samples remain recoverable without remote calls', async t => {
  const api = await fixture(t, answer)
  const legacy = sampleBundle()
  legacy.group.id = 'local-import'
  legacy.group.sample = false
  await writeFile(join(api.folder, 'legacy.json'), JSON.stringify([legacy]))
  await api.restart()
  const group = '/api/groups/local-import'
  const sample = '/api/groups/' + sampleBundle().group.id
  assert.equal((await api.app().inject({ method: 'PATCH', url: group, payload: { title: '本地副本' } })).statusCode, 200)
  for (const url of [group, sample]) assert.equal((await api.app().inject({ method: 'DELETE', url })).statusCode, 200)
  await api.restart()
  assert.equal((await api.app().inject(group)).statusCode, 404)
  assert.equal((await api.app().inject(sample)).statusCode, 404)
  assert.deepEqual((await api.app().inject('/api/hidden-groups')).json(), [{ id: 'local-import', title: '本地副本' }])
  for (const url of ['/api/hidden-groups/local-import/restore', '/api/sample/restore']) {
    assert.equal((await api.app().inject({ method: 'POST', url })).statusCode, 200)
  }
  await api.restart()
  assert.equal((await api.app().inject(group)).json().title, '本地副本')
  assert.equal((await api.app().inject(sample)).statusCode, 200)
  assert.equal(api.calls.length, 0)
})

function answer(input: Input) {
  if (input.candidates) return { passages: [{ candidate: 0, quote: sentence }] }
  if (input.rows) return { issues: [] }
  if (input.issues) return { patches: [] }
  if (!input.subject) return outline(input)
  const refs = ['b1-e1']
  return {
    paragraphs: [
      { kind: 'scene', text: '小安反复弹错同一小节，应该继续练习还是去请教老师？' },
      { kind: 'quote', text: sentence, refs },
      { kind: 'source', text: '作者将传道和解惑都列为老师承担的职责。', refs },
      { kind: 'example', text: '老师让小安分开练左右手，才发现左手少停了一拍。' },
      { kind: 'analysis', text: '请教能帮人找到问题的具体位置，而改掉错误还要靠自己练习。', refs },
    ],
  }
}

test('一次确认后由 Pi 自选工具并读回原文，按段保留、改写、撤下，自动发布', async t => {
  const requests: Wire[] = []
  const updated = '韩愈说老师能“解惑”，但没有说学生只靠请教就能学会。'
  const api = await fixture(t, (input, wire) => {
    requests.push(wire)
    if (input.rows && requests.length === 4) return { issues: [
      { target: 'p3', code: 'quality', reason: '需要核对原意' },
      { target: 'p4', code: 'quality', reason: '这个例子可能误导读者' },
      { target: 'p5', code: 'support', reason: '核对推论与原文的边界' },
    ] }
    if (input.issues && !wire.messages.some(item => item.role === 'tool')) return {
      tool_calls: [
        { name: 'find_source', args: { query: '解惑' } },
        { name: 'check_paragraph', args: { id: 'p3', text: '韩愈写到“师者也”。' } },
        { name: 'check_paragraph', args: { id: 'p999' } },
      ].map(({ name, args }, index) => ({ index, type: 'function', id: 'call_' + index, function: { name, arguments: JSON.stringify(args) } })),
    }
    if (input.issues) return { patches: [
      { id: 'p3', paragraph: { kind: 'source', text: updated, refs: ['b1-e1'] } },
      { id: 'p4', action: 'omit' }, { id: 'p5', action: 'keep' },
    ] }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '如何请教？' })
  const plan = await api.wait('needs_confirmation')
  assert.equal(requests.length, 1)
  assert.equal(plan.outline?.sections.length, 3)
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const done = await api.wait('published')
  assert.equal(requests.length, 10)
  assert.equal(done.usage, 25 * requests.length)
  assert.equal(requests[1].tools?.length ?? 0, 0)
  for (const i of [3, 4]) assert.deepEqual(requests[i].tools?.map(tool => tool.function.name), ['check_paragraph', 'find_source'])
  const results = requests[5].messages.filter(message => message.role === 'tool')
  assert.equal(results.length, 3)
  assert.match(JSON.stringify(results[0]), /师者，所以传道受业解惑也/)
  assert.match(JSON.stringify(results[1]), /逐字定位/)
  assert.match(JSON.stringify(results[2]), /本节没有这个段落/)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  const body = group.chapters[0].blocks
  assert.equal(body[2].text, updated)
  assert.deepEqual(body[2].citations, ['b1-e1'])
  assert.equal(body[3].text, '此处待核实')
  assert.match(body[4].text, /请教能帮人/)
})

test('duplicate decisions, revision races, interrupted service and publication with a single repair budget per section', async t => {
  let repairs = 0
  let reviews = 0
  const api = await fixture(t, input => {
    if (input.rows && ++reviews === 1) return { issues: [
      { target: 'p3', code: 'support', reason: '待查来源' }, { target: 'p5', code: 'quality', reason: '需要限定' },
    ] }
    if (input.issues && ++repairs === 1) return 503
    return answer(input)
  })
  const text = Buffer.from(sentence + '\n\n人非生而知之者，孰能无惑？')
  await api.upload('师说.txt', text)
  await api.upload('师说副本.txt', text)
  const inspected = await api.wait('needs_material')
  const duplicate = inspected.materials[1]
  assert.equal(duplicate.issues[0].kind, 'duplicate')
  await api.action({ action: 'decide', bookId: duplicate.id, issueId: duplicate.issues[0].id, decision: 'skip' })
  assert.equal(api.calls.length, 0)
  const other = await api.create()
  assert.equal((await api.app().inject(root + '/' + other.id + '/books/' + duplicate.id + '/preview')).statusCode, 404)
  await api.action({ action: 'outline', question: '怎样学会提问？' })
  const first = await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 1)
  await api.action({ action: 'revise', question: '如何借助老师解惑？', feedback: '多用真实情境' })
  const revised = await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 2)
  assert.equal(revised.outline?.question, '如何借助老师解惑？')
  assert.notEqual(first.outlineVersion, revised.outlineVersion)
  await api.action({ action: 'confirm', outlineVersion: first.outlineVersion! }, revised.revision, randomUUID(), 409)
  const confirm = { action: 'confirm' as const, outlineVersion: revised.outlineVersion! }
  const op = randomUUID()
  await api.action(confirm, revised.revision, op)
  await api.action(confirm, revised.revision, op)
  await api.wait('paused')
  assert.equal(repairs, 1)
  await api.restart()
  await api.action({ action: 'resume' })
  const finished = await api.wait('published')
  assert.equal(finished.review, undefined)
  assert.match(finished.detail, /撤下/)
  assert.equal(repairs, 2)
  assert.equal(api.calls.filter(input => input.candidates).length, 1)
  await api.restart()
  const groupPath = '/api/groups/' + api.job.id
  const group = (await api.app().inject(groupPath)).json()
  assert.equal(group.chapters.length, 4)
  assert.equal(group.chapters.at(-1).title, '出处')
  assert.equal(group.format, 'report')
  assert.equal(group.books.length, 1)
  assert.equal(group.light, true)
  assert(JSON.stringify(group.chapters[0]).includes('此处待核实'))
  assert(!JSON.stringify(group.chapters[0]).includes('作者将传道和解惑'))
  assert(!JSON.stringify(group.chapters[0]).includes('请教能帮人'))
  assert.deepEqual(group.chapters[0].blocks[2].citations, [])
  const renamed = '改名后的读本'
  assert.equal((await api.app().inject({ method: 'PATCH', url: groupPath, payload: { title: renamed } })).statusCode, 200)
  await api.restart()
  assert.equal((await api.get()).title, renamed)
  assert.equal((await api.app().inject(groupPath)).json().title, renamed)
  assert.equal((await api.app().inject({ method: 'DELETE', url: groupPath })).statusCode, 200)
  assert.equal((await api.app().inject(groupPath)).statusCode, 404)
})

test('OCR is explicit, page-scoped and reused after restart or a revised commission', async t => {
  const api = await fixture(t, input => input.ocr ? sentence : answer(input))
  const pdf = new PDFDocument()
  const page = pdf.beginPage(400, 180)
  page.font = '15px Arial'
  page.fillText('This first page has a working text layer.', 20, 50)
  pdf.endPage()
  const image = createCanvas(360, 150)
  const ctx = image.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 360, 150)
  ctx.fillStyle = 'black'
  ctx.font = '20px Arial'
  for (let row = 1; row <= 4; row++) ctx.fillText('Image of printed text on paper.', 15, 32 * row)
  const scanned = pdf.beginPage(400, 180) as SKRSContext2D
  scanned.drawImage(image, 20, 12)
  pdf.endPage()
  await api.upload('混合.pdf', pdf.close())
  const ready = await api.wait('draft')
  const book = ready.materials[0]
  assert.deepEqual(book.issues.map(issue => issue.page), [2])
  assert.equal(selectedOcrPages({ ...book, issues: [...book.issues,
    { id: 'printed-label', kind: 'missing', page: 2, message: '页码不连贯', decision: 'skip' }] }).size, 0)
  assert.equal(api.calls.length, 0)
  await api.action({ action: 'outline', question: '' }, ready.revision, randomUUID(), 409)
  assert.equal((await api.app().inject({ method: 'PUT', url: '/api/ocr', payload: { mode: 'shared', model: '' } })).statusCode, 200)
  await api.action({ action: 'outline', question: '' })
  await api.wait('needs_confirmation')
  await api.restart()
  await api.action({ action: 'edit' })
  await api.action({ action: 'outline', question: '学习' })
  const second = await api.wait('needs_confirmation')
  assert.deepEqual(second.materials[0].recognized, [2])
  assert.equal(api.calls.filter(input => input.ocr).length, 1)
  const preview = (await api.app().inject(api.url + '/books/' + book.id + '/preview?page=2')).json()
  assert.equal(preview.blocks[0].text, sentence)
  assert.equal(preview.blocks[0].ocr, true)
})

test('429, disconnected streams and incomplete outputs pause until an explicit retry', async t => {
  const failures = [429, 0, 'truncated']
  const api = await fixture(t, input => failures.shift() ?? answer(input))
  await api.upload('师说.md', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  for (let attempt = 1; attempt <= 3; attempt++) {
    await api.wait('paused')
    assert.equal(api.calls.length, attempt)
    await api.action({ action: 'resume' })
  }
  await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 4)
})

async function waitForCalls(calls: Input[], count: number) {
  for (let i = 0; i < 300 && calls.length < count; i++) await delay(30)
  assert.equal(calls.length, count)
}

test('restart with unresolved requests never resends automatically and pausing or cancelling prevents late writes', async t => {
  const api = await fixture(t, () => 'pending')
  await api.upload('师说.md', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  await waitForCalls(api.calls, 1)
  await api.restart()
  const paused = await api.wait('paused')
  assert.match(paused.error!, /尚未确认/)
  assert.equal(api.calls.length, 1)
  await api.action({ action: 'resume' })
  await waitForCalls(api.calls, 2)
  await api.action({ action: 'pause' })
  await api.wait('paused')
  await api.action({ action: 'resume' })
  await waitForCalls(api.calls, 3)
  await api.action({ action: 'cancel' })
  await api.restart()
  await api.wait('cancelled')
  assert.equal(api.calls.length, 3)
  await api.action({ action: 'edit' })
  await api.wait('draft')
  await api.action({ action: 'discard' })
  assert.equal((await api.app().inject(api.url)).statusCode, 404)
})

test('并行取证中重启，只重试未完成的原著，合成时保留两书出处', async t => {
  const quotes: Record<string, string> = { b1: sentence, b2: '君子生非异也，善假于物也。' }
  const requests: string[] = []
  const api = await fixture(t, input => {
    if (input.candidates) {
      const { bookId } = input.book as { bookId: string }
      requests.push(bookId)
      if (bookId === 'b2' && requests.filter(id => id === bookId).length === 1) return 'pending'
      return { passages: [{ candidate: 0, quote: quotes[bookId] }] }
    }
    if (input.requiredBooks) return { paragraphs: [
      { kind: 'analysis', text: '向老师请教也是借助外力来解决学习中遇到的问题。', refs: ['b1-e1', 'b2-e1'] },
    ] }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(quotes.b1))
  await api.upload('劝学.txt', Buffer.from(quotes.b2))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '怎样借力？' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  await waitForCalls(api.calls, 3)
  for (let i = 0; i < 100 && (await api.get()).completed !== 1; i++) await delay(50)
  assert.equal((await api.get()).completed, 1)
  await api.restart()
  const paused = await api.wait('paused')
  assert.equal(paused.completed, 1)
  assert.match(paused.error!, /尚未确认/)
  assert.equal(requests.length, 2)
  await api.action({ action: 'resume' })
  await api.wait('published')
  assert.deepEqual(requests.sort(), ['b1', 'b2', 'b2'])
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.equal(group.citations['b1-e1'].quote, quotes.b1)
  assert.equal(group.citations['b2-e1'].quote, quotes.b2)
})

test('unverified evidence pauses at that book without repeating the outline or saving an empty evidence set', async t => {
  let extracts = 0
  const api = await fixture(t, input => {
    if (input.candidates && ++extracts === 1) return { passages: [{ candidate: 0, quote: '书稿中不存在的句子' }] }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const outline = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: outline.outlineVersion! })
  const paused = await api.wait('paused')
  assert.equal(paused.stage, 'evidence')
  assert.equal(paused.completed, 0)
  assert.match(paused.error!, /逐字定位/)
  await api.action({ action: 'resume' })
  await api.wait('published')
  assert.equal(extracts, 2)
  assert.equal(api.calls.filter(item => item.candidates).length, 2)
  assert.equal(api.calls.filter(item => item.subject && !item.rows && !item.issues).length, 3)
})

test('a crash during the second repair preserves the limit and never replays the request', async t => {
  let repairs = 0
  const api = await fixture(t, input => {
    if (input.rows && !repairs) return { issues: [{ target: 'p3', code: 'support', reason: '需要证据' }] }
    if (input.issues && ++repairs === 2) return 'pending'
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const outline = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: outline.outlineVersion! })
  await waitForCalls(api.calls, 6)
  assert.equal(repairs, 2)
  await api.restart()
  const stopped = await api.wait('paused')
  assert.match(stopped.error!, /尚未确认/)
  assert.equal(repairs, 2)
  await api.action({ action: 'resume' })
  await api.wait('published')
  assert.equal(repairs, 2)
})

test('已完整返回但格式错误的计划、取证和正文各重试一次，已确认的计划不重复生成', async t => {
  let plans = 0, extracts = 0, drafts = 0
  const api = await fixture(t, input => {
    if (input.candidates) {
      if (++extracts === 1) return '{"passages":['
    } else if (input.requiredBooks) {
      if (++drafts === 1) return '{"paragraphs":['
    } else if (!input.subject && ++plans === 1) return { sections: [] }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '从师有何作用？' })
  const plan = await api.wait('needs_confirmation')
  assert.equal(extracts, 0)
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  await api.wait('published')
  assert.deepEqual([plans, extracts, drafts], [2, 2, 4])
})

test('unreadable verdicts never turn every paragraph into a repair request', async t => {
  let reviews = 0
  const api = await fixture(t, input => input.rows && ++reviews === 1 ? '{"issues":[' : answer(input))
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const outline = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: outline.outlineVersion! })
  await api.wait('published')
  assert.equal(api.calls.filter(input => input.issues).length, 0)
  assert.equal(api.calls.filter(input => input.requiredBooks).length, 3)
  assert.equal(reviews, 4)
})

test('核验连续不可读时整节仅留提示，不提交未核验段落', async t => {
  let reviews = 0
  const api = await fixture(t, input => {
    if (input.rows && ++reviews <= 2) return '{"issues":['
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '如何解惑？' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const done = await api.wait('published')
  assert.match(done.detail, /撤下/)
  assert.equal(reviews, 4)
  assert.equal(api.calls.filter(item => item.issues).length, 0)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.deepEqual(group.chapters[0].blocks.map((row: { text: string }) => row.text), ['此处待核实'])
  assert.deepEqual(group.chapters[0].blocks[0].citations, [])
  assert.equal(group.chapters[1].blocks.length, 5)
})

test('工具查阅有上限，修订回复损坏也只尝试两次并自动撤下有问题的段落', async t => {
  let turns = 0
  let repairs = 0
  const observed: number[] = []
  const api = await fixture(t, (input, wire) => {
    if (input.rows && ++turns <= 3) {
      observed.push(wire.tools?.length ?? 0)
      if (turns < 3) return { tool_calls: [{ index: 0, id: 'call_' + turns, type: 'function',
        function: { name: 'find_source', arguments: '{"query":"b1-e1"}' } }] }
      return { issues: [{ target: 'p3', code: 'quality', reason: '表达有误' }] }
    }
    if (input.issues) {
      repairs++
      observed.push(wire.tools?.length ?? 0)
      return '{"patches":['
    }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  await api.wait('published')
  assert.deepEqual(observed, [2, 2, 0, 0, 0])
  assert.equal(repairs, 2)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.match(group.chapters[0].blocks[2].text, /^此处待核实/)
  assert.deepEqual(group.chapters[0].blocks[2].citations, [])
})
