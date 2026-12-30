
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { AgentHistoryTurn, AgentProvider, AgentToolGateway } from '../server/agent/provider.js'
import { registerCodex } from '../server/agent/provider-routes.js'
import { AgentProblem } from '../server/agent/problem.js'
import { Store } from '../server/commission/store.js'
import { projectTools } from '../server/agent/mcp/tools.js'
import { registerReader } from '../server/reader.js'
import { registerWorkbench } from '../server/workbench/index.js'
import { createReadingSearchEngine } from '../server/reading-agent/search.js'
import { GroupMapCache } from '../server/reading-agent/map.js'
import { sampleBundle } from '../server/sample.js'
import { initSkills, loadResearchSkill, pinSkill } from '../server/skills.js'
import { codexTrialModel, type ProjectEvent, type ProjectMemory, type ProjectView } from '../shared/agent-provider.js'

async function connect(gateway: AgentToolGateway) {
  const [address, secret] = JSON.parse(gateway.channel!) as [string, string]
  const socket = createConnection(address)
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  socket.write(Buffer.from(secret, 'hex'))
  let id = 0
  async function rpc(method: string, params = {}) {
    const request = ++id
    socket.write(JSON.stringify({ jsonrpc: '2.0', id: request, method, params }) + '\n')
    for (;;) {
      const line = await lines.next()
      assert.ok(!line.done, 'MCP connection closed before response')
      const reply = JSON.parse(line.value)
      if (reply.id === request) return reply
    }
  }
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'test-client', version: '1' } })
    assert.equal(init.result.serverInfo.name, 'zhimo')
    socket.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    return { rpc, socket, call: (name: string, args = {}) => rpc('tools/call', { name, arguments: args }) }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function parse(reply: { result: { isError?: boolean; content: { text: string }[] } }, denied = false) {
  assert.equal(Boolean(reply.result.isError), denied, JSON.stringify(reply))
  const text = reply.result.content[0].text
  return denied ? text : JSON.parse(text)
}

test('P8.3 grants scoped tools only during the authorized turn and saves verified evidence once', { timeout: 20000 }, async t => {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'zhimo-p83-test-'))
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const searchEngine = createReadingSearchEngine()
  t.after(async () => {
    await app.close()
    await searchEngine.close()
    db.close()
    assert.ok(dirname(root) === base && basename(root).startsWith('zhimo-p83-test-'))
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  })
  new Store(db)
  const bundle = sampleBundle()
  bundle.group.concepts.push({
    id: 'private-card', title: '不授权的词卡', definition: '只在本机阅读。', personal: true,
    aliases: [], citations: [], links: [], bookId: bundle.group.books[0].id,
  })
  const getBundle = registerReader(app, db, [bundle])
  const workbench = registerWorkbench(app, db, getBundle)
  const history: AgentHistoryTurn[] = []
  const selection = { model: codexTrialModel, effort: 'low' }
  let lookup = true
  let account = 'test-account'
  let verify = true
  let failure: unknown
  const library = { db, dataDir: root, getBundle, listGroups: getBundle.listGroups, workbench, searchEngine,
    lookup: () => lookup, mapCache: new GroupMapCache() }
  await t.test('shelf and commission expose only their own data and pinned skill', async () => {
    const scope = randomUUID()
    const skill = loadResearchSkill('deep')
    const state = { mode: 'deep', title: '公版委托', skill: skill.info, status: 'running', stage: 'research',
      materials: [{ title: '劝学', format: 'text', issues: [], path: 'private-file-path' }] }
    db.prepare('INSERT INTO commission VALUES (?, ?, ?)').run(scope, 0, JSON.stringify(state))
    initSkills(db)
    pinSkill(db, scope, skill)
    const context = { db, library, request: randomUUID(), save() { assert.fail('Read-only scope accepted a write') } }
    const session = { id: randomUUID(), title: '', thread: null, anchor: null, revision: 0, draft: '' }
    const signal = AbortSignal.timeout(1000)
    const shelf = projectTools({ ...context, session: { ...session, kind: 'shelf', scope: '' } })
    assert.deepEqual(shelf.tools.map(tool => tool.name), ['list_groups'])
    assert.deepEqual(await shelf.tools[0].execute({}, signal), [{ title: bundle.group.title }])
    const job = projectTools({ ...context, session: { ...session, kind: 'commission', scope } })
    const call = (name: string, args = {}) => job.tools.find(tool => tool.name === name)!.execute(args, signal)
    assert.equal(job.tools.length, 5)
    await assert.rejects(call('read_skill', { name: 'light-research' }), /未授权/)
    assert.deepEqual(await call('read_skill', { name: skill.info.name, reference: 'read' }),
      { name: skill.info.name, reference: 'read', body: skill.guides.read })
    assert.doesNotMatch(JSON.stringify(await call('get_material_overview')), /private-file-path/)
    db.prepare('DELETE FROM commission WHERE id = ?').run(scope)
    assert.throws(job.check, /已移除/)
  })
  const run: ((gateway: AgentToolGateway) => Promise<void>)[] = []
  let used = 0
  let pipe: string | undefined
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'p83-test',
    async discover() { return { state: 'ready', models: [], version: 'test', accountKey: account } },
    async bindProject(binding) { return { ...binding, id: 'native-project' } },
    async readHistory(_project, _id, read) { return read({ async readPage() { return { turns: history.toReversed() } } }) },
    async open({ gateway }) {
      assert.ok(gateway)
      pipe = JSON.parse(gateway.channel!)[0]
      let activeTurnId: string | undefined
      return {
        threadId: 'thread-reading',
        get activeTurnId() { return activeTurnId },
        history: { async readPage() { return { turns: history.toReversed() } } },
        async verifyOwner() { if (!verify) throw new AgentProblem(409, '账号已变化。') },
        async send(input, emit) {
          activeTurnId = randomUUID()
          emit({ type: 'start', selection })
          try { await run[used++](gateway) }
          catch (error) { failure = error; throw error }
          history.push({ id: activeTurnId, messages: [{ role: 'user', text: input.text, clientMessageId: input.clientMessageId },
            { role: 'assistant', text: '已收到查证回执。' }] })
          emit({ type: 'done', status: 'completed' })
          activeTurnId = undefined
        },
        async steer() {},
        async interrupt() {},
        async close() {},
      }
    },
  }
  registerCodex(app, db, provider, { root: join(root, 'projects'), groupTitle: id => getBundle(id)?.group.title,
    library })
  const path = '/api/agent/codex/project'
  const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, payload })
  const opened = await post(path)
  assert.equal(opened.statusCode, 200, opened.body)
  const { workspace } = opened.json<ProjectView>()
  const memoryPath = path + '/' + workspace + '/memory'
  const { revision } = (await app.inject(memoryPath)).json<ProjectMemory>()
  const prefs = { revision, text: '请用短句回答。' }
  const write = () => app.inject({ method: 'PUT', url: memoryPath, payload: prefs })
  const saved = await write()
  assert.equal(saved.statusCode, 200, saved.body)
  const memory = saved.json<ProjectMemory>()
  assert.equal((await write()).statusCode, 409)
  account = 'other-account'
  assert.equal((await app.inject(memoryPath)).statusCode, 409)
  account = 'test-account'

  const sessions = path + '/' + workspace + '/sessions'
  const selected = await post(sessions, { kind: 'reading', scope: bundle.group.id })
  assert.equal(selected.statusCode, 200, selected.body)
  const url = sessions + '/' + selected.json<ProjectView>().current.id + '/send'
  run.push(async gateway => {
    const { rpc, call, socket } = await connect(gateway)
    try {
      const listing = (await rpc('tools/list')).result.tools.map((tool: { name: string }) => tool.name)
      assert.ok(listing.includes('verify_citation'))
      assert.ok(!listing.includes('list_preferences') && !listing.includes('save_note') && !listing.includes('list_groups'))
      const skill = parse(await call('read_skill', { name: 'close-reading' }))
      assert.ok(skill.body.length > 0)
      parse(await call('read_skill', { name: 'close-reading', reference: '../SOUL.md' }), true)
      assert.equal(parse(await call('get_group_map', { section: 'books' })).items.length, 2)
      assert.deepEqual(parse(await call('find_concept', { query: 'private-card' })), [])
      const submission = { title: '借力', summary: '一条已核验的出处', citationIds: ['help'] }
      assert.match(parse(await call('submit_research_result', submission), true), /先用 verify_citation/)
      parse(await call('verify_citation', { citationId: 'other-book' }), true)
      const verified = parse(await call('verify_citation', { citationId: 'help' }))
      assert.deepEqual(verified.citation, bundle.group.citations.help)
      assert.deepEqual(parse(await call('submit_research_result', submission)), parse(await call('submit_research_result', submission)))
      verify = false
      assert.match(parse(await call('get_group_map', { section: 'books' }), true), /账号/)
      verify = true
      lookup = false
      assert.match(parse(await call('get_group_map', { section: 'books' }), true), /授权/)
      lookup = true
    } finally { socket.destroy() }
  })
  const payload = { requestId: randomUUID(), revision: 0, text: '请查证并保存出处。', selection }
  const response = await post(url, payload)
  if (failure) throw failure
  assert.equal(response.statusCode, 200, response.body)
  const events = response.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as ProjectEvent)
  assert.equal(events.filter(event => event.type === 'result').length, 1)
  assert.deepEqual(events.at(-1), { type: 'done', status: 'completed' })
  const sync = events.find(event => event.type === 'synced')
  assert.ok(sync?.type === 'synced')
  assert.equal(sync.view.current.results?.length, 1)
  assert.doesNotMatch(response.body, /请用短句回答|test-account|native-project/)
  const expired = createConnection(pipe!)
  await new Promise<void>((resolve, reject) => {
    expired.once('error', () => resolve())
    expired.once('connect', () => { expired.destroy(); reject(Error('Turn pipe remained open after completion')) })
  })
  assert.equal((await post(url, payload)).statusCode, 200)
  assert.equal(used, 1)

  run.push(async gateway => {
    const { call, socket } = await connect(gateway)
    try { assert.deepEqual(parse(await call('list_preferences')), { preferences: prefs.text }) }
    finally { socket.destroy() }
  })
  const followup = await post(url, { ...payload, requestId: randomUUID(), revision: sync.view.current.revision,
    text: '使用我授权的偏好。', memoryRevision: memory.revision })
  if (failure) throw failure
  assert.equal(followup.statusCode, 200, followup.body)
  assert.match(followup.body, /"tool":"list_preferences","status":"completed"/)
  assert.doesNotMatch(followup.body, /请用短句回答/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_project_operation WHERE result IS NOT NULL').get()!.n, 1)
})
