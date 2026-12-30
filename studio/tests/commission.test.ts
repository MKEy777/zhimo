import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify, { type FastifyInstance } from 'fastify'
import { PDFDocument, createCanvas, type SKRSContext2D } from '@napi-rs/canvas'
import { registerAgent } from '../server/agent/index.js'
import { registerCommissions } from '../server/commission/index.js'
import { Store } from '../server/commission/store.js'
import { reuseOriginals } from '../server/commission/reuse.js'
import { registerReader } from '../server/reader.js'
import { loadLegacy } from '../server/library/index.js'
import { sampleBundle } from '../server/sample.js'
import { selectedOcrPages, serviceOrigin, type Commission, type CommissionAction } from '../shared/commission.js'
import type { ResearchCoverage, ResearchTask, ResearchTaskSummary } from '../shared/research.js'
import type { ReaderGroup } from '../shared/types.js'
import { deepReply } from './support/p4-wire.js'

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
  const another = async () => commissionClient(() => app, await create())
  return { ...await another(), calls, create, another, folder, app: () => app,
    async restart() { await app.close(); app = await start() } }
}

function commissionClient(app: () => FastifyInstance, job: Commission) {
  const url = root + '/' + job.id
  const get = async () => (await app().inject(url)).json<Commission>()
  async function action(command: CommissionAction, revision?: number, operationId = randomUUID(), expected = 200) {
    const response = await app().inject({ method: 'POST', url: url + '/actions',
      payload: { ...command, revision: revision ?? (await get()).revision, operationId } })
    assert.equal(response.statusCode, expected, response.body)
    return response.json<Commission>()
  }
  const upload = async (name: string, payload: Buffer) => {
    const response = await app().inject({ method: 'POST', url: url + '/books', payload, headers: {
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
  return { job, url, action, wait, get, upload }
}

function outline(input: Input) {
  return {
    title: '怎样学会提问', question: '怎样学会提问？',
    books: (input.books as { bookId: string }[]).map(book => ({ bookId: book.bookId, role: '说明解惑的作用' })),
    sections: ['找出困惑', '请教他人', '独立实践'].map(title => ({ title, question: '如何' + title + '？' })),
  }
}

test('拟纲后可把预设答案改为问题，保留用户原题和书目，直接编辑不触发再次复核', async t => {
  const question = '遇到难题什么时候去请教？'
  const api = await fixture(t, (input, wire) => {
    if (input.operation === 'review_plan') {
      assert.equal(input.question, question)
      assert.ok(!wire.tools?.length)
      assert.ok(!JSON.stringify(input).includes('不发给复核员'))
      return { question: '另一个主题', title: '何时请教',
        books: [{ number: 1, role: '核对作者批评的做法。', bookId: 'foreign' }],
        sections: [{ number: 1, title: '两种困惑', question: '韩愈写了哪些请教的情形？', bookIds: ['foreign'] },
          { number: 8, title: '不存在的一节', question: '不会被添加。' }] }
    }
    const proposal = outline(input)
    proposal.sections[0].question = '为什么“句读之不知”可以不问？'
    return proposal
  })
  await api.upload('师说.txt', Buffer.from(sentence + '不发给复核员'))
  await api.wait('draft')
  await api.action({ action: 'outline', question })
  const initial = await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 2)
  const plan = initial.outline!
  assert.equal(plan.title, '何时请教')
  assert.equal(plan.question, question)
  assert.equal(plan.books[0].bookId, initial.materials[0].id)
  assert.equal(plan.books[0].role, '核对作者批评的做法。')
  assert.equal(plan.sections.length, 3)
  assert.equal(plan.sections[0].question, '韩愈写了哪些请教的情形？')
  assert.ok(!plan.sections[0].bookIds?.includes('foreign'))
  plan.sections[0].question = '怎么理解“句读之不知”？'
  const changed = await api.action({ action: 'updatePlan', outlineVersion: initial.outlineVersion!, outline: plan })
  await api.restart()
  const resumed = await api.wait('needs_confirmation')
  assert.equal(resumed.outlineVersion, changed.outlineVersion)
  assert.equal(resumed.outline!.sections[0].question, plan.sections[0].question)
  assert.equal(api.calls.length, 2)
})

test('计划精简回复缺字段不会阻塞已有提案或消耗正文修订次数', async t => {
  const api = await fixture(t, input => {
    if (input.operation === 'review_plan') return { sections: [{ number: 1, title: '只有标题' }] }
    const proposal = outline(input)
    proposal.sections[0].question = '有人说「不必从师」，这是谁的态度？'
    return proposal
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '请教的作用是什么？' })
  const plan = await api.wait('needs_confirmation')
  assert.equal(plan.outline!.sections[0].title, '找出困惑')
  assert.equal(api.calls.length, 2)
  const tasks = (await api.app().inject(api.url + '/tasks')).json<ResearchTask[]>()
  assert.deepEqual(tasks.map(t => t.role), ['supervisor', 'supervisor'])
})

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

test('研究方法按版本固定，书架复用只复制原著，重度计划可直接编辑并拒绝过期确认和遗漏', async t => {
  const requests: Wire[] = []
  const api = await fixture(t, (input, wire) => {
    requests.push(wire)
    const files = input.files as { id: string; title: string }[]
    return {
      title: '学习的路径', question: '怎样学会？',
      books: files.map(file => ({
        bookId: file.id, title: file.title, author: '', role: '查明适用范围', sourceIds: [file.id], auxiliaryIds: [], scope: 'excerpt',
      })),
      sections: [{ title: '向谁请教', question: '怎样辨认可以请教的人？', bookIds: files.map(file => file.id) }],
    }
  })
  const list = (await api.app().inject('/api/skills')).json<{ name: string; version: string }[]>()
  assert.deepEqual(list.map(item => item.name), ['light-research', 'deep-distillation'])
  assert.ok(list.every(item => /^[a-f0-9]{64}$/.test(item.version)))
  const job = (await api.app().inject({ method: 'POST', url: root, payload: { mode: 'deep', fromGroupId: 'learning' } })).json<Commission>()
  assert.equal(job.materials.length, 2)
  assert.equal(job.status, 'draft')
  const path = root + '/' + job.id
  const act = async (state: Commission, command: CommissionAction, expected = 200) => {
    const response = await api.app().inject({ method: 'POST', url: path + '/actions',
      payload: { ...command, revision: state.revision, operationId: randomUUID() } })
    assert.equal(response.statusCode, expected, response.body)
    return response.json<Commission>()
  }
  const sample = sampleBundle()
  assert.equal(requests.length, 0)
  for (const [i, book] of job.materials.entries()) {
    const preview = (await api.app().inject(path + '/books/' + book.id + '/preview')).json()
    assert.deepEqual(preview.blocks, sample.sources[i].blocks)
    assert.notEqual(book.id, sample.sources[i].id)
  }
  const start = await act(job, { action: 'outline', question: '谁可以教我？' })
  assert.equal(start.skill?.version, list[1].version)
  let plan = start
  for (let n = 0; n < 150 && plan.status === 'preparing'; n++) {
    await delay(25)
    plan = (await api.app().inject(path)).json()
  }
  assert.equal(plan.status, 'needs_confirmation')
  assert.equal(plan.outline?.question, '谁可以教我？')
  assert.match(JSON.stringify(requests[0].messages), /deep-distillation/)
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /light-research|练琴/)
  const outline = structuredClone(plan.outline!)
  const version = plan.outlineVersion!
  await act(plan, { action: 'updatePlan', outlineVersion: version, outline: { ...outline, books: outline.books.slice(1) } }, 422)
  const files = outline.books.map(book => book.bookId)
  for (const bookIds of [[files[0]], [files[0], ...files]]) {
    await act(plan, { action: 'updatePlan', outlineVersion: version,
      outline: { ...outline, sections: [{ ...outline.sections[0], bookIds }] } }, 422)
  }
  outline.books = [{ ...outline.books[0], sourceIds: files, title: '多卷书' }]
  outline.sections[0].bookIds = [files[0]]
  const revised = await act(plan, { action: 'updatePlan', outlineVersion: version, outline })
  assert.notEqual(revised.outlineVersion, version)
  assert.deepEqual(revised.outline, outline)
  await api.restart()
  const persisted = (await api.app().inject(path)).json<Commission>()
  assert.equal(persisted.status, 'needs_confirmation')
  assert.deepEqual(persisted.skill, start.skill)
  await act(persisted, { action: 'confirm', outlineVersion: version }, 409)
  assert.equal(requests.length, 1)
  assert.equal((await api.app().inject(api.url + '/tasks')).json().length, 0)
  assert.equal((await api.app().inject(path + '/tasks')).json()[0].role, 'supervisor')
  assert.equal((await api.app().inject({ method: 'POST', url: root, payload: { fromGroupId: 'missing' } })).statusCode, 404)
})

test('重度委托通过真实 Pi 会话调用本机模型，编排中断后复用逐书成果并核对双侧出处', async t => {
  let disconnect = true
  const api = await fixture(t, input => {
    if (input.operation === 'layout' && disconnect) {
      disconnect = false
      return 0
    }
    return deepReply(input)
  })
  await api.upload('提问.txt', Buffer.from('提问之前要先说清楚自己在哪里遇到了困难。'))
  await api.upload('练习.txt', Buffer.from('练习能检验学生在请教之后是否理解了解答。'))
  await api.wait('draft')
  await api.action({ action: 'outline', mode: 'deep', question: '何时需要请教？' })
  const plan = await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 1)
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  assert.match((await api.wait('paused')).error!, /尚未确认/)
  const tasks = async () => (await api.app().inject(api.url + '/tasks')).json<ResearchTask[]>()
  const summary = async (limit = 0) => (await api.app().inject(api.url + '/tasks?view=summary&limit=' + limit)).json<ResearchTaskSummary>()
  const interrupted = await tasks()
  assert.ok(interrupted.length > 5)
  const paused = await summary()
  assert.equal(paused.total, interrupted.length)
  assert.deepEqual(paused.history, [])
  const counts: Record<string, number> = {}
  for (const { status } of interrupted) counts[status] = (counts[status] ?? 0) + 1
  assert.deepEqual(paused.counts, counts)
  assert.ok(paused.active.every(task => task.status === 'paused' || task.status === 'failed'))
  assert.equal((await api.app().inject(api.url + '/tasks?view=summary&limit=-1')).statusCode, 422)
  const events = (await api.app().inject(api.url + '/activity')).json()
  assert.deepEqual((await api.app().inject(api.url + '/activity?limit=3')).json(), events.slice(0, 3))
  assert.equal((await tasks()).filter(task => task.id.startsWith('read-pack-') && task.status === 'completed').length, 2)
  assert.equal(api.calls.filter(input => input.passages && !input.operation).length, 4)
  await api.restart()
  assert.equal((await api.get()).status, 'paused')
  await api.action({ action: 'resume' })
  const result = await api.wait('published')
  assert.equal(result.incomplete, false, JSON.stringify(result.gaps))
  assert.equal(result.outlineVersion, plan.outlineVersion)
  assert.equal(api.calls.filter(input => input.files).length, 1)
  assert.equal(api.calls.filter(input => input.passages && !input.operation).length, 4)
  assert.equal(api.calls.filter(input => input.operation === 'layout').length, 2)
  const coverage = (await api.app().inject(api.url + '/coverage')).json<ResearchCoverage>()
  assert.equal(coverage.books.length, 2)
  for (const book of coverage.books) {
    assert.equal(book.read, book.total)
    assert.ok(book.reread > 0 && book.claims === 1 && book.covered === 1 && book.concepts === 1)
  }
  const read = async () => (await api.app().inject('/api/groups/' + plan.id)).json<ReaderGroup>()
  const group = await read()
  assert.equal(group.format, 'reader')
  assert.equal(group.chapters.length, 4)
  assert.equal(group.concepts.length, 2)
  const edges = group.concepts.flatMap(term => term.links)
  assert.ok(edges.length)
  for (const edge of edges) {
    assert.equal(new Set(edge.citations!.map(id => group.citations[id].bookId)).size, 2)
  }
  assert.ok((await tasks()).every(task => task.status === 'completed'))
  const done = await summary(5)
  assert.equal(done.counts.completed, done.total)
  assert.deepEqual(done.active, [])
  assert.deepEqual(done.history.map(task => task.id), (await tasks()).slice(-5).reverse().map(task => task.id))
  assert.ok(done.history.every(task => !task.dependsOn))
  await api.restart()
  assert.deepEqual(await read(), group)
})

test('深度读本复核把本节选段误当成全书的过渡段，修订两轮仍误报时仅撤下该段', async t => {
  const misread = '现有材料没有提供《劝学》中借舟渡河的原句，也没有提供《师说》关于传道、授业、解惑及“有惑不从师”的原句。因此无法据两书原文安排三项双书对读，或判断借助外物与请教老师如何相互补充。'
  const corrected = '本节所给材料没有提供练习次数的原句。怎样用练习检验理解？'
  const limit = '现有原句不足以说明哪一种学习方法更有效。'
  const repairs = new Map<string, number>()
  const api = await fixture(t, input => {
    if (input.operation === 'repair') {
      const rows = input.rows as { id: string; reason: string }[]
      assert.equal(rows.length, 1)
      assert.match(rows[0].reason, /分配到的证据/)
      const title = String(input.title)
      repairs.set(title, (repairs.get(title) ?? 0) + 1)
      const target = rows[0].id
      return { patches: [repairs.size === 1 ? { target, action: 'replace', row: { text: corrected } }
        : { target, action: 'keep' }] }
    }
    const reply = deepReply(input)
    if (input.operation === 'write' && (input.section as { mode: string }).mode === 'body') {
      const draft = reply as { rows: { purpose: string; text: string }[] }
      draft.rows.find(row => row.purpose === 'bridge')!.text = misread
      draft.rows.find(row => row.purpose === 'example')!.text = limit
    }
    return reply
  })
  await api.upload('提问.txt', Buffer.from('提问之前要先说清楚自己在哪里遇到了困难。'))
  await api.upload('练习.txt', Buffer.from('练习能检验学生在请教之后是否理解了解答。'))
  await api.wait('draft')
  await api.action({ action: 'outline', mode: 'deep', question: '何时需要请教？' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const published = await api.wait('published')
  assert.deepEqual([...repairs.values()], [1, 2])
  assert.ok(published.gaps?.some(gap => gap.includes('1 段') && gap.includes('撤下')))
  const group = (await api.app().inject('/api/groups/' + plan.id)).json<ReaderGroup>()
  const blocks = group.chapters.flatMap(chapter => chapter.blocks)
  assert.ok(blocks.some(row => row.text === corrected && row.revised))
  assert.ok(blocks.some(row => row.text === limit))
  assert.ok(blocks.every(row => !row.text.includes('现有材料没有提供')))
})

test('复用合订的主稿和辅稿时逐份保留署名，无名辅稿不套用主书作者', async t => {
  const api = await fixture(t, answer)
  for (const title of ['正篇', '注疏', '附录']) {
    await api.upload(title + '.txt', Buffer.from(title + '的材料分别成稿。'))
    await api.wait('draft')
  }
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    const store = new Store(db)
    const job = store.get(api.job.id)
    const [main, notes, appendix] = job.materials
    main.author = '甲'
    notes.author = '乙'
    appendix.author = ''
    job.outline = { title: '合订', question: '谁作何说？', sections: [], books: [
      { bookId: main.id, title: '正篇', author: '甲', role: '主读', sourceIds: [main.id], auxiliaryIds: [notes.id, appendix.id] },
    ] }
    const group = { ...sampleBundle().group, id: job.id, books: [{ id: main.id, title: '合订', author: '甲' }] }
    const sources = job.materials.map(item => ({ ...store.source(job, item), bookId: main.id }))
    store.save(job, () => db.prepare('INSERT INTO publication VALUES (?,?,?)').run(job.id, '{}', JSON.stringify({ group, sources })))
    const copy = await reuseOriginals(store, api.folder, { group, sources }, '重读', '', 'deep')
    assert.deepEqual(copy.materials.map(book => book.author), ['甲', '乙', ''])
    assert.equal(api.calls.length, 0)
  } finally { db.close() }
})

test('旧版已拟纲的委托重启后可沿旧检查点成书，不重新拟纲或补调新 Skill', async t => {
  const api = await fixture(t, answer)
  await api.upload('师说.txt', Buffer.from(sentence + '\n\n人非生而知之者，孰能无惑？'))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '怎样学会提问？' })
  const plan = await api.wait('needs_confirmation')
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    const store = new Store(db)
    const old = store.get(plan.id)
    delete old.mode
    delete old.skill
    store.save(old, () => {
      for (const table of ['commission_skill', 'research_unit', 'research_activity']) {
        db.prepare('DELETE FROM ' + table + ' WHERE job=?').run(plan.id)
      }
    })
  } finally { db.close() }
  await api.restart()
  const restored = await api.get()
  assert.equal(restored.skill, undefined)
  assert.equal(restored.outlineVersion, plan.outlineVersion)
  await api.action({ action: 'confirm', outlineVersion: restored.outlineVersion! })
  const published = await api.wait('published')
  assert.equal(published.status, 'published')
  assert.equal(api.calls.filter(input => input.books && !input.subject && !input.rows && !input.candidates).length, 1)
  assert.deepEqual((await api.app().inject(api.url + '/tasks')).json(), [])
  assert.equal((await api.app().inject('/api/groups/' + plan.id)).json().chapters.length, 4)
})

test('快照损坏时阻止后续模型调用，返回材料重新拟纲后可恢复', async t => {
  const api = await fixture(t, answer)
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '怎样学会提问？' })
  const plan = await api.wait('needs_confirmation')
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    db.prepare("UPDATE commission_skill SET snapshot=json_set(snapshot,'$.body','altered') WHERE job=?").run(plan.id)
  } finally { db.close() }
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  assert.match((await api.wait('paused')).error!, /研究方法快照/)
  assert.equal(api.calls.length, 1)
  await api.action({ action: 'edit' })
  await api.action({ action: 'outline', question: '怎样学会提问？' })
  const next = await api.wait('needs_confirmation')
  assert.notEqual(next.outlineVersion, plan.outlineVersion)
  await api.action({ action: 'confirm', outlineVersion: next.outlineVersion! })
  await api.wait('published')
})

test('强调及类比用语交给审校判断，原话从唯一出处回填，局部撤下越界推断', async t => {
  let reviewCalls = 0
  const api = await fixture(t, input => {
    if (input.requiredBooks) return { paragraphs: [
      { kind: 'quote', refs: ['b1-e1'] },
      { kind: 'analysis', text: '把“请教”理解成请老师解释疑惑，是这里可以尝试的一种读法。', refs: ['b1-e1'] },
      { kind: 'source', text: '作者把“独学必败”列为课堂规则。', refs: ['b1-e1'] },
    ] }
    if (input.rows) {
      reviewCalls++
      assert.deepEqual(input.paraphrases, [{ id: 'p2', phrases: ['请教'] }, { id: 'p3', phrases: ['独学必败'] }])
      return { issues: [{ target: 'p3', code: 'attribution', reason: '作者未提出这条规则。' }] }
    }
    if (input.issues) return { patches: [{ id: 'p3', action: 'omit' }] }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '', mode: 'light' })
  const plan = await api.wait('needs_confirmation')
  assert.equal(plan.skill?.name, 'light-research')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const done = await api.wait('published')
  assert.equal(reviewCalls, 3)
  assert.equal(done.incomplete, true)
  const group = (await api.app().inject('/api/groups/' + done.id)).json()
  assert.ok(group.chapters[0].blocks[0].text.includes(sentence))
  assert.match(group.chapters[0].blocks[1].text, /把请教理解成/)
  assert.match(group.chapters[0].blocks[2].text, /此处待核实/)
  assert.doesNotMatch(JSON.stringify(group), /独学必败/)
  assert.equal(api.calls.filter(input => input.issues).length, 3)
})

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
  assert.equal(requests.length, 11)
  assert.deepEqual((api.calls[6].rows as { id: string }[]).map(row => row.id), ['p3', 'p5'])
  assert.ok(api.calls[6].previous)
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

test('有效引文不能替反义改稿背书，复核只审问题段，耗尽两次自动撤段并保留其他段', async t => {
  const incorrect = '韩愈明确反对教师为学生解惑。'
  let repairs = 0
  let checks = 0
  let first = true
  const api = await fixture(t, input => {
    if (input.rows && (first || input.previous)) {
      if (!first) {
        checks++
        const rows = input.rows as { id: string; text: string }[]
        assert.deepEqual(rows.map(row => row.id), ['p3'])
        assert.equal(rows[0].text, incorrect)
      }
      first = false
      return { issues: [{ target: 'p3', code: 'support', reason: '论断与师者解惑的原意相反。' }] }
    }
    if (input.issues) {
      repairs++
      return { patches: [{ id: 'p3', paragraph: { kind: 'source', text: incorrect, refs: ['b1-e1'] } }] }
    }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '如何请教？' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const done = await api.wait('published')
  assert.equal(done.incomplete, true)
  assert.equal(repairs, 2)
  assert.equal(checks, 2)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json<ReaderGroup>()
  assert.ok(!JSON.stringify(group).includes(incorrect))
  assert.equal(group.chapters[0].blocks[2].text, '此处待核实（待查原著：《师说》 · 第 1 行）')
  assert.deepEqual(group.chapters[0].blocks[2].citations, [])
  assert.match(group.chapters[0].blocks[4].text, /请教能帮人/)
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
  const finished = await api.wait('published')
  assert.equal(finished.review, undefined)
  assert.match(finished.detail, /撤下/)
  assert.ok(!finished.gaps?.some(gap => gap.includes('副本')), '相同文件的重复副本不会产生遗漏')
  assert.equal(repairs, 2)
  const history = (await api.app().inject(api.url + '/activity')).json<{ kind: string }[]>()
  assert.equal(history.filter(event => event.kind === 'repair').length, 2)
  assert.ok(history.some(event => event.kind === 'retry'))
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
  assert.deepEqual((await api.wait('needs_confirmation')).ocrSummary, { processed: 1, reused: 0 })
  await api.restart()
  await api.action({ action: 'edit' })
  await api.action({ action: 'outline', question: '学习' })
  const second = await api.wait('needs_confirmation')
  assert.deepEqual(second.materials[0].recognized, [2])
  assert.deepEqual(second.ocrSummary, { processed: 1, reused: 1 })
  assert.equal(api.calls.filter(input => input.ocr).length, 1)
  const preview = (await api.app().inject(api.url + '/books/' + book.id + '/preview?page=2')).json()
  assert.equal(preview.blocks[0].text, sentence)
  assert.equal(preview.blocks[0].ocr, true)
})

test('确认只投影模型名称和安全服务地址，同源路径变更同步拒绝，计划重拟最多两次', async t => {
  const api = await fixture(t, answer)
  const app = api.app()
  const { baseUrl } = (await app.inject('/api/model')).json<{ baseUrl: string }>()
  const route = baseUrl + '/synthetic-private-route'
  assert.equal(serviceOrigin('https://fixture:fake-password@example.test/private/route?fake-key=value#fragment'), 'https://example.test')
  assert.equal(serviceOrigin('file:///private/route'), undefined)
  assert.equal((await app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl: route, model: 'local' } })).statusCode, 200)
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '怎样学会提问？' })
  let plan = await api.wait('needs_confirmation')
  assert.deepEqual(plan.planModel, { name: 'local', origin: new URL(baseUrl).origin, thinking: 'off' })
  assert.deepEqual(plan.ocrSummary, { processed: 0, reused: 0 })
  assert.ok(!JSON.stringify(plan).includes('synthetic-private-route'))
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    const row = db.prepare('SELECT state FROM commission WHERE id=?').get(plan.id)
    assert.ok(!String(row?.state).includes('synthetic-private-route'))
    assert.equal(JSON.parse(String(row?.state)).planModel, undefined)
  } finally { db.close() }

  for (const feedback of ['请进一步核对用词。', '请补充出处。']) {
    const version = plan.outlineVersion
    await api.action({ action: 'revise', feedback })
    plan = await api.wait('needs_confirmation')
    assert.notEqual(plan.outlineVersion, version)
  }
  const numberOfCalls = api.calls.length
  assert.equal(plan.planRevisions, 2)
  await api.action({ action: 'revise', feedback: '第三次重拟。' }, plan.revision, randomUUID(), 409)
  assert.equal((await app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl, model: 'local' } })).statusCode, 200)
  const confirm = { action: 'confirm', outlineVersion: plan.outlineVersion! } as const
  await api.action(confirm, plan.revision, randomUUID(), 409)
  assert.equal(api.calls.length, numberOfCalls)
  const stale = await api.get()
  assert.equal(stale.status, 'needs_confirmation')
  assert.equal(stale.revision, plan.revision)
  assert.equal(stale.planModel, undefined)
  assert.equal((await app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl: route, model: 'local' } })).statusCode, 200)
  assert.equal((await api.get()).planModel?.name, 'local')
})

test('跳过实质页会标明缺口，复用后仍默认跳过该页且可以恢复，空白页不算缺口', async t => {
  const api = await fixture(t, answer)
  await api.upload('夹页.txt', Buffer.from(sentence + '\n\n第二页包含重要的说明。'))
  const draft = await api.wait('draft')
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    const store = new Store(db)
    const job = store.get(draft.id)
    const book = job.materials[0]
    book.pages = 3
    book.issues = [
      { id: 'page-2', kind: 'quality', page: 2, decision: 'skip', message: '文字质量较差' },
      { id: 'page-3', kind: 'blank', page: 3, decision: 'skip', message: '空白' },
    ]
    store.save(job, () => db.prepare('UPDATE manuscript SET blocks=? WHERE job=? AND id=?')
      .run(JSON.stringify([{ text: sentence, page: 1 }, { text: '第二页包含重要的说明。', page: 2 }]), job.id, book.id))
  } finally { db.close() }
  await api.action({ action: 'outline', question: '怎样请教' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const result = await api.wait('published')
  assert.equal(result.incomplete, true)
  assert.deepEqual(result.gaps, ['《夹页》跳过第 2 页。'])
  assert.doesNotMatch(JSON.stringify(api.calls), /第二页包含重要/)
  const copy = (await api.app().inject({ method: 'POST', url: root, payload: { fromGroupId: result.id } })).json<Commission>()
  const id = copy.materials[0].id
  const preview = async () => (await api.app().inject(root + '/' + copy.id + '/books/' + id + '/preview')).json().blocks
  assert.equal((await preview()).length, 1)
  const decide = await api.app().inject({ method: 'POST', url: root + '/' + copy.id + '/actions', payload: {
    action: 'decide', bookId: id, issueId: 'page-2', decision: 'keep', revision: copy.revision, operationId: randomUUID(),
  } })
  assert.equal(decide.statusCode, 200, decide.body)
  assert.equal((await preview())[1].text, '第二页包含重要的说明。')
})

test('自动恢复限流和已确认截断的回复，连接中断造成的未知结果须暂停', async t => {
  const failures = [429, 0, 'truncated']
  const api = await fixture(t, input => failures.shift() ?? answer(input))
  await api.upload('师说.md', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const paused = await api.wait('paused')
  assert.equal(api.calls.length, 2)
  assert.match(paused.error!, /尚未确认/)
  await api.restart()
  assert.equal((await api.get()).status, 'paused')
  assert.equal(api.calls.length, 2)
  await api.action({ action: 'resume' })
  await api.wait('needs_confirmation')
  assert.equal(api.calls.length, 4)
})

async function waitForCalls(calls: Input[], count: number) {
  // Optional QMD loads native modules in a separate process for each manuscript.
  const deadline = Date.now() + 30_000
  while (calls.length < count && Date.now() < deadline) await delay(30)
  assert.equal(calls.length, count)
}

test('一项委托的取证尚未返回时，另一项能独立检查、拟纲、确认并完成成书', async t => {
  let held = false
  const api = await fixture(t, input => {
    if (input.candidates && !held) {
      held = true
      return 'pending'
    }
    return answer(input)
  })
  async function start(client: ReturnType<typeof commissionClient>) {
    await client.upload('师说.txt', Buffer.from(sentence))
    await client.wait('draft')
    await client.action({ action: 'outline', question: '如何请教？' })
    const plan = await client.wait('needs_confirmation')
    await client.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  }
  await start(api)
  await waitForCalls(api.calls, 2)
  assert.ok(held)
  const second = await api.another()
  await start(second)
  const published = await second.wait('published')
  assert.equal((await api.get()).status, 'running')
  assert.equal(published.usage, 8 * 25)
  await api.action({ action: 'cancel' })
  await api.restart()
  await api.wait('cancelled')
  await second.wait('published')
})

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

test('暂停保留临时回复，取消或返回材料仅清理本次委托的回复', async t => {
  const api = await fixture(t, () => 'pending')
  const other = await api.another()
  const db = new DatabaseSync(join(api.folder, 'studio.sqlite3'))
  try {
    const receipts = (id: string) => db.prepare('SELECT count(*) AS n FROM research_reply WHERE job=?').get(id)?.n
    for (const [index, client] of [api, other].entries()) {
      await client.upload('师说.md', Buffer.from(sentence))
      await client.wait('draft')
      await client.action({ action: 'outline', question: '' })
      await waitForCalls(api.calls, index + 1)
      db.prepare(`INSERT INTO research_reply SELECT id, json_extract(state,'$.work.taskId'), 'step', 1, 1, 0, 'test', ?
        FROM commission WHERE id=?`).run(Buffer.from('临时原句'), client.job.id)
      await client.action({ action: 'pause' })
      assert.equal(receipts(client.job.id), 1)
    }
    await api.action({ action: 'cancel' })
    assert.equal(receipts(api.job.id), 0)
    assert.equal(receipts(other.job.id), 1)
    await other.action({ action: 'edit' })
    assert.equal(receipts(other.job.id), 0)
  } finally { db.close() }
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

test('无法定位的证据由该书研究员自动重查，复用已确认的计划', async t => {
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
  await api.wait('published')
  assert.equal(api.calls.filter(item => !item.candidates && !item.subject).length, 1)
  const tasks = (await api.app().inject(api.url + '/tasks')).json<{ role: string; attempts: number }[]>()
  assert.deepEqual(tasks.filter(task => task.role === 'researcher').map(task => task.attempts), [2])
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
    if (input.rows && ++reviews <= 4) return '{"issues":['
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '如何解惑？' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const done = await api.wait('published')
  assert.match(done.detail, /撤下/)
  assert.equal(reviews, 6)
  assert.equal(api.calls.filter(item => item.issues).length, 0)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.deepEqual(group.chapters[0].blocks.map((row: { text: string }) => row.text), ['此处待核实'])
  assert.deepEqual(group.chapters[0].blocks[0].citations, [])
  assert.equal(group.chapters[1].blocks.length, 5)
})

test('轻量核验最多查阅两轮工具，修订回复损坏也只尝试两次并自动撤下有问题的段落', async t => {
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
  assert.deepEqual(observed, [2, 2, 0, 2, 0])
  assert.equal(repairs, 2)
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.match(group.chapters[0].blocks[2].text, /^此处待核实/)
  assert.deepEqual(group.chapters[0].blocks[2].citations, [])
})

test('轻量两次修订后由独立审校员只读查证转述，不重写或恢复无依据的引号', async t => {
  let repairs = 0
  let checks = 0
  let first = true
  const api = await fixture(t, (input, wire) => {
    if (input.rows && first) {
      first = false
      return { issues: [{ target: 'p3', code: 'quality', reason: '解释解惑。' }] }
    }
    if (input.issues) {
      repairs++
      return { patches: [{ id: 'p3', paragraph: { kind: 'source', text: '作者说老师要帮助学生“解开疑惑”。', refs: ['b1-e1'] } }] }
    }
    if (input.proposals) {
      checks++
      assert.equal(wire.tools?.length ?? 0, 0)
      return { approved: [{ id: 'p3', refs: ['b1-e1'] }] }
    }
    return answer(input)
  })
  await api.upload('师说.txt', Buffer.from(sentence))
  await api.wait('draft')
  await api.action({ action: 'outline', question: '' })
  const plan = await api.wait('needs_confirmation')
  await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const job = await api.wait('published')
  assert.equal(repairs, 2)
  assert.equal(checks, 1)
  assert.deepEqual(job.gaps, [])
  const group = (await api.app().inject('/api/groups/' + api.job.id)).json()
  assert.equal(group.chapters[0].blocks[2].text, '作者说老师要帮助学生解开疑惑。')
  assert.deepEqual(group.chapters[0].blocks[2].citations, ['b1-e1'])
})
