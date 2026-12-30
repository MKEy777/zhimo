import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { AgentProblem } from '../server/agent/problem.js'
import { registerAgent } from '../server/agent/index.js'
import type { AgentHistoryTurn, AgentProvider } from '../server/agent/provider.js'
import { planReadingTurn, type ReadingTurnRequest } from '../server/agent/reading-turn.js'
import { projectTools } from '../server/agent/mcp/tools.js'
import { registerReader } from '../server/reader.js'
import { createReadingSearchEngine } from '../server/reading-agent/search.js'
import { GroupMapCache } from '../server/reading-agent/map.js'
import { sampleBundle } from '../server/sample.js'
import { storeArtifact } from '../server/workbench/artifacts.js'
import { registerWorkbench } from '../server/workbench/index.js'
import { codexTrialModel, type ProjectEvent, type ProjectView } from '../shared/agent-provider.js'
import { defaultAgentPreferences } from '../shared/types.js'

const quote = '荀子谈学习，举的一个例子是渡河。一个人上了船，过了河，他的游泳本领跟上船前一样。船改变了他能去的地方。'
const passage = { chapterId: 'borrow', blockId: 'boat', from: 0, to: quote.length, text: quote }
const boatQuote = '假舟楫者，非能水也，而绝江河。'

test('reading tools follow the turn and publish evidence, navigation, rewrite and notes once', async () => {
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const search = createReadingSearchEngine()
  const bundle = sampleBundle()
  const getBundle = registerReader(app, db, [bundle])
  const workbench = registerWorkbench(app, db, getBundle)
  db.prepare(`INSERT INTO annotation (group_id, id, kind, body, private, revision, created_at, updated_at)
    VALUES (?, 'secret-note', 'note', 'PRIVATE-NOTE', 1, 1, 1, 1)`).run(bundle.group.id)
  const library = {
    db, dataDir: '', getBundle, lookup: () => true, workbench, preview: getBundle.preview,
    searchEngine: search, mapCache: new GroupMapCache(),
  }
  const session = {
    id: 'session', title: '', kind: 'reading' as const, scope: bundle.group.id,
    thread: null, anchor: null, revision: 0, draft: '',
  }
  const signal = AbortSignal.timeout(5000)
  const published: ProjectEvent[] = []
  let writes = 0
  const change = workbench.change.bind(workbench)
  workbench.change = (groupId, opId, value) => {
    writes += 1
    return change(groupId, opId, value)
  }
  function plan(question: string, extra: Partial<ReadingTurnRequest> = {}) {
    return planReadingTurn({
      db, bundle, saved: defaultAgentPreferences,
      request: { question, intent: 'ask', ...extra },
    })
  }
  function tools(question: string, extra: Partial<ReadingTurnRequest> = {}, request: string = randomUUID()) {
    return projectTools({
      db, library, session, request,
      save() { throw new Error('unexpected save') },
      publish: event => published.push(event),
    }, plan(question, extra))
  }
  function names(question: string, extra: Partial<ReadingTurnRequest> = {}) {
    return new Set(tools(question, extra).tools.map(tool => tool.name))
  }

  const plain = tools('这段在说什么', { passage })
  const plainNames = new Set(plain.tools.map(tool => tool.name))
  for (const name of ['open_location', 'open_app_view', 'propose_rewrite', 'create_artifact', 'save_personal_change']) {
    assert.equal(plainNames.has(name), false, name)
  }
  assert.equal(plain.tools.filter(tool => tool.name === 'record_evidence').length, 1)
  assert.doesNotMatch(plain.instructions, /open_location|propose_rewrite|create_artifact|save_personal_change/)
  const verify = plain.tools.find(tool => tool.name === 'verify_citation')!
  const verified = await verify.execute({ citationId: 'boat' }, signal) as { verified: boolean }
  assert.equal(verified.verified, true)
  const evidence = published.find(event => event.type === 'evidence')
  assert.ok(evidence?.type === 'evidence')
  assert.equal(evidence.evidence.target.kind === 'source' && evidence.evidence.target.text, boatQuote)
  await assert.rejects(verify.execute({ citationId: 'missing' }, signal), /找不到引文编号/)
  await assert.rejects(verify.execute({
    sourceId: 'learning-xunzi', block: 2, quote: '这是编出来的句子。',
  }, signal), /未找到完全一致/)
  await assert.rejects(verify.execute({
    sourceId: 'learning-han', block: 0, quote: boatQuote,
  }, signal), /未找到完全一致/)

  const navigating = tools('打开原文', { passage })
  assert.ok(navigating.tools.some(tool => tool.name === 'open_location'))
  assert.match(navigating.instructions, /open_location/)
  const before = published.length
  await navigating.tools.find(tool => tool.name === 'open_location')!.execute({
    label: '劝学出处', kind: 'source', citationId: 'boat',
  }, signal)
  const action = published.slice(before).find(event => event.type === 'action')
  assert.ok(action?.type === 'action')
  assert.equal(action.action.target?.kind === 'source' && action.action.target.text, boatQuote)
  await assert.rejects(navigating.tools.find(tool => tool.name === 'open_location')!.execute({
    label: '私密笔记', kind: 'note', noteId: 'secret-note',
  }, signal), /不可定位/)

  const rewrite = tools('请把选中的段落改写得更清楚', { passage })
  assert.ok(rewrite.tools.some(tool => tool.name === 'propose_rewrite'))
  const withoutPreview = projectTools({
    db, library: { ...library, preview: undefined }, session, request: randomUUID(),
    save() { throw new Error('unexpected save') },
  }, plan('请把选中的段落改写得更清楚', { passage }))
  assert.equal(withoutPreview.tools.some(tool => tool.name === 'propose_rewrite'), false)
  const previewAt = published.length
  await rewrite.tools.find(tool => tool.name === 'propose_rewrite')!.execute({
    paragraphs: [{ text: '拟改写正文。', citations: ['boat'] }],
  }, signal)
  assert.ok(published.slice(previewAt).some(event => event.type === 'rewrite_preview'))

  const chart = names('做一张对比表', { passage })
  assert.equal(chart.has('create_artifact'), true)
  assert.equal(chart.has('save_personal_change'), false)
  const chartTools = tools('做一张对比表', { passage }, 'chart-request')
  const artifactAt = published.length
  await chartTools.tools.find(tool => tool.name === 'create_artifact')!.execute({
    title: '两位作者', kind: 'table', columns: ['作者', '说法'],
    rows: [['荀子', '善假于物'], ['韩愈', '解惑']], citations: ['boat', 'ask'],
  }, signal)
  assert.ok(published.slice(artifactAt).some(event => event.type === 'artifact'))

  const request = randomUUID()
  const saving = tools('把这段存成笔记', { passage }, request)
  assert.ok(saving.tools.some(tool => tool.name === 'save_personal_change'))
  await saving.tools.find(tool => tool.name === 'save_personal_change')!.execute({
    kind: 'create_note', body: '船改变了能去的地方。', attachSelection: true,
  }, signal)
  assert.equal(writes, 1)
  const again = tools('把这段存成笔记', { passage }, request)
  await again.tools.find(tool => tool.name === 'save_personal_change')!.execute({
    kind: 'create_note', body: '船改变了能去的地方。', attachSelection: true,
  }, signal)
  assert.equal(writes, 1)
  const notes = db.prepare(`SELECT count(*) AS n FROM annotation
    WHERE group_id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL`).get(bundle.group.id) as { n: number }
  assert.equal(notes.n, 1)

  await search.close()
  await app.close()
  db.close()
})

test('project sessions steer, stop, save one table note, and keep the draft', { timeout: 30000 }, async t => {
  const baseDir = await realpath(tmpdir())
  const root = await mkdtemp(join(baseDir, 'zhimo-p87-workbench-'))
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  t.after(async () => {
    await app.close()
    db.close()
    assert.ok(dirname(root) === baseDir && basename(root).startsWith('zhimo-p87-workbench-'))
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  })
  const bundle = sampleBundle()
  const getBundle = registerReader(app, db, [bundle])
  const workbench = registerWorkbench(app, db, getBundle)
  db.prepare(`INSERT INTO annotation (group_id, id, kind, body, private, revision, created_at, updated_at)
    VALUES (?, 'kept', 'note', 'SECRET-NOTE-BODY', 0, 1, 1, 1)`).run(bundle.group.id)
  const history: AgentHistoryTurn[] = []
  const steered: string[] = []
  let offered: readonly string[] = []
  let opens = 0
  let mode: 'ok' | 'hold' | 'crash' = 'ok'
  let stop = false
  let quota = false
  let available = true
  let releaseTurn = () => {}
  let markStarted = () => {}
  let active = ''
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'p87-workbench',
    async discover() {
      return available
        ? { state: 'ready', models: [], version: 'test', accountKey: 'reader' }
        : { state: 'missing' }
    },
    async bindProject(binding) { return { id: 'native-project', directory: binding.directory, accountKey: binding.accountKey } },
    async readHistory(_project, _id, read) { return read({ async readPage() { return { turns: [] } } }) },
    async open(options) {
      if (quota) throw new AgentProblem(402, '额度不足')
      offered = options.gateway?.tools ?? []
      opens += 1
      const temporary = options.temporary === true
      return {
        threadId: temporary ? 'ephemeral-' + opens : 'durable-thread',
        ...(temporary ? {} : { history: { async readPage() { return { turns: history.toReversed() } } } }),
        get activeTurnId() { return active },
        async verifyOwner() {},
        async send(input, emit) {
          active = 'turn-' + input.clientMessageId
          emit({ type: 'start', selection: options.selection })
          if (mode === 'hold') {
            markStarted()
            await new Promise<void>(resolve => { releaseTurn = resolve })
          }
          if (mode === 'crash') throw new Error('connection dropped')
          if (stop) {
            emit({ type: 'done', status: 'interrupted' })
            active = ''
            stop = false
            return
          }
          const turnId = active
          emit({ type: 'message', item: 0, text: '已回答。', phase: 'answer' })
          if (!temporary) history.push({ id: turnId, messages: [
            { role: 'user', text: input.text, clientMessageId: input.clientMessageId },
            { role: 'assistant', text: '已回答。' },
          ] })
          emit({ type: 'done', status: 'completed' })
          active = ''
        },
        async steer(_id, input) { steered.push(input.text) },
        async interrupt() { stop = true; releaseTurn() },
        async close() {},
      }
    },
  }
  await registerAgent(app, { db, dataDir: root, getBundle, workbench, preview: getBundle.preview }, { provider, root })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口')
  const origin = 'http://127.0.0.1:' + address.port
  const post = async (url: string, payload: Record<string, unknown> = {}) => {
    const response = await fetch(origin + url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.text()
    return { statusCode: response.status, body, json: <T>() => JSON.parse(body) as T }
  }
  const eventsOf = (body: string) => body.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as ProjectEvent)
  const rowOf = (id: string) => db.prepare(
    'SELECT thread, draft, revision FROM agent_project_session WHERE id = ?',
  ).get(id) as { thread: string | null; draft: string; revision: number }
  const noteCount = () => (db.prepare(`SELECT count(*) AS n FROM annotation
    WHERE group_id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL`).get(bundle.group.id) as { n: number }).n

  const selection = { model: codexTrialModel, effort: 'low' }
  const opened = await post('/api/agent/codex/project')
  assert.equal(opened.statusCode, 200, opened.body)
  const workspace = opened.json<ProjectView>().workspace
  const created = await post('/api/agent/codex/project/' + workspace + '/sessions', { kind: 'reading', scope: bundle.group.id })
  assert.equal(created.statusCode, 200, created.body)
  const session = created.json<ProjectView>().current.id
  const url = '/api/agent/codex/project/' + workspace + '/sessions/' + session
  const first = randomUUID()
  mode = 'hold'
  const ready = new Promise<void>(resolve => { markStarted = resolve })
  const flying = post(url + '/send', {
    requestId: first, revision: 0, text: '这段在说什么', selection, reading: { intent: 'ask', passage },
  })
  try {
    await ready
    const steer = await post(url + '/control', { action: 'steer', turnId: 'turn-' + first, text: '补充一个渡河的例子' })
    assert.equal(steer.statusCode, 200, steer.body)
    assert.deepEqual(steered, ['补充一个渡河的例子'])
    const wrong = await post(url + '/control', { action: 'steer', turnId: 'other-turn', text: '不会落在这一回合' })
    assert.equal(wrong.statusCode, 409)
    assert.match(wrong.body, /尚未开始或已经结束/)
    const stopped = await post(url + '/control', { action: 'interrupt', turnId: 'turn-' + first })
    assert.equal(stopped.statusCode, 200, stopped.body)
  } finally { releaseTurn() }
  const interrupted = await flying
  assert.equal(interrupted.statusCode, 200, interrupted.body)
  assert.deepEqual(eventsOf(interrupted.body).at(-1), { type: 'done', status: 'interrupted' })
  assert.equal(rowOf(session).draft, '这段在说什么')
  assert.equal(rowOf(session).thread, 'durable-thread')
  const late = await post(url + '/control', { action: 'steer', turnId: 'turn-' + first, text: '回合已经结束' })
  assert.equal(late.statusCode, 409)

  mode = 'ok'
  const opensBeforeNext = opens
  const second = randomUUID()
  const answered = await post(url + '/send', {
    requestId: second, revision: rowOf(session).revision, text: '这段在说什么', selection,
    reading: { intent: 'ask', passage },
  })
  assert.equal(answered.statusCode, 200, answered.body)
  assert.equal(opens, opensBeforeNext + 1)
  const answeredEvents = eventsOf(answered.body)
  assert.deepEqual(answeredEvents.at(-1), { type: 'done', status: 'completed' })
  const synced = answeredEvents.find(event => event.type === 'synced')
  assert.ok(synced?.type === 'synced')
  assert.equal(synced.view.current.revision, rowOf(session).revision)
  const replayOpens = opens
  const replay = await post(url + '/send', {
    requestId: second, revision: synced.view.current.revision, text: '这段在说什么', selection,
    reading: { intent: 'ask', passage },
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.equal(opens, replayOpens)
  assert.deepEqual(eventsOf(replay.body).at(-1), { type: 'done', status: 'completed' })

  storeArtifact(db, bundle, session, second, {
    id: 'compare-table', title: '两位作者', citations: ['boat', 'ask'],
    content: { kind: 'table', columns: ['作者', '说法'], rows: [['荀子', '善假于物'], ['韩愈', '解惑']] },
  })
  const beforeNotes = noteCount()
  const tableRequest = randomUUID()
  const tableOpens = opens
  const saved = await post(url + '/send', {
    requestId: tableRequest, revision: rowOf(session).revision, text: '把刚才的表格存成笔记', selection,
    reading: { intent: 'ask' },
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(opens, tableOpens)
  assert.match(saved.body, /已将上一轮表格存为普通笔记/)
  assert.equal(noteCount(), beforeNotes + 1)
  const savedAgain = await post(url + '/send', {
    requestId: tableRequest, revision: rowOf(session).revision, text: '把刚才的表格存成笔记', selection,
    reading: { intent: 'ask' },
  })
  assert.equal(savedAgain.statusCode, 200, savedAgain.body)
  assert.equal(opens, tableOpens)
  assert.equal(noteCount(), beforeNotes + 1)

  assert.ok(!offered.includes('propose_rewrite'))
  const rewrite = await post(url + '/send', {
    requestId: randomUUID(), revision: rowOf(session).revision, text: '根据原著改写渡河这段', selection,
    reading: { intent: 'rewrite', passage },
  })
  assert.equal(rewrite.statusCode, 200, rewrite.body)
  assert.deepEqual(eventsOf(rewrite.body).at(-1), { type: 'done', status: 'completed' })
  assert.ok(offered.includes('propose_rewrite'), 'the Studio entry point must forward the reader preview function')

  const another = await post('/api/agent/codex/project/' + workspace + '/sessions', { kind: 'reading', scope: bundle.group.id })
  assert.equal(another.statusCode, 200, another.body)
  const droppedSession = another.json<ProjectView>().current.id
  const droppedUrl = '/api/agent/codex/project/' + workspace + '/sessions/' + droppedSession
  mode = 'crash'
  const dropped = await post(droppedUrl + '/send', {
    requestId: randomUUID(), revision: 0, text: '结合这条笔记解释选区', selection,
    reading: { intent: 'ask', passage, noteIds: ['kept'], includeNotes: true },
  })
  assert.equal(dropped.statusCode, 200, dropped.body)
  assert.doesNotMatch(dropped.body, /SECRET-NOTE-BODY/)
  assert.equal(rowOf(droppedSession).thread, null)
  assert.equal(rowOf(droppedSession).draft, '结合这条笔记解释选区')
  mode = 'ok'
  const recovered = await post(droppedUrl + '/sync')
  assert.equal(recovered.statusCode, 200, recovered.body)
  assert.equal(recovered.json<ProjectView>().current.pending, false)
  assert.equal(rowOf(droppedSession).draft, '结合这条笔记解释选区')
  const delivery = db.prepare('SELECT state FROM agent_project_delivery WHERE session = ?').get(droppedSession) as { state: string }
  assert.equal(delivery.state, 'interrupted')

  quota = true
  const blockedText = '额度用完后仍要保留的草稿'
  const blocked = await post(url + '/send', {
    requestId: randomUUID(), revision: rowOf(session).revision, text: blockedText, selection,
    reading: { intent: 'ask', passage },
  })
  assert.equal(blocked.statusCode, 402, blocked.body)
  assert.match(blocked.body, /额度不足/)
  assert.equal(rowOf(session).draft, blockedText)
  quota = false
  available = false
  const denied = await post(url + '/send', {
    requestId: randomUUID(), revision: rowOf(session).revision, text: 'Codex 未登录', selection,
    reading: { intent: 'ask', passage },
  })
  assert.equal(denied.statusCode, 409, denied.body)
  assert.equal(rowOf(session).draft, blockedText)
})
