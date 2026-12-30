// With --live, creates a test project in the current Codex account and sends
// one Luna turn. Without it, tests tool transport with no model usage.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Fastify, { type FastifyInstance } from 'fastify'
import { createCodexProvider } from '../../server/agent/codex/index.js'
import { findCodex } from '../../server/agent/codex/discovery.js'
import { connect, type CodexRpc } from '../../server/agent/codex/transport.js'
import { openGateway } from '../../server/agent/mcp/gateway.js'
import { projectTools } from '../../server/agent/mcp/tools.js'
import { projectStore } from '../../server/agent/project-store.js'
import { registerCodex } from '../../server/agent/provider-routes.js'
import { Store } from '../../server/commission/store.js'
import { GroupMapCache } from '../../server/reading-agent/map.js'
import { createReadingSearchEngine } from '../../server/reading-agent/search.js'
import { sampleBundle } from '../../server/sample.js'
import { registerReader } from '../../server/reader.js'
import { registerWorkbench } from '../../server/workbench/index.js'
import { codexTrialModel, type ProjectEvent, type ProjectView } from '../../shared/agent-provider.js'

const selection = { model: codexTrialModel, effort: 'low' }

async function live(app: FastifyInstance, db: DatabaseSync, library: Parameters<typeof projectTools>[0]['library']) {
  const group = library.listGroups!()[0]
  const provider = createCodexProvider()
  new Store(db)
  registerCodex(app, db, provider, {
    root: join(library.dataDir, 'projects'), library,
    groupTitle: id => library.getBundle(id)?.group.title,
  })
  const path = '/api/agent/codex/project'
  const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, payload })
  const opened = await post(path)
  assert.equal(opened.statusCode, 200, opened.json().error)
  const sessions = path + '/' + opened.json<ProjectView>().workspace + '/sessions'
  const selected = await post(sessions, { kind: 'reading', scope: group.id })
  assert.equal(selected.statusCode, 200, selected.json().error)
  const { current } = selected.json<ProjectView>()
  const response = await post(sessions + '/' + current.id + '/send', {
    requestId: randomUUID(), selection, revision: current.revision,
    text: '先用 get_group_map 查看两书，再用 find_source 分别查找《劝学》的“善假于物”和《师说》的“传道受业解惑”。用 verify_citation 逐条核对，最后调用 submit_research_result 提交含这两条经核验引文的小结。收到回执后简答。',
  })
  assert.equal(response.statusCode, 200)
  const events = response.body.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as ProjectEvent)
  const completed = events.flatMap(event => event.type === 'tool' && event.status === 'completed' ? [event.tool] : [])
  console.log(JSON.stringify({ mode: opened.json<ProjectView>().mode, completed,
    errors: events.flatMap(event => event.type === 'error' ? [event.error] : []) }))
  assert.deepEqual(events.at(-1), { type: 'done', status: 'completed' })
  const synced = events.find(event => event.type === 'synced')
  assert.ok(synced?.type === 'synced')
  assert.equal(synced.view.current.pending, false)
  const results = synced.view.current.results ?? []
  if (!results.length) console.log(JSON.stringify({
    activity: events.filter(event => event.type === 'tool'),
    answer: synced.view.current.messages.filter(message => message.role === 'assistant').at(-1)?.text,
  }))
  assert.ok(results.some(result => result.summary && result.citations.some(cite => cite.quote.includes('善假于物'))
    && result.citations.some(cite => cite.quote.includes('解惑'))
    && new Set(result.citations.map(cite => cite.bookId)).size === 2))
  assert.ok(completed.indexOf('get_group_map') < completed.indexOf('find_source') && completed.includes('get_group_map'))
  console.log(JSON.stringify({ selection, modelTurns: 1, submissions: results.length,
    verifiedBooks: [...new Set(results.flatMap(result => result.citations.map(cite => cite.book)))] }))
}

async function main() {
  const base = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(base, 'zhimo-p83-'))
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const bundle = sampleBundle()
  const getBundle = registerReader(app, db, [bundle])
  const workbench = registerWorkbench(app, db, getBundle)
  const searchEngine = createReadingSearchEngine()
  const library = { db, dataDir, getBundle, listGroups: getBundle.listGroups, workbench, searchEngine,
    lookup: () => true, mapCache: new GroupMapCache() }
  if (process.argv.includes('--live')) {
    try { await live(app, db, library) }
    finally {
      await app.close()
      await searchEngine.close()
      db.close()
      assert.ok(dirname(dataDir) === base && basename(dataDir).startsWith('zhimo-p83-'))
      await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
    }
    return
  }
  const store = projectStore(db, 'p83-isolated')
  const workspace = store.reserve(randomUUID())
  const id = store.create(workspace.id, 'reading', bundle.group.id, '公版双书查证')
  const request = randomUUID()
  store.start(id, request, '公版查证')
  const access = projectTools({
    db, request, session: store.session(workspace.id, id),
    library,
    save: (name, result) => store.saveResult(id, request, name, result).result,
  })
  const signal = AbortSignal.timeout(60000)
  const bridge = await openGateway({ tools: access.tools, signal, async check() { access.check() }, report() {} })
  let rpc: CodexRpc
  const provider = createCodexProvider({
    find: findCodex, connect(...args) { return rpc = connect(...args) },
  })
  try {
    const session = await provider.open({ signal, gateway: bridge.gateway,
      selection: { model: codexTrialModel, effort: 'low' }, instructions: '仅核对授权工具。' })
    try {
      async function call(tool: string, args: object, denied = false) {
        const result = await rpc.request('mcpServer/tool/call', {
          threadId: session.threadId, server: bridge.gateway.name, tool, arguments: args,
        })
        const parts = result.content as { text: string }[]
        assert.equal(!!result.isError, denied, tool + ' ' + (result.isError ? parts[0].text : ''))
        return !denied && JSON.parse(parts[0].text)
      }
      const books = await call('get_group_map', { section: 'books' })
      assert.equal(books.items.length, 2)
      const ids: string[] = []
      for (const query of ['善假于物', '传道受业解惑']) {
        const [cite] = await call('find_source', { query })
        const verified = await call('verify_citation', { citationId: cite.citationId })
        const original = bundle.group.citations[cite.citationId]
        assert.deepEqual(verified.citation, original)
        ids.push(cite.citationId)
      }
      await call('verify_citation', { citationId: 'outside' }, true)
      await call('submit_research_result', { title: '待核对', summary: '未核验的引文', citationIds: ['outside'] }, true)
      await call('submit_research_result', { title: '两书原句', summary: '借力和解惑', citationIds: ids })
      assert.equal(store.results(id).length, 1)
      assert.equal(new Set(store.results(id)[0].citations.map(row => row.bookId)).size, 2)
      console.log(JSON.stringify({ tools: access.tools.length, verified: ids, submissions: 1, rejected: 2, modelTurns: 0 }))
    } finally { await session.close() }
  } finally {
    await bridge.close()
    await searchEngine.close()
    await app.close()
    db.close()
    assert.ok(dirname(dataDir) === base && basename(dataDir).startsWith('zhimo-p83-'))
    await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}
await main()
