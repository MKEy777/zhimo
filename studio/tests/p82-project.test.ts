import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { AgentProblem, CodexAccountChanged } from '../server/agent/problem.js'
import { registerCodex } from '../server/agent/provider-routes.js'
import type { AgentHistoryTurn, AgentProvider } from '../server/agent/provider.js'
import { codexAccountChanged, codexTrialModel, type ComputerApproval, type ProjectEvent, type ProjectView } from '../shared/agent-provider.js'

const path = '/api/agent/codex/project'
const selection = { model: codexTrialModel, effort: 'low' }
const session = (view: ProjectView) => path + '/' + view.workspace + '/sessions/' + view.current.id

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'zhimo-p82-test-'))
  const state = { account: 'private-A', conflict: false, missing: false, lostReceipt: false, runs: 0, binds: 0, compactions: 0 }
  const threads = new Map<string, AgentHistoryTurn[]>()
  const projects = new Map<string, string>()
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'private-home',
    async discover() {
      if (!state.account) return { state: 'signed-out', models: [] }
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
        async compact() {
          assert.ok(threadId)
          state.compactions++
          turns.push({ id: 'compact:' + state.compactions, messages: [] })
        },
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
      listen: () => app.listen({ host: '127.0.0.1', port: 0 }),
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
  const replay = streamed((await host.post(url + '/send', first)).body).find(event => event.type === 'synced')
  assert.equal(replay?.requestId, first.requestId)
  assert.equal(replay?.view.current.completedRequest, draft.requestId)
  assert.equal(state.runs, 2)
  state.missing = true
  const unavailable = (await host.post(url + '/sync')).json<ProjectView>()
  assert.match(unavailable.current.warning!, /不可用/)
  assert.equal(unavailable.current.messages.length, 5)
})

test('本机命令审批和模型设置只作用于指定的活动回合', { timeout: 20_000 }, async t => {
  const { start, provider } = await fixture(t)
  let publishApproval!: (approval: ComputerApproval) => void
  let failApproval!: (failure: Error) => void
  const requested = new Promise<ComputerApproval>((resolve, reject) => {
    publishApproval = resolve
    failApproval = reject
  })
  const host = await start('approvals', {
    ...provider,
    async open(input) {
      const live = await provider.open(input)
      assert.equal(input.mode, 'ask')
      assert.ok(input.approve)
      return { ...live,
        get activeTurnId() { return live.activeTurnId },
        async updateSettings(turnId, choice, fast) {
          assert.equal(turnId, live.activeTurnId)
          assert.deepEqual(choice, { model: 'next', effort: 'high' })
          assert.equal(fast, false)
          return true
        },
        async send(message, emit) {
          await live.send(message, event => { if (event.type !== 'done') emit(event) })
          const approval: ComputerApproval = {
            id: randomUUID(), turnId: live.activeTurnId!, kind: 'command', detail: 'echo fixture',
          }
          const decision = input.approve!(approval)
          publishApproval(approval)
          assert.equal(await decision, true)
          emit({ type: 'done', status: 'completed' })
        },
      }
    },
  })
  const opened = (await host.post(path)).json<ProjectView>()
  const url = session(opened)
  const sent = host.post(url + '/send', { requestId: randomUUID(), selection, mode: 'ask', revision: 0, text: '核对回合权限。' })
    .then(response => {
      failApproval(new Error('回合结束前未收到审批。'))
      return response
    })
  const approval = await requested
  const action = { action: 'approval', id: approval.id, turnId: approval.turnId, allow: true }
  assert.equal((await host.post(url + '/control', { ...action, turnId: 'old' })).statusCode, 409)
  assert.equal((await host.post(url + '/control', { ...action, id: randomUUID() })).statusCode, 409)
  const update = { action: 'model', turnId: approval.turnId, selection: { model: 'next', effort: 'high' }, fast: false }
  assert.deepEqual((await host.post(url + '/control', { ...update, turnId: 'old' })).json(), { accepted: false })
  assert.deepEqual((await host.post(url + '/control', update)).json(), { accepted: true })
  assert.equal((await host.post(url + '/control', action)).statusCode, 200)
  const response = await sent
  assert.equal(response.statusCode, 200, response.body)
  const events = streamed(response.body)
  assert.deepEqual(events.find(event => event.type === 'approval'), { type: 'approval', approval })
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal((await host.post(url + '/control', action)).statusCode, 409)
  assert.deepEqual((await host.post(url + '/control', update)).json(), { accepted: false })
})

test('换号只影响后续回合，已发出的回合控制凭证绑定原工作区和进程账号', { timeout: 15_000 }, async t => {
  const { start, state, threads, provider } = await fixture(t)
  let finish = () => {}
  const finished = new Promise<void>(resolve => { finish = resolve })
  const controls: string[] = []
  let processAccount = state.account
  const host = await start('library', {
    ...provider,
    async open(options) {
      const native = await provider.open(options)
      let turn: string | undefined
      return {
        ...native,
        get activeTurnId() { return turn },
        async verifyOwner() {
          if (processAccount !== options.project?.accountKey) throw new CodexAccountChanged()
        },
        async send(input, emit) {
          turn = randomUUID()
          emit({ type: 'start', selection })
          await finished
          threads.get(native.threadId)!.push({ id: turn!, messages: [
            { role: 'user', text: input.text, clientMessageId: input.clientMessageId }, { role: 'assistant', text: '原账号完成' },
          ] })
          turn = undefined
          emit({ type: 'done', status: 'completed' })
        },
        async steer(id, input) { assert.equal(id, turn); controls.push(input.text) },
        async updateSettings(id, choice) { assert.equal(id, turn); controls.push(choice.model); return true },
      }
    },
  })
  const original = (await host.post(path)).json<ProjectView>()
  const url = session(original)
  const response = await fetch((await host.listen()) + url + '/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), text: '正在处理', revision: original.current.revision, selection }),
  })
  assert.equal(response.status, 200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let body = ''
  try {
    let started: Extract<ProjectEvent, { type: 'turn' }> | undefined
    while (!started) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      body += chunk.value
      const boundary = body.lastIndexOf('\n\n')
      if (boundary !== -1) started = streamed(body.slice(0, boundary)).find(event => event.type === 'turn')
    }
    const { turnId, controlKey } = started
    assert.ok(controlKey)
    const steer = { action: 'steer', turnId, text: '补充说明' }
    state.account = 'private-B'
    const next = (await host.post(path)).json<ProjectView>()
    assert.notEqual(next.workspace, original.workspace)
    assert.deepEqual(next.current.messages, [])
    assert.equal((await host.post(url + '/control', steer)).json<{ code: string }>().code, codexAccountChanged)
    assert.equal((await host.post(url + '/control', { ...steer, controlKey: randomUUID() })).statusCode, 409)
    assert.equal((await host.post(path + '/' + next.workspace + '/sessions/' + original.current.id + '/control',
      { ...steer, controlKey })).statusCode, 409)
    assert.equal((await host.post(url + '/control', { ...steer, controlKey, turnId: 'stale' })).statusCode, 409)
    processAccount = state.account
    assert.equal((await host.post(url + '/control', { ...steer, controlKey })).json<{ code: string }>().code, codexAccountChanged)
    assert.deepEqual(controls, [])
    processAccount = 'private-A'
    assert.equal((await host.post(url + '/control', { ...steer, controlKey })).statusCode, 200)
    assert.deepEqual((await host.post(url + '/control', {
      action: 'model', turnId, controlKey, selection: { model: 'next', effort: 'high' }, fast: false,
    })).json(), { accepted: true })
    assert.deepEqual(controls, ['补充说明', 'next'])
    finish()
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      body += chunk.value
    }
    assert.deepEqual(streamed(body).at(-1), { type: 'done', status: 'completed' })
    assert.equal((await host.post(url + '/control', { ...steer, controlKey })).statusCode, 409)
    assert.equal((await host.post(url + '/send', {
      requestId: randomUUID(), text: '原账号待发送', revision: original.current.revision, selection,
    })).json<{ code: string }>().code, codexAccountChanged)
    state.account = ''
    assert.equal((await host.post(url + '/sync')).json<{ code: string }>().code, codexAccountChanged)
    state.account = 'private-A'
    processAccount = 'private-B'
    const ready = (await host.post(url + '/sync')).json<ProjectView>().current
    const request = { requestId: randomUUID(), text: '回合开始前进程换号', revision: ready.revision, selection }
    assert.equal((await host.post(url + '/send', request)).json<{ code: string }>().code, codexAccountChanged)
    assert.equal((await host.post(url + '/sync')).json<ProjectView>().current.pending, false)
  } finally {
    finish()
    await reader.cancel()
  }
})

test('原生压缩只使用现有的项目线程，不添加假对话或阻塞下一轮', async t => {
  const { start, state, threads } = await fixture(t)
  const host = await start()
  const opened = (await host.post(path)).json<ProjectView>()
  const url = session(opened)
  assert.equal((await host.post(url + '/compact', { revision: 0, selection })).statusCode, 409)
  const sent = await host.post(url + '/send', { requestId: randomUUID(), selection, revision: 0, text: '压缩前的消息' })
  const synced = streamed(sent.body).find(event => event.type === 'synced')
  assert.ok(synced)
  const compact = await host.post(url + '/compact', { revision: synced.view.current.revision, selection })
  const compressedRevision = synced.view.current.revision + 1
  assert.deepEqual(compact.json(), { compacted: true, revision: compressedRevision })
  assert.equal(state.compactions, 1)
  assert.equal(state.runs, 1)
  threads.values().next().value!.push({ id: 'external-compact', messages: [] })
  const next = await host.post(url + '/send', { requestId: randomUUID(), selection, revision: compressedRevision, text: '压缩后的消息' })
  const done = streamed(next.body).at(-1)
  assert.equal(done?.type, 'done', JSON.stringify(done))
  const result = (await host.post(url + '/sync')).json<ProjectView>()
  assert.deepEqual(result.current.messages.filter(message => message.role === 'user').map(message => message.text),
    ['压缩前的消息', '压缩后的消息'])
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
