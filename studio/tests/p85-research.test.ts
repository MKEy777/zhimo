import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { codexTrialModel, type ProjectView } from '../shared/agent-provider.js'
import type { Commission, CommissionAction } from '../shared/commission.js'
import type { ResearchCoverage } from '../shared/research.js'
import type { AgentProvider } from '../server/agent/provider.js'
import { registerCodexProject } from '../server/agent/project-routes.js'
import { registerCommissions } from '../server/commission/index.js'
import { Store } from '../server/commission/store.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { validateReferences } from '../server/library/index.js'
import { deepReply } from './support/p4-wire.js'

const codex = { model: codexTrialModel, effort: 'low' }
const texts = ['提问之前要先说清楚自己在哪里遇到了困难。', '练习能检验学生在请教之后是否理解了解答。']
const { help, ask } = sampleBundle().group.citations
const basePath = '/api/commissions'

function report(input: Record<string, unknown>) {
  if (input.candidates) return { passages: (input.candidates as { candidate: number; quote: string }[]).slice(0, 1) }
  if (input.rows) return { issues: [] }
  if (input.issues) return { patches: [] }
  if (!input.subject) return {
    title: '提问', question: '怎么提问？',
    books: (input.books as { bookId: string }[]).map(book => ({ bookId: book.bookId, role: '说明提问的条件' })),
    sections: ['辨认问题', '描述困难', '检查理解'].map(title => ({ title, question: '如何' + title + '？' })),
  }
  return { paragraphs: [
    { kind: 'scene', text: '遇到难题，怎样向老师求助？' },
    { kind: 'quote', text: help.quote, refs: ['b1-e1'] },
    { kind: 'source', text: '《劝学》谈到善于借助外物。', refs: ['b1-e1'] },
    { kind: 'quote', text: ask.quote, refs: ['b2-e1'] },
    { kind: 'source', text: '《师说》把解惑列为老师的职责。', refs: ['b2-e1'] },
    { kind: 'example', text: '例如，先把做错的练习指出来。' },
    { kind: 'analysis', text: '两处都说明学习可以借助自身经验之外的帮助。', refs: ['b1-e1', 'b2-e1'] },
  ] }
}

async function fixture(t: TestContext, mode: 'light' | 'deep') {
  const base = await realpath(tmpdir())
  const directory = await mkdtemp(join(base, 'zhimo-codex-study-'))
  const root = join(directory, 'projects')
  const state = { owner: 'owner', missing: false, interrupt: false, interrupted: false,
    beforeReply: undefined as (() => Promise<void>) | undefined,
    calls: 0, first: 0, second: 0, layout: 0, closed: 0 }
  let problem: unknown
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'isolated',
    async discover() { return { state: 'ready', version: 'test', accountKey: state.owner,
      models: [{ id: codex.model, label: 'Luna', isDefault: true, efforts: ['low'], defaultEffort: 'low' }] } },
    async bindProject(binding) { return { ...binding, id: 'test-project' } },
    async readHistory() { assert.fail('委托尚未发送对话，应直接读取本地进度') },
    async open(options) {
      let turn: string | undefined
      return {
        threadId: randomUUID(),
        get activeTurnId() { return turn },
        async verifyOwner() { assert.equal(options.project?.accountKey, state.owner) },
        async send(input, emit) {
          try {
            assert.ok(options.temporary)
            assert.deepEqual(options.selection, codex)
            assert.equal(options.project?.id, 'test-project')
            assert.ok(options.instructions.includes('知墨工作边界'))
            assert.ok(options.gateway?.tools.every(name => !['list_preferences', 'submit_research_result'].includes(name)) ?? true)
            turn = randomUUID()
            emit({ type: 'start', selection: codex })
            const data = JSON.parse(input.text)
            state.calls++
            await state.beforeReply?.()
            if (data.operation === 'layout') {
              state.layout++
              if (state.interrupt) {
                state.interrupt = false
                state.interrupted = true
                emit({ type: 'usage', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3, threadTotal: 3 } })
                return
              }
            }
            let answer = mode === 'deep' ? deepReply(data) : report(data)
            if (data.passages && !data.operation) {
              if (data.passages[0].text === texts[0]) state.first++
              else {
                state.second++
                if (state.missing) answer = { summary: '缺少逐字依据。', claims: [], terms: [] }
              }
            }
            emit({ type: 'message', item: 0, phase: 'progress', text: '不应进入正文。' })
            emit({ type: 'message', item: 1, phase: 'answer', text: JSON.stringify(answer) })
            for (let i = 0; i < 2; i++) emit({ type: 'usage',
              usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, threadTotal: 11 } })
            emit({ type: 'done', status: 'completed' })
          } catch (error) { problem = error; throw error }
        },
        async close() { state.closed++ },
        async steer() { assert.fail() },
        async interrupt() {},
      }
    },
  }
  async function start() {
    const db = new DatabaseSync(join(directory, 'study.sqlite'))
    const store = new Store(db)
    const app = Fastify()
    const reader = registerReader(app, db, store.shelf([]))
    registerCodexProject(app, db, provider, { root })
    app.addHook('onClose', async () => db.close())
    await app.register(registerCommissions, { store, reader, directory, codexHost: { provider, root } })
    await app.ready()
    return { app, db, reader, store }
  }
  let host = await start()
  t.after(async () => {
    await host.app.close()
    assert.ok(dirname(directory) === base && basename(directory).startsWith('zhimo-codex-study-'))
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  })
  const response = await host.app.inject({ method: 'POST', url: basePath, payload: { codex, mode } })
  assert.equal(response.statusCode, 200, response.body)
  const { id } = response.json<Commission>()
  const url = basePath + '/' + id
  const get = async () => (await host.app.inject(url)).json<Commission>()
  const action = async (command: CommissionAction, status = 200, operationId = randomUUID()) => {
    const payload = { ...command, revision: (await get()).revision, operationId }
    const res = await host.app.inject({ method: 'POST', url: url + '/actions', payload })
    assert.equal(res.statusCode, status, res.body)
    return res.json<Commission>()
  }
  const wait = async (status: Commission['status']) => {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const job = await get()
      if (problem) throw problem
      if (job.status === status) return job
      if (!['preparing', 'running'].includes(job.status)) assert.fail(job.status + ': ' + job.error)
      await delay(10)
    }
    assert.fail('Expected ' + status + ' while ' + (await get()).detail + ' after ' + state.calls + ' turns')
  }
  const manuscripts = mode === 'light' ? [['劝学', help.quote], ['师说', ask.quote]]
    : texts.map((body, i) => ['书' + i, body])
  for (const [name, body] of manuscripts) {
    const res = await host.app.inject({ method: 'POST', url: url + '/books', payload: Buffer.from(body), headers: {
      'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name + '.txt'),
    } })
    assert.equal(res.statusCode, 200, res.body)
  }
  await wait('draft')
  await action({ action: 'outline', question: '怎么提问？' })
  const plan = await wait('needs_confirmation')
  assert.deepEqual(plan.codex, codex)
  assert.ok(plan.estimatedTokens && plan.estimatedTokens[0] > 0 && plan.estimatedTokens[1] > plan.estimatedTokens[0])
  assert.equal(plan.tokenEstimateBasis?.usageBeforeResearch, plan.usage)
  assert.equal(state.calls, 1)
  return { plan, action, wait, state, get, id, url, host: () => host, async restart() {
    await host.app.close()
    host = await start()
  } }
}

test('P8.5 无 API 的 Codex 委托核对项目与旧计划，单次确认，报告离线重开', async t => {
  const api = await fixture(t, 'light')
  const { action, plan, state, wait } = api
  const outline = { ...plan.outline!, title: '如何描述问题' }
  const updated = await action({ action: 'updatePlan', outline, outlineVersion: plan.outlineVersion! })
  await action({ action: 'confirm', outlineVersion: plan.outlineVersion! }, 409)
  state.owner = 'other'
  const confirm = { action: 'confirm' as const, outlineVersion: updated.outlineVersion! }
  await action(confirm, 409)
  state.owner = 'owner'
  const op = randomUUID()
  await action(confirm, 200, op)
  await action(confirm, 200, op)
  const done = await wait('published')
  assert.equal(state.calls * 11, done.usage)
  const receipts = api.host().db.prepare('SELECT usage, confirmed, turn_hash FROM research_codex_turn WHERE job=?').all(done.id)
  assert.equal(receipts.length, state.calls)
  assert.ok(receipts.every(row => row.usage === 11 && row.confirmed === 1 && /^[a-f0-9]{64}$/.test(String(row.turn_hash))))
  assert.equal(done.format, 'report')
  assert.equal(done.selection, undefined)
  const cost = state.calls
  await api.restart()
  const bundle = api.host().reader(done.id)!
  validateReferences(bundle)
  assert.equal(bundle.group.title, outline.title)
  assert.equal(bundle.group.chapters.filter(ch => ch.id !== 'sources').length, 3)
  assert.equal(new Set(Object.values(bundle.group.citations).map(cite => cite.bookId)).size, 2)
  assert.equal(state.calls, cost)
  assert.equal(state.calls, state.closed)
  const projectPath = '/api/agent/codex/project'
  const app = api.host().app
  const openProject = async () => {
    const response = await app.inject({ method: 'POST', url: projectPath })
    assert.equal(response.statusCode, 200, response.body)
    return response.json<ProjectView>()
  }
  const view = await openProject()
  const existing = view.sessions.find(session => session.kind === 'commission')
  assert.ok(existing)
  const payload = { kind: 'commission', scope: done.id }
  const session = await app.inject({ method: 'POST', url: projectPath + '/' + view.workspace + '/sessions', payload })
  assert.equal(session.json<ProjectView>().current.id, existing.id)
  assert.equal(session.json<ProjectView>().current.commissionId, done.id)
  state.owner = 'other'
  const other = await openProject()
  assert.equal((await app.inject({ method: 'POST', url: projectPath + '/' + other.workspace + '/sessions', payload })).statusCode, 404)
})

test('P8.5 在途取证被取消后，迟到答复无法写入或上架', async t => {
  const api = await fixture(t, 'light')
  const { plan, state } = api
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  state.beforeReply = () => gate
  try {
    await api.action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
    const deadline = Date.now() + 5000
    while (state.calls < 2 && Date.now() < deadline) await delay(10)
    assert.ok(state.calls > 1)
    await api.action({ action: 'cancel' })
  } finally { release() }
  await api.restart()
  const cancelled = await api.get()
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.usage, plan.usage)
  assert.equal(api.host().reader(plan.id), undefined)
  assert.equal(api.host().db.prepare('SELECT count(*) AS n FROM research_reply WHERE job=?').get(plan.id)?.n, 0)
  assert.equal(state.calls, state.closed)
})

test('P8.6 缺证单书独立重试，编排回执丢失时暂停，重启重用两书检查点', async t => {
  const api = await fixture(t, 'deep')
  const { action, plan, state, wait } = api
  state.missing = true
  await action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const paused = await wait('paused')
  assert.deepEqual(paused.failedBooks, [plan.materials[1].id], paused.error)
  const firstCalls = state.first
  assert.ok(firstCalls > 0)
  await action({ action: 'retryResearchBook', bookId: plan.materials[0].id }, 409)
  state.missing = false
  state.interrupt = true
  await action({ action: 'retryResearchBook', bookId: plan.materials[1].id })
  const interrupted = await wait('paused')
  assert.equal(state.interrupted, true, interrupted.error)
  assert.equal(state.first, firstCalls)
  const secondCalls = state.second
  assert.equal(interrupted.usageIncomplete, true)
  await api.restart()
  assert.equal((await api.get()).status, 'paused')
  await action({ action: 'resume' })
  const done = await wait('published')
  assert.equal(state.first, firstCalls)
  assert.equal(state.second, secondCalls)
  assert.equal(state.layout, 2)
  assert.equal(api.host().db.prepare('SELECT count(*) AS total FROM research_codex_turn WHERE job=? AND confirmed=0').get(done.id)?.total, 1)
  assert.equal(done.usage, (state.calls - 1) * 11 + 3)
  const known = api.host().db.prepare('SELECT SUM(usage) AS tokens FROM research_codex_turn WHERE job=?').get(done.id)
  assert.equal(known?.tokens, done.usage)
  const { app, reader } = api.host()
  const coverage = (await app.inject(api.url + '/coverage')).json<ResearchCoverage>()
  assert.equal(coverage.books.length, 2)
  assert.ok(coverage.books.every(book => book.total === book.read && book.reread > 0 && book.sources?.[0].read === book.read))
  const bundle = reader(done.id)!
  validateReferences(bundle)
  assert.equal(bundle.group.format, 'reader')
  assert.ok(bundle.group.concepts.length > 0)
  const archive = bundle.researchArchive
  assert.ok(bundle.group.hasResearch && archive)
  assert.equal(archive.entries.filter(e => e.kind === 'book').length, 2)
  assert.ok(archive.entries.some(e => e.kind === 'concept' && e.bookIds.length === 2))
  assert.ok(archive.findings.some(f => f.adopted && f.leftRef !== f.rightRef))
  assert.deepEqual(archive.coverage, coverage.distillation)
  assert.equal(archive.coverage.written, 2)
  const tampered = structuredClone(bundle)
  tampered.researchArchive!.findings[0].rightRef = archive.findings[0].leftRef
  assert.throws(() => validateReferences(tampered), /研究资料/)
  await api.restart()
  assert.deepEqual(api.host().reader(done.id)?.researchArchive, archive)
})

test('P8.6 跳过缺证书保留范围与缺口，已读书不重复执行', async t => {
  const { action, plan, wait, host, state } = await fixture(t, 'deep')
  state.missing = true
  await action({ action: 'confirm', outlineVersion: plan.outlineVersion! })
  const paused = await wait('paused')
  const firstCalls = state.first
  await action({ action: 'skipResearchBook', bookId: paused.failedBooks![0] })
  const done = await wait('published')
  assert.equal(state.first, firstCalls)
  assert.ok(done.incomplete && done.gaps?.some(gap => gap.includes('跳过本书')))
  validateReferences(host().reader(done.id)!)
})
