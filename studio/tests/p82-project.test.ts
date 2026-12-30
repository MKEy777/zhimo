import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { AgentProblem } from '../server/agent/problem.js'
import { registerCodex } from '../server/agent/provider-routes.js'
import type { AgentHistoryTurn, AgentProvider } from '../server/agent/provider.js'
import { codexTrialModel, type ProjectEvent, type ProjectView } from '../shared/agent-provider.js'

const path = '/api/agent/codex/project'
const selection = { model: codexTrialModel, effort: 'low' }
const session = (view: ProjectView) => path + '/' + view.workspace + '/sessions/' + view.current.id

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'zhimo-p82-test-'))
  const state = { account: 'private-A', conflict: false, missing: false, lostReceipt: false, runs: 0, binds: 0 }
  const threads = new Map<string, AgentHistoryTurn[]>()
  const projects = new Map<string, string>()
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'private-home',
    async discover() {
      return { state: 'ready', accountKey: state.account, version: '0.180.0', models: [] }
    },
    async bindProject(binding) {
      state.binds++
      const id = binding.id ?? 'native:' + binding.key
      projects.set(id, binding.directory)
      return { id, directory: binding.directory, accountKey: binding.accountKey }
    },
    async readHistory(project, id, read) {
      assert.equal(project.accountKey, state.account)
      assert.ok(project.id && projects.has(project.id))
      if (state.missing) throw new AgentProblem(409, '原生会话不可用。')
      return read({ async readPage(_cursor, direction) {
        assert.equal(direction, 'desc')
        return { turns: threads.get(id)!.toReversed() }
      } })
    },
    async open({ project, threadId }) {
      if (state.conflict) throw new AgentProblem(409, '另一端正在使用此会话。')
      assert.equal(project?.accountKey, state.account)
      const native = threadId ?? 'thread:' + randomUUID()
      if (!threadId) threads.set(native, [])
      const turns = threads.get(native)!
      let activeTurnId: string | undefined
      return {
        threadId: native,
        get activeTurnId() { return activeTurnId },
        history: { async readPage() { return { turns: turns.toReversed() } } },
        async send(input, emit) {
          state.runs++
          const id = randomUUID()
          assert.ok(native.startsWith('thread:'))
          turns.push({ id, messages: [{ role: 'user', text: input.text, clientMessageId: input.clientMessageId },
            { role: 'assistant', text: '回答 ' + state.runs }] })
          if (state.lostReceipt) throw Error('raw provider address')
          activeTurnId = id
          emit({ type: 'start', selection })
          emit({ type: 'done', status: 'completed' })
        },
        async steer() {},
        async interrupt() {},
        async close() {},
      }
    },
  }
  let close: (() => Promise<void>) | undefined
  async function start(library = 'library', selected = provider) {
    await close?.()
    const app = Fastify()
    const db = new DatabaseSync(join(root, library + '.sqlite'))
    db.exec('CREATE TABLE IF NOT EXISTS commission(id TEXT PRIMARY KEY, state TEXT)')
    registerCodex(app, db, selected, { root: join(root, 'projects'), groupTitle: id => id === 'sample' ? '劝学与师说' : undefined })
    close = async () => { await app.close(); db.close() }
    return {
      db,
      post: (url: string, payload = {}) => app.inject({ method: 'POST', url, payload }),
    }
  }
  t.after(async () => {
    await close?.()
    assert.equal(root.startsWith(join(await realpath(tmpdir()), 'zhimo-p82-test-')), true)
    await rm(root, { recursive: true, force: true })
  })
  return { start, state, threads, projects, provider }
}

function streamed(body: string) {
  assert.doesNotMatch(body, /native:|thread:|private-|accountKey|raw provider address/)
  return body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as ProjectEvent)
}

test('同一工作区复用项目，双端续写可去重，重启后保留对话与冲突草稿', async t => {
  const { start, state, threads, projects } = await fixture(t)
  let host = await start()
  const initial = (await host.post(path)).json<ProjectView>()
  assert.equal(initial.mode, 'native')
  assert.equal((await host.post(path)).json<ProjectView>().workspace, initial.workspace)
  assert.equal(projects.size, 1)
  const url = session(initial)
  const first = { requestId: randomUUID(), selection, revision: 0, text: '请谈谈善假于物。' }
  const firstResponse = await host.post(url + '/send', first)
  assert.equal(firstResponse.statusCode, 200, firstResponse.body)
  assert.equal(streamed(firstResponse.body).at(-1)?.type, 'done')
  assert.equal(streamed((await host.post(url + '/send', first)).body).at(-1)?.type, 'done')
  assert.equal(state.runs, 1)
  const otherTurn = { id: 'external', messages: [{ role: 'user' as const, text: '从桌面续问。' }] }
  ;[...threads.values()][0].push(otherTurn)
  const draft = { ...first, requestId: randomUUID(), revision: 1, text: '我的下一条。' }
  state.conflict = true
  assert.equal((await host.post(url + '/send', draft)).statusCode, 409)

  host = await start()
  const reopened = (await host.post(path)).json<ProjectView>()
  assert.equal(reopened.current.id, initial.current.id)
  assert.equal(reopened.current.draft, draft.text)
  assert.equal(reopened.current.messages.at(-1)?.text, '从桌面续问。')
  assert.equal(reopened.current.messages.length, 3)
  state.conflict = false
  const next = await host.post(url + '/send', { ...draft, revision: reopened.current.revision })
  assert.equal(streamed(next.body).at(-1)?.type, 'done')
  assert.equal(state.runs, 2)
  state.missing = true
  const unavailable = (await host.post(url + '/sync')).json<ProjectView>()
  assert.match(unavailable.current.warning!, /不可用/)
  assert.equal(unavailable.current.messages.length, 5)
})

test('回执丢失后重开并对账，账号、资料库与会话范围各自隔离', async t => {
  const { start, state, provider, projects } = await fixture(t)
  let host = await start()
  const original = (await host.post(path)).json<ProjectView>()
  const url = session(original)
  const payload = { requestId: randomUUID(), selection, revision: 0, text: '只送达一次。' }
  state.lostReceipt = true
  assert.equal(streamed((await host.post(url + '/send', payload)).body).at(-1)?.type, 'error')
  assert.equal((await host.post(url + '/send', payload)).statusCode, 409)
  host = await start()
  const recovered = (await host.post(url + '/sync')).json<ProjectView>()
  assert.equal(recovered.current.pending, false)
  assert.equal(recovered.current.draft, '')
  assert.equal(recovered.current.completedRequest, payload.requestId)
  assert.equal(recovered.current.messages.length, 2)
  assert.equal(state.runs, 1)

  const setup = path + '/' + original.workspace + '/sessions'
  const commissioned = { kind: 'commission', scope: randomUUID() }
  host.db.prepare('INSERT INTO commission VALUES (?, ?)').run(commissioned.scope, '{"title":"测试委托"}')
  const commissionedId = (await host.post(setup, commissioned)).json<ProjectView>().current.id
  assert.equal((await host.post(setup, commissioned)).json<ProjectView>().current.id, commissionedId)
  const reading = { kind: 'reading', scope: 'sample' }
  const readingOne = (await host.post(setup, reading)).json<ProjectView>().current
  const readingTwo = (await host.post(setup, reading)).json<ProjectView>().current
  assert.notEqual(readingOne.id, readingTwo.id)
  assert.notEqual(readingOne.title, readingTwo.title)
  assert.equal((await host.post(setup, { ...reading, threadId: 'other' })).statusCode, 422)

  state.account = 'private-B'
  assert.equal((await host.post(url + '/sync')).statusCode, 409)
  const otherAccount = (await host.post(path)).json<ProjectView>()
  assert.equal(otherAccount.otherAccount, true)
  assert.deepEqual(otherAccount.current.messages, [])
  state.account = 'private-A'
  host = await start('other-library')
  assert.notEqual((await host.post(path)).json<ProjectView>().workspace, original.workspace)
  host = await start('library', { ...provider, environmentKey: 'another-installation' })
  assert.notEqual((await host.post(path)).json<ProjectView>().workspace, original.workspace)
  assert.equal(projects.size, 4)
})
