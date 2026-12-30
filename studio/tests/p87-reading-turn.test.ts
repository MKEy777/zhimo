import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { registerCodexProject } from '../server/agent/project-routes.js'
import type { AgentHistoryTurn, AgentProvider } from '../server/agent/provider.js'
import { planReadingTurn } from '../server/agent/reading-turn.js'
import { projectTools } from '../server/agent/mcp/tools.js'
import { agentPreferences } from '../server/agent/preferences.js'
import type { Workbench } from '../server/contract.js'
import { registerReader } from '../server/reader.js'
import { createReadingSearchEngine } from '../server/reading-agent/search.js'
import { GroupMapCache } from '../server/reading-agent/map.js'
import { sampleBundle } from '../server/sample.js'
import { defaultAgentPreferences } from '../shared/types.js'
import { codexTrialModel, type ProjectEvent, type ProjectView } from '../shared/agent-provider.js'

const quote = '荀子谈学习，举的一个例子是渡河。一个人上了船，过了河，他的游泳本领跟上船前一样。船改变了他能去的地方。'

test('reading turns keep attached notes on a temporary thread and recheck the selection', async () => {
  const bundle = sampleBundle()
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE annotation (
    group_id TEXT, id TEXT, kind TEXT, body TEXT, private INTEGER, deleted_at INTEGER, revision INTEGER, updated_at INTEGER
  )`)
  db.prepare('INSERT INTO annotation VALUES (?, ?, ?, ?, 0, NULL, 1, 1)').run(bundle.group.id, 'kept', 'note', 'SECRET-NOTE-BODY')
  db.prepare('INSERT INTO annotation VALUES (?, ?, ?, ?, 1, NULL, 1, 1)').run(bundle.group.id, 'hidden', 'note', 'PRIVATE-NOTE')
  const passage = { chapterId: 'borrow', blockId: 'boat', from: 0, to: quote.length, text: quote }
  const saved = defaultAgentPreferences
  const attached = planReadingTurn({
    db, bundle, saved, request: { question: '这段在说什么', intent: 'ask', passage, noteIds: ['kept'] },
  })
  assert.equal(attached.temporary, true)
  assert.equal(attached.selection.parts.length, 1)
  assert.equal(attached.notePermission.canSearch, false)
  assert.deepEqual([...attached.notePermission.attachedIds], ['kept'])
  assert.match(attached.lines.join('\n'), /SECRET-NOTE-BODY/)
  assert.doesNotMatch(attached.lines.join('\n'), /PRIVATE-NOTE/)
  assert.equal(planReadingTurn({
    db, bundle, saved, request: { question: '这段在说什么', intent: 'ask', passage, includeHistory: false },
  }).temporary, true)
  assert.equal(planReadingTurn({
    db, bundle, saved, request: { question: '这段在说什么', intent: 'ask', passage },
  }).temporary, false)
  assert.throws(() => planReadingTurn({
    db, bundle, saved, request: { question: '这段在说什么', intent: 'ask', passage: { ...passage, text: quote.replace('船', '舟') } },
  }), /重新划选/)
  assert.throws(() => planReadingTurn({
    db, bundle, saved, request: { question: '这段在说什么', intent: 'ask', noteIds: ['hidden'] },
  }), /已失效/)

  const search = createReadingSearchEngine()
  const library = {
    db, dataDir: '', getBundle: (id: string) => id === bundle.group.id ? bundle : undefined,
    lookup: () => true, workbench: {} as Workbench,
    searchEngine: search, mapCache: new GroupMapCache(),
  }
  const session = { id: 'session', title: '', kind: 'reading' as const, scope: bundle.group.id, thread: null, anchor: null, revision: 0, draft: '' }
  const granted = projectTools({ db, library, session, request: 'request', save() { throw new Error('unexpected') } }, attached)
  assert.ok(granted.tools.some(tool => tool.name === 'search_notes'))
  assert.equal(granted.temporary, true)
  const progress = await granted.tools.find(tool => tool.name === 'get_reading_progress')!.execute({}, AbortSignal.timeout(1000)) as { selectionParts: number }
  assert.equal(progress.selectionParts, 1)
  const notes = await granted.tools.find(tool => tool.name === 'search_notes')!.execute({}, AbortSignal.timeout(1000)) as { scope: string; notes: { id: string }[] }
  assert.equal(notes.scope, 'attached_notes_only')
  assert.deepEqual(notes.notes.map((note: { id: string }) => note.id), ['kept'])
  const plain = projectTools({ db, library, session, request: 'request', save() { throw new Error('unexpected') } })
  assert.equal(plain.tools.some(tool => tool.name === 'search_notes'), false)
  await search.close()
  db.close()
})

test('a note-bearing reading turn is not written into the durable Codex thread', { timeout: 20000 }, async t => {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'zhimo-p87-test-'))
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const searchEngine = createReadingSearchEngine()
  t.after(async () => {
    await app.close()
    await searchEngine.close()
    db.close()
    assert.ok(dirname(root) === base && basename(root).startsWith('zhimo-p87-test-'))
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  })
  const bundle = sampleBundle()
  const getBundle = registerReader(app, db, [bundle])
  db.prepare(`INSERT INTO annotation (group_id, id, kind, body, private, revision, created_at, updated_at)
    VALUES (?, 'kept', 'note', 'SECRET-NOTE-BODY', 0, 1, 1, 1)`).run(bundle.group.id)
  const history: AgentHistoryTurn[] = []
  const opened: { temporary?: boolean; instructions: string }[] = []
  let active = ''
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'p87-test',
    async discover() { return { state: 'ready', models: [], version: 'test', accountKey: 'reader' } },
    async bindProject(binding) { return { id: 'native-project', directory: binding.directory, accountKey: binding.accountKey } },
    async readHistory(_project, _id, read) { return read({ async readPage() { return { turns: [] } } }) },
    async open(options) {
      opened.push({ temporary: options.temporary === true, instructions: options.instructions })
      const temporary = options.temporary === true
      return {
        threadId: temporary ? 'ephemeral-thread' : 'durable-thread',
        ...(temporary ? {} : { history: { async readPage() { return { turns: history.toReversed() } } } }),
        get activeTurnId() { return active },
        async verifyOwner() {},
        async send(input, emit) {
          active = 'turn-' + input.clientMessageId
          emit({ type: 'start', selection: options.selection })
          emit({ type: 'message', item: 0, text: '已核对选区。', phase: 'answer' })
          if (!temporary) history.push({ id: active, messages: [
            { role: 'user', text: input.text, clientMessageId: input.clientMessageId },
            { role: 'assistant', text: '已核对选区。' },
          ] })
          emit({ type: 'done', status: 'completed' })
          active = ''
        },
        async steer() {}, async interrupt() {}, async close() {},
      }
    },
  }
  registerCodexProject(app, db, provider, {
    root, library: { db, dataDir: root, getBundle, lookup: () => true, workbench: {} as Workbench,
      searchEngine, mapCache: new GroupMapCache() },
    groupTitle: () => bundle.group.title,
  })
  const selection = { model: codexTrialModel, effort: 'low' }
  const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, payload })
  const openedProject = await post('/api/agent/codex/project')
  assert.equal(openedProject.statusCode, 200, openedProject.body)
  const workspace = openedProject.json<ProjectView>().workspace
  const created = await post('/api/agent/codex/project/' + workspace + '/sessions', { kind: 'reading', scope: bundle.group.id })
  assert.equal(created.statusCode, 200, created.body)
  const session = created.json<ProjectView>().current.id
  const url = '/api/agent/codex/project/' + workspace + '/sessions/' + session
  const passage = { chapterId: 'borrow', blockId: 'boat', from: 0, to: quote.length, text: quote }
  const stale = await post(url + '/send', {
    requestId: randomUUID(), revision: 0, text: '这段在说什么', selection,
    reading: { intent: 'ask', passage: { ...passage, text: quote.replace('船', '舟') } },
  })
  assert.equal(stale.statusCode, 409)
  const draft = await app.inject({ method: 'PUT', url: url + '/draft', payload: { text: '未发送的问题' } })
  assert.equal(draft.statusCode, 200)
  const noted = await post(url + '/send', {
    requestId: randomUUID(), revision: 0, text: '结合这条笔记解释选区', selection,
    reading: { intent: 'ask', passage, noteIds: ['kept'], includeNotes: true, includeHistory: true },
  })
  assert.equal(noted.statusCode, 200, noted.body)
  assert.equal(opened.at(-1)?.temporary, true)
  assert.match(opened.at(-1)?.instructions || '', /SECRET-NOTE-BODY/)
  assert.doesNotMatch(noted.body, /SECRET-NOTE-BODY/)
  const row = db.prepare('SELECT thread, anchor, draft FROM agent_project_session WHERE id = ?').get(session) as { thread: string | null; anchor: string | null; draft: string }
  assert.equal(row.thread, null)
  assert.equal(row.anchor, null)
  assert.equal(row.draft, '')
  const saved = agentPreferences(db).info()
  assert.equal(saved.lookup, true)
  const events = noted.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as ProjectEvent)
  const synced = events.find(event => event.type === 'synced')
  assert.ok(synced?.type === 'synced')
  assert.equal(synced.view.current.messages.some(message => message.text.includes('SECRET-NOTE-BODY')), false)
  assert.equal(synced.view.current.messages.some(message => message.text === '结合这条笔记解释选区'), true)
  const again = await post(url + '/send', {
    requestId: randomUUID(), revision: synced.view.current.revision, text: '不附笔记再问一次', selection,
    reading: { intent: 'ask', passage, includeHistory: true },
  })
  assert.equal(again.statusCode, 200, again.body)
  assert.equal(opened.at(-1)?.temporary, false)
  assert.doesNotMatch(opened.at(-1)?.instructions || '', /SECRET-NOTE-BODY/)
  const durable = db.prepare('SELECT thread FROM agent_project_session WHERE id = ?').get(session) as { thread: string }
  assert.equal(durable.thread, 'durable-thread')
})
