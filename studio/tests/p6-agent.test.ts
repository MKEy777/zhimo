import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { registerAgent } from '../server/agent/index.js'
import { modelSettings, providerPayload } from '../server/agent/model.js'
import { analyzeTurnIntents, previousTableSave } from '../server/reading-agent/selection.js'
import { sampleBundle } from '../server/sample.js'
import { threadHistory } from '../server/agent/history.js'
import { registerReader } from '../server/reader.js'
import { registerWorkbench } from '../server/workbench/index.js'
import type { Workbench } from '../server/contract.js'
import { validateMermaidSyntax } from '../server/reading-agent/artifacts.js'
import { verifyCitationInBundle } from '../server/reading-agent/search.js'
import { checkStructuralEligibility, validateRangeParts, verifyCandidate } from '../server/rewrites/verify.js'
import type { AgentEvent, AgentRequest, Message, ReadingBundle } from '../shared/types.js'
import type { AgentAction, Artifact, GroupMap, PersonalChange, PreferenceEntry, RewriteCandidate } from '../shared/workbench.js'

function fixture(id: string): ReadingBundle {
  return {
    group: {
      id, title: id === 'alpha' ? '甲组读本' : '乙组专有标题', description: '测试主题', sample: true,
      books: [{ id: 'book', author: '某作者', title: '原著' }],
      concepts: [{ id: 'c', title: '概念甲', bookId: 'book', aliases: [], definition: '概念本义', citations: [], links: [] }],
      chapters: [
        { id: 'one', title: '第一章', blocks: [{ id: 'a', kind: 'p', text: '甲🙂选区', terms: [], citations: ['ref'] }] },
        { id: 'two', title: '第二章', blocks: [{ id: 'b', kind: 'p', text: '乙段结束', terms: [], citations: [] }] },
      ],
      citations: { ref: { id: 'ref', bookId: 'book', label: '原著第一段', quote: '已引用文字', sourceId: 'source', block: 0, offset: 0 } },
    },
    sources: [{ id: 'source', title: '原著底稿', bookId: 'book', blocks: [{ text: '已引用文字' }, { text: '独立原文证据，尚未收入读本。' }] }],
  }
}

const range = { parts: [
  { chapterId: 'one', blockId: 'a', from: 3, to: 5, text: '选区' },
  { chapterId: 'two', blockId: 'b', from: 0, to: 2, text: '乙段' },
] }
const context = { lookup: true, includeHistory: true, includePreferences: false, includeNotes: false }
type Wire = { messages: { role: string; content: string | unknown[] }[]; tools?: { function: { name: string } }[] }
type Call = [name: string, args: object]
type Result = string | Call[] | undefined

function respond(res: ServerResponse, result: Result) {
  if (result === undefined) {
    res.writeHead(500).end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: object, finish_reason: string | null) =>
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fake',
      choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  if (typeof result === 'string') chunk({ content: result }, 'stop')
  else {
    chunk({ tool_calls: result.map(([name, args], index) => ({
      index, id: `call_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) }, null)
    chunk({}, 'tool_calls')
  }
  res.write('data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":20,"total_tokens":100}}\n\n')
  res.end('data: [DONE]\n\n')
}

async function setup(t: TestContext, reply: (wire: Wire, round: number, db: DatabaseSync) => Result,
  onPreview?: (db: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'zhimo-p6-agent-'))
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const bundles = [fixture('alpha'), fixture('beta')]
  const captured: Wire[] = []
  const errors: unknown[] = []
  const changes = new Map<string, { change: PersonalChange; action: AgentAction }>()
  const artifacts = new Map<string, { messageId: string; artifact: Artifact }>()
  const candidates: RewriteCandidate[] = []
  const preferences: PreferenceEntry[] = [
    { id: 'g', scope: 'group', text: 'PREF-GROUP', enabled: true, revision: 1 },
    { id: 'global', scope: 'global', text: 'PREF-GLOBAL', enabled: true, revision: 1 },
    { id: 'off', scope: 'global', text: 'PREF-DISABLED', enabled: false, revision: 1 },
  ]
  db.exec(`
    CREATE TABLE annotation (id TEXT, group_id TEXT, body TEXT, kind TEXT, private INTEGER, deleted_at INTEGER, revision INTEGER, updated_at INTEGER);
    INSERT INTO annotation VALUES ('one', 'alpha', 'ALLOW-ATTACHED', 'note', 0, NULL, 1, 1),
      ('two', 'alpha', 'ALLOW-SEARCHED', 'note', 0, NULL, 1, 1),
      ('hidden', 'alpha', 'HIDDEN-PRIVATE', 'note', 1, NULL, 1, 1),
      ('removed', 'alpha', 'HIDDEN-RECYCLED', 'note', 0, 1, 1, 1),
      ('foreign', 'beta', 'HIDDEN-FOREIGN', 'note', 0, NULL, 1, 1)
  `)
  const workbench: Workbench = {
    preferences: () => preferences,
    artifact: (_groupId, id) => artifacts.get(id)?.artifact,
    storeArtifact: (_groupId, _thread, messageId, artifact) => {
      artifacts.set(artifact.id, { messageId, artifact })
      return artifact
    },
    change: (_groupId, opId, change) => {
      const action: AgentAction = { id: randomUUID(), label: '已保存', status: 'applied', canUndo: true }
      changes.set(opId, { action, change })
      return action
    },
    actions: (_groupId, requestId) => [...changes].filter(([id]) => id.startsWith(requestId + ':')).map(([, value]) => value.action),
    install() {},
    remove() {},
  }
  const getBundle = (id: string) => bundles.find(bundle => bundle.group.id === id)
  await registerAgent(app, { db, dataDir: dir, getBundle, workbench, preview: (groupId, candidate) => {
    candidates.push(candidate)
    onPreview?.(db)
    const newNotes = [...changes.values()].filter(({ change }) => change.kind === 'create_note').length
    const bundle = getBundle(groupId)!
    const resolved = validateRangeParts(bundle, candidate.range.parts)
    const structural = checkStructuralEligibility(bundle, resolved)
    const checked = verifyCandidate(bundle, candidate, resolved)
    return { ...candidate, id: randomUUID(), notes: 2 + newNotes, highlights: 1, terms: 0,
      paragraphs: checked.paragraphs, blocked: structural ?? checked.blocked,
      citationIssues: !structural && checked.blocked ? checked.issues : undefined }
  } })
  const server = createServer(async (req, res) => {
    try {
      let raw = ''
      for await (const data of req) raw += data
      const wire = JSON.parse(raw) as Wire
      captured.push(wire)
      respond(res, reply(wire, captured.length, db))
    } catch (error) {
      errors.push(error)
      res.destroy()
    }
  })
  const endpoint = await new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    assert(address && typeof address !== 'string')
    resolve(`http://127.0.0.1:${address.port}/v1`)
  }))
  t.after(async () => {
    await app.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    db.close()
    rmSync(dir, { force: true, recursive: true })
    assert.deepEqual(errors, [])
  })
  const model = await app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl: endpoint, model: 'fake' } })
  assert.equal(model.statusCode, 200, model.body)
  const ask = async (request: Partial<AgentRequest> = {}) => {
    const result = await app.inject({ method: 'POST', url: '/api/groups/alpha/agent',
      payload: { question: '请解释这段文字。', intent: 'ask', context, ...request } })
    if (errors.length) throw errors[0]
    assert.equal(result.statusCode, 200, result.body)
    return result.body.split('\n\n').filter(frame => frame.startsWith('data: ')).map(frame => JSON.parse(frame.slice(6)) as AgentEvent)
  }
  return { app, ask, db, captured, getBundle, changes, artifacts, candidates, preferences }
}

const toolNames = (wire: Wire) => wire.tools?.map(tool => tool.function.name) ?? []
test('普通查证用完三轮工具后仅留下答复，不再请求查阅', async t => {
  const { ask, captured } = await setup(t, (wire, round) => {
    assert.ok(!toolNames(wire).includes('read_skill'))
    assert.doesNotMatch(JSON.stringify(wire.messages), /<available_skills>/)
    if (round < 4) return [['find_concept', { query: '概念甲' }]]
    assert.deepEqual(toolNames(wire), [])
    assert.match(JSON.stringify(wire.messages), /最后答复/)
    return '根据查到的材料作答。'
  })
  assert.equal(done(await ask()).text, '根据查到的材料作答。')
  assert.equal(captured.length, 4)
})
function done(events: AgentEvent[]): Message {
  const last = events.at(-1)
  assert(last?.type === 'done', JSON.stringify(events))
  return last.message
}
function threadOf(events: AgentEvent[]) {
  const start = events[0]
  assert(start.type === 'start')
  return start.threadId
}

test('直连仅对目标服务关闭默认思考，仅无工具研究请求使用 JSON 对象模式', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const settings = modelSettings(db)
    await settings.save({ baseUrl: 'http://127.0.0.1:8765/v1', model: 'Qwen/Qwen3.5-35B-A3B' })
    const connection = await settings.active(new AbortController().signal)
    const model = { ...connection.model, baseUrl: 'https://api.siliconflow.cn/v1' }
    const research = providerPayload('off', true)!
    assert.deepEqual(await connection.options.onPayload!({}, model), { enable_thinking: false })
    assert.deepEqual(await research({}, model), { enable_thinking: false, response_format: { type: 'json_object' } })
    assert.deepEqual(await research({ tools: [{}] }, model), { tools: [{}], enable_thinking: false })
    assert.deepEqual(await providerPayload('high')!({ reasoning_effort: 'high' }, model), { reasoning_effort: 'high' })
    assert.deepEqual(await research({}, connection.model), {})
    assert.deepEqual(await research({}, { ...model, id: 'other' }), {})
  } finally { db.close() }
})

test('双书查证即使只收到普通文本，也提供通过原文定位的相关段落，关闭查阅或错位时不附加', async t => {
  const app = await setup(t, () => '普通文本')
  const bundle = app.getBundle('alpha')!
  const sample = sampleBundle()
  Object.assign(bundle, sample, { group: { ...sample.group, id: 'alpha' } })
  const question = '请回查《劝学》和《师说》原著，分别引用原句解释借助外物和从师解惑。'
  const result = done(await app.ask({ question }))
  assert.deepEqual(result.evidence?.map(e => e.target.kind === 'source' && e.target.sourceId), ['learning-xunzi', 'learning-han'])
  for (const { target } of result.evidence!) {
    assert(target.kind === 'source')
    assert.equal(bundle.sources.find(s => s.id === target.sourceId)!.blocks[target.block].text.slice(target.from, target.to), target.text)
    assert.ok(JSON.stringify(app.captured[0].messages).includes(target.text!))
  }
  assert.equal(done(await app.ask({ question, context: { ...context, lookup: false } })).evidence, undefined)
  bundle.group.citations.ask.offset++
  assert.equal(done(await app.ask({ question })).evidence?.length, 1)
  assert.equal(done(await app.ask({ question: '请回查《劝学》和《师说》的航天原句。' })).evidence, undefined)
})

test('明确保存上一轮表格时笔记与词卡共享原表，重复回执不重复写，缺少历史或表格不明确时不写', async t => {
  const table: Call = ['create_artifact', { title: '对照', kind: 'table', columns: ['标题', '正文'], rows: [['甲', '乙']] }]
  const app = await setup(t, (_wire, n) => n === 1 ? [table] : n === 3 ? [table, table] : '已展示')
  const make = () => app.ask({ question: '请创建对照表。' })
  const first = await make()
  const origin = done(first).artifacts![0].id
  const question = '请把刚才的对比表存成普通笔记，再为“请教”新建一张补充概念卡。'
  const request = { threadId: threadOf(first), requestId: randomUUID(), question }
  const saved = done(await app.ask(request))
  assert.equal(saved.actions?.length, 2)
  assert.deepEqual([...app.changes.values()].map(({ change }) =>
    [change.kind, 'artifactId' in change && change.artifactId]), [['create_note', origin], ['save_concept', origin]])
  assert.deepEqual(done(await app.ask(request)).actions, saved.actions)
  assert.equal(app.captured.length, 2)
  const more = await make()
  assert.equal(done(more).artifacts?.length, 2)
  assert.deepEqual(done(await app.ask({ threadId: threadOf(more), question })).actions, [])
  assert.deepEqual(done(await app.ask({ question })).actions, [])
  assert.equal(app.changes.size, 2)
  for (const text of ['不要' + question, question + '可以吗？', '如何把刚才的表格存成笔记']) {
    assert.equal(previousTableSave(text, analyzeTurnIntents({ question: text, intent: 'ask' })), undefined)
  }
})

test('工作台组合保存事务回滚不留半条记录，成功后当前读本与地图立即可见词卡', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => { await app.close(); db.close() })
  const getBundle = registerReader(app, db, [sampleBundle()])
  const workbench = registerWorkbench(app, db, getBundle)
  await registerAgent(app, { db, dataDir: tmpdir(), getBundle, workbench, preview: getBundle.preview })
  await modelSettings(db).save({ baseUrl: 'http://127.0.0.1:1/v1', model: 'offline' })
  const { value: selection } = modelSettings(db).selection()
  const history = threadHistory(db)
  const { id, turnId } = history.start('learning', undefined,
    { id: randomUUID(), role: 'user', text: '生成表格' }, selection)
  const messageId = randomUUID()
  const table = workbench.storeArtifact('learning', id, messageId, { id: randomUUID(), title: '两书',
    content: { kind: 'table', columns: ['原著', '关键词'], rows: [['师说', '解惑']] }, citations: ['ask'] })
  history.finish('learning', id, turnId, { id: messageId, role: 'assistant', text: '表格', artifacts: [table] },
    { selection, entries: [] })
  const url = '/api/groups/learning'
  const save = async (requestId: string) => {
    const result = await app.inject({ method: 'POST', url: url + '/agent', payload: {
      requestId, threadId: id, intent: 'ask', question: '请将上一轮的表格保存为笔记，并为“请教”创建概念卡。',
    } })
    return result.body.split('\n\n').filter(row => row.startsWith('data: ')).map(row => JSON.parse(row.slice(6)) as AgentEvent)
  }
  const cards = async (path: string) => (await app.inject({ method: 'GET', url: path })).json().concepts as { id: string }[]
  const initial = await cards(url + '/map')
  db.exec("CREATE TEMP TRIGGER fail_card BEFORE INSERT ON workbench_concept BEGIN SELECT RAISE(ABORT, 'fail_card'); END")
  const failed = await save(randomUUID())
  assert.equal(failed.at(-1)?.type, 'error')
  assert.equal(failed.some(event => event.type === 'action'), false)
  assert.equal(db.prepare('SELECT count(*) AS n FROM annotation').get()!.n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM workbench_action').get()!.n, 0)
  db.exec('DROP TRIGGER fail_card')
  const requestId = randomUUID()
  const saved = done(await save(requestId))
  const target = saved.actions?.find(action => action.target?.kind === 'concept')?.target
  assert(target?.kind === 'concept')
  assert.equal(initial.some(c => c.id === target.conceptId), false)
  assert.ok((await cards(url)).some(c => c.id === target.conceptId), '当前读本未更新')
  assert.ok((await cards(url + '/map')).some(c => c.id === target.conceptId), '地图未更新')
  assert.deepEqual(done(await save(requestId)).actions, saved.actions)
  assert.equal(db.prepare('SELECT count(*) AS n FROM annotation').get()!.n, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM workbench_concept').get()!.n, 1)
})

test('一个图表用尽修正机会后，另一个类型仍可正常提交', async t => {
  const { ask } = await setup(t, (_wire, round) => {
    if (round === 1) return [
      ['create_artifact', { title: '对照', kind: 'table', columns: ['标题', '正文'], rows: [['甲']] }],
      ['create_artifact', { title: '对照', kind: 'table', columns: ['标题', '正文'], rows: [['乙']] }],
      ['create_artifact', { title: '计算式', kind: 'math', text: '1+2=3' }],
    ]
    return '公式已保存，对照表格式有误。'
  })
  const result = done(await ask({ question: '请用工作台保存对照表和公式。' }))
  assert.deepEqual(result.artifacts?.map(a => a.content.kind), ['math'])
})

test('Pi 组合任务连接三项技能、全文证据、改写预览、展示、笔记和导航回执', async t => {
  let citeId = ''
  const app = await setup(t, (wire, round) => {
    assert(!toolNames(wire).some(name => ['read', 'bash', 'grep', 'write', 'edit'].includes(name)))
    if (round === 1) return [
      ['read_skill', { name: 'close-reading' }],
      ['read_skill', { name: 'reader-rewrite' }],
      ['read_skill', { name: 'knowledge-capture' }],
      ['search_sources', { query: '独立原文证据' }],
    ]
    if (round === 2) {
      const history = JSON.stringify(wire.messages)
      assert.match(history, /独立原文证据/)
      assert.match(history, /选区改写预览/)
      return [['verify_citation', { sourceId: 'source', block: 1, offset: 0, quote: '独立原文证据' }]]
    }
    if (round === 3) {
      const matched = JSON.stringify(wire.messages).match(/cite-[a-f0-9]{16}/)
      assert(matched)
      citeId = matched[0]
      return [
        ['propose_rewrite', { paragraphs: [{ text: '拟替换一。', citations: ['ref'] }, { text: '拟替换二。', citations: [citeId] }] }],
        ['create_artifact', { title: '对照', kind: 'table', columns: ['出处', '含义'], rows: [['原著']] }],
        ['open_location', { kind: 'source', citationId: citeId, label: '原文位置' }],
      ]
    }
    if (round === 4) {
      assert.match(JSON.stringify(wire.messages), /仅允许一次自主修正/)
      return [['create_artifact', { title: '对照', kind: 'table', columns: ['出处', '含义'], rows: [['原著', '测试']] }]]
    }
    if (round === 5) {
      const toolOutput = wire.messages.findLast(message => message.role === 'tool')
      const artifactId = JSON.parse(String(toolOutput?.content)).artifactId
      return [['save_personal_change', { kind: 'create_note', body: '精读笔记', artifactId }]]
    }
    return '已生成改写预览和对照表，并保存精读笔记。'
  })
  const requestId = randomUUID()
  const events = await app.ask({ question: '请查证原著，改写选区并生成对比表，保存为一条笔记，再跳到原文。', range, requestId })
  const message = done(events)
  assert.equal(app.captured.length, 6)
  assert.equal(app.candidates.length, 2)
  assert.deepEqual(app.candidates[0], app.candidates[1])
  assert.equal(app.candidates[0].evidence?.[0].id, citeId)
  assert.equal(app.candidates[0].paragraphs[0].citations[0], 'ref')
  assert.equal(app.getBundle('alpha')!.group.chapters[0].blocks[0].text, '甲🙂选区')
  assert.equal(app.artifacts.get(message.artifacts![0].id)?.messageId, message.id)
  assert.deepEqual(message.artifacts, events.flatMap(event => event.type === 'artifact' ? [event.artifact] : []))
  assert.deepEqual(message.actions, events.flatMap(event => event.type === 'action' ? [event.action] : []))
  const firstPreview = events.find(event => event.type === 'rewrite_preview')?.preview
  const latestPreview = events.findLast(event => event.type === 'rewrite_preview')?.preview
  assert.notEqual(firstPreview?.id, latestPreview?.id)
  assert.equal(latestPreview?.notes, 3)
  assert.deepEqual(message.preview, latestPreview)
  assert.equal(message.evidence?.[0].target.kind, 'source')
  assert.equal(message.actions?.[0].target?.kind, 'source')
  const change = app.changes.get(requestId + ':1')?.change
  assert.deepEqual(change?.kind === 'create_note' && change.targets, range.parts.map(part => ({ ...part, kind: 'reader' })))
})

test('服务端重查并隔离附加、搜索、并发变更和压缩中的普通笔记', async t => {
  const app = await setup(t, (wire, round, db) => {
    const data = JSON.stringify(wire.messages)
    assert.doesNotMatch(data, /HIDDEN-/)
    if (round === 1) {
      assert.match(data, /ALLOW-ATTACHED/)
      assert.doesNotMatch(data, /ALLOW-SEARCHED/)
      return [['search_notes', {}]]
    }
    if (round === 2) {
      assert.match(data, /ALLOW-ATTACHED/)
      assert.doesNotMatch(data, /ALLOW-SEARCHED/)
      return '复述 ALLOW-ATTACHED'
    }
    if (round === 3) {
      assert.doesNotMatch(data, /ALLOW-/)
      assert(toolNames(wire).includes('search_notes'))
      return [['search_notes', { query: 'ALLOW' }]]
    }
    if (round === 4) {
      assert.match(data, /ALLOW-SEARCHED/)
      assert.match(data, /ALLOW-ATTACHED/)
      return '复述 ALLOW-SEARCHED'
    }
    if (round === 5) {
      assert.doesNotMatch(data, /ALLOW-/)
      db.prepare("UPDATE annotation SET private = 1 WHERE id = 'one' AND group_id = 'alpha'").run()
      return [['search_notes', { query: 'ATTACHED' }]]
    }
    assert.doesNotMatch(data, /ALLOW-/)
    return /summarization assistant|structured context checkpoint/i.test(data) ? '干净问答摘要' : '普通回答'
  })
  const withNotes = { ...context, includeNotes: true }
  const initial = await app.ask({ noteIds: ['one', 'hidden', 'removed', 'foreign'], context: withNotes })
  const threadId = threadOf(initial)
  assert.match(done(initial).text, /ALLOW-ATTACHED/)
  assert.match(done(await app.ask({ threadId, question: '请搜索我的笔记。', context: withNotes })).text, /ALLOW-SEARCHED/)
  done(await app.ask({ threadId, question: '请搜索我的笔记。', context: withNotes }))
  done(await app.ask({ threadId, question: '请搜索我的笔记。', noteIds: ['two'], context }))
  const packed = await app.app.inject({ method: 'POST', url: `/api/groups/alpha/threads/${threadId}/compact` })
  assert.equal(packed.statusCode, 200, packed.body)
  const raw = await app.app.inject('/api/groups/alpha/threads')
  assert.match(raw.body, /ALLOW-ATTACHED/)
  assert.match(raw.body, /ALLOW-SEARCHED/)
  assert.doesNotMatch(raw.body, /localOnly/)
  assert.doesNotMatch(String(app.db.prepare('SELECT value FROM agent_pi_session').get()?.value), /ALLOW-/)
})

test('地图就绪、跨章选区连续性和缓存更新可离线验证', async t => {
  const app = await setup(t, () => { throw new Error('此测试不应访问模型') })
  const map = async () => (await app.app.inject('/api/groups/alpha/map')).json<GroupMap>()
  const first = await map()
  assert.equal(first.books[0].sourceIds[0], 'source')
  assert.match(first.summary, /原著底稿|原稿/)
  assert.match(first.summary, /概念本义/)
  assert(first.summary.length <= 2000)
  app.getBundle('alpha')!.group.concepts[0].definition = '更新词义'
  assert.match((await map()).summary, /更新词义/)
  assert.equal((await app.app.inject('/api/groups/missing/map')).statusCode, 404)
  const reversed = await app.app.inject({ method: 'POST', url: '/api/groups/alpha/agent', payload: {
    question: '比较', intent: 'ask', range: { parts: [...range.parts].reverse() },
  } })
  assert.equal(reversed.statusCode, 422)
  const split = await app.app.inject({ method: 'POST', url: '/api/groups/alpha/agent', payload: {
    question: '比较', intent: 'ask', range: { parts: [{ ...range.parts[0], from: 2, text: '\ude42选区' }] },
  } })
  assert.equal(split.statusCode, 409)
})

test('已查阅的笔记在 Pi 后续请求前变为私密时中止模型调用', async t => {
  const app = await setup(t, (wire, round) => {
    assert.equal(round, 1, '权限收窄后不得发送第二次模型请求')
    assert(toolNames(wire).includes('search_notes'))
    return [['search_notes', { query: 'ATTACHED' }], ['propose_rewrite', { paragraphs: [{ text: '拟改写正文。' }] }]]
  }, db => db.prepare("UPDATE annotation SET private = 1 WHERE id = 'one' AND group_id = 'alpha'").run())
  const result = done(await app.ask({ question: '请搜索我的笔记，再改写选区。', range, context: { ...context, includeNotes: true } }))
  assert(result.preview)
  assert.equal(app.captured.length, 1)
  assert.doesNotMatch(result.text, /ALLOW-ATTACHED/)
})

test('图表通过 Mermaid 真正解析，重复原句须定位准确偏移', async () => {
  assert.equal((await validateMermaidSyntax('flowchart TD\nA -->')).ok, false)
  assert.equal((await validateMermaidSyntax('flowchart TD\nA[观点] --> B[证据]')).ok, true)
  const bundle = fixture('alpha')
  bundle.sources[0].blocks[1].text = '原句；原句'
  const inputs = { sourceId: 'source', block: 1, quote: '原句' }
  assert.equal(verifyCitationInBundle(bundle, inputs).verified, false)
  assert.equal(verifyCitationInBundle(bundle, { ...inputs, offset: 1 }).verified, false)
  assert.equal(verifyCitationInBundle(bundle, { ...inputs, offset: 3 }).citation?.offset, 3)
})

test('第八轮只答复，组合请求用既有引文交付改写和附表笔记', async t => {
  const app = await setup(t, (wire, round) => {
    const names = toolNames(wire)
    if (round === 1) assert.match(JSON.stringify(wire.messages), /已引用文字/)
    if (round <= 4) return [['get_toc', {}]]
    assert(!names.includes('get_toc') && !names.includes('search_sources'))
    if (round === 5) return [['create_artifact', { title: '两书对比', kind: 'table', columns: ['内容'], rows: [['原著']] }]]
    if (round === 6) return [['propose_rewrite', { paragraphs: [{ text: '明白易读。', citations: ['ref'] }] }]]
    if (round === 7) return [['record_evidence', { citationId: 'ref', label: '已有引文' }]]
    assert.equal(round, 8)
    assert.deepEqual(names, [])
    return '已交付对比表及笔记，也生成了改写预览。'
  })
  const requestId = randomUUID()
  const message = done(await app.ask({ requestId, range,
    question: '请查两本书的原著，做一张对比表并存为普通笔记。同时把选中的两段改得更好懂，保留原著引文，给出改写预览。',
  }))
  assert.equal(app.captured.length, 8)
  assert.equal(message.preview?.paragraphs[0].citations[0], 'ref')
  assert.equal(message.actions?.length, 1)
  const note = app.changes.get(requestId + ':1')?.change
  assert.equal(note?.kind === 'create_note' && note.artifactId, message.artifacts?.[0].id)
})

test('组合预览引语失配后，Agent 在已有预算内修正并复用同一条笔记回执', async t => {
  const app = await setup(t, (wire, round) => {
    if (round <= 4) return [['get_toc', {}]]
    if (round === 5) return [['create_artifact', { title: '两书对比', kind: 'table', columns: ['内容'], rows: [['依据']] }]]
    if (round === 6) return [['propose_rewrite', { paragraphs: [{ text: '作者指出“未经证实”。', citations: ['ref'] }] }]]
    if (round === 7) {
      const history = JSON.stringify(wire.messages)
      assert.match(history, /自动修正一次/)
      assert.match(history, /引文待修正/)
      assert(toolNames(wire).includes('propose_rewrite'))
      return [['propose_rewrite', { paragraphs: [{ text: '原文写道“已引用文字”。', citations: ['ref'] }] }]]
    }
    assert.deepEqual(toolNames(wire), [])
    return '已完成改写预览。'
  })
  const events = await app.ask({ range: { parts: [range.parts[0]] },
    question: '请做一张对比表并存为普通笔记，同时改写选区，保留原著引文。' })
  const message = done(events)
  const prior = events.find(e => e.type === 'rewrite_preview')?.preview
  assert.deepEqual(prior?.citationIssues, [{ paragraph: 1, quote: '未经证实' }])
  assert.match(prior!.blocked!, /逐字/)
  assert.equal(message.preview?.blocked, undefined)
  assert.deepEqual(message.preview?.paragraphs, [{ text: '原文写道“已引用文字”。', citations: ['ref'] }])
  assert.equal(app.changes.size, 1)
  assert.equal(app.captured.length, 8)
})

test('普通问答禁止图表和个人写入，明确全局偏好由服务端定域', async t => {
  const app = await setup(t, (wire, round) => {
    const names = toolNames(wire)
    if (round === 1) {
      assert(!names.includes('create_artifact') && !names.includes('save_personal_change') && !names.includes('search_notes'))
      return '正文解释。'
    }
    if (round === 2) return [['save_personal_change', { kind: 'save_preference', text: '回答简短', scope: 'group' }]]
    return '已保存。'
  })
  done(await app.ask({ question: '请解释这段文字，不要画流程图，不要保存笔记。' }))
  const requestId = randomUUID()
  done(await app.ask({ requestId, question: '请记住这个偏好，适用所有书组，回答简短。' }))
  const change = app.changes.get(requestId + ':1')?.change
  assert.equal(change?.kind === 'save_preference' && change.scope, 'global')
})

test('模型中断保留已完成回执，重复请求只重放，关闭偏好禁发旧文本', async t => {
  const app = await setup(t, (wire, round) => {
    const history = JSON.stringify(wire.messages)
    assert.doesNotMatch(history, /PREF-DISABLED|旧字段的合成凭据/)
    if (round <= 2) {
      assert.match(history, /PREF-GROUP/)
      assert.match(history, /PREF-GLOBAL/)
      return round === 1 ? [['save_personal_change', { kind: 'save_preference', text: '简短回答', scope: 'global' }]] : undefined
    }
    assert.doesNotMatch(history, /PREF-GROUP|PREF-GLOBAL/)
    if (round === 3) return [['save_personal_change', { kind: 'save_preference', text: '另一偏好' }]]
    return '已读取保存回执。'
  })
  await app.app.inject({ method: 'PUT', url: '/api/agent/preferences', payload: {
    lookup: true, instructions: '旧字段的合成凭据', style: 'concise', memory: 'auto',
  } })
  const requestId = randomUUID()
  const question = '请保存偏好。今后请简短回答。'
  const first = await app.ask({ requestId, question, context: { ...context, includePreferences: true } })
  const message = done(first)
  assert.equal(message.actions?.length, 1)
  const original = app.changes.get(requestId + ':1')
  assert.equal(original?.change.kind === 'save_preference' && original.change.scope, 'group')
  const again = done(await app.ask({ threadId: threadOf(first), requestId, question }))
  assert.equal(app.changes.size, 1)
  assert.equal(again.actions?.[0].id, message.actions?.[0].id)
})

test('偏好启用时保留会话，停用和本轮关闭隔离旧问答与偏好摘要', async t => {
  const app = await setup(t, (wire, round) => {
    const sent = JSON.stringify(wire.messages)
    if (round === 1) return '前文标记 PREF-GROUP'
    if (round === 2) {
      assert.match(sent, /前文标记 PREF-GROUP/)
      return '记得前文。'
    }
    if (round === 3) {
      assert.match(sent, /PREF-GROUP/)
      return '偏好摘要 PREF-GROUP'
    }
    assert.doesNotMatch(sent, /PREF-GROUP|偏好摘要/)
    if (round === 4) assert.match(sent, /PREF-GLOBAL/)
    else assert.doesNotMatch(sent, /PREF-GLOBAL/)
    return '权限范围内的回答。'
  })
  const enabled = { ...context, includePreferences: true }
  const threadId = threadOf(await app.ask({ context: enabled }))
  done(await app.ask({ threadId, context: enabled }))
  const packed = await app.app.inject({ method: 'POST', url: `/api/groups/alpha/threads/${threadId}/compact` })
  assert.equal(packed.statusCode, 200, packed.body)
  app.preferences[0].enabled = false
  app.preferences[0].revision++
  done(await app.ask({ threadId, context: enabled }))
  done(await app.ask({ threadId, context }))
  assert.doesNotMatch(String(app.db.prepare('SELECT value FROM agent_pi_session').get()?.value), /PREF-/)
})
