import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { SessionManager, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { obj } from '@earendil-works/pi-schema'
import type { CompositionContext, Outline } from '../shared/commission.js'
import { modelSettings } from '../server/agent/model.js'
import { profileOf } from '../server/commission/model.js'
import { initialWork, Store, type Job } from '../server/commission/store.js'
import { InvalidReply } from '../server/composition/schema.js'
import { UnitExhausted, type ResearchRun, type UnitSpec } from '../server/research/contract.js'
import { readBooks } from '../server/research/reading.js'
import { clearPending, createResearchRun, getCoverage, hasPending, initRuntime, listActivity, listTasks } from '../server/runtime/index.js'
import { takeSlot } from '../server/runtime/requests.js'

type WireMessage = { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }
type Wire = { messages: WireMessage[]; tools?: { function: { name: string } }[]; max_tokens?: number }
type Reply = string | number | { tool: string | string[] } | { partial: string } | { filtered: true }
type Respond = (wire: Wire, count: number) => Reply | Promise<Reply>

function send(res: ServerResponse, reply: Reply, count: number) {
  if (typeof reply === 'number') {
    if (!reply) res.destroy()
    else res.writeHead(reply).end('private fake provider response')
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: object, finish_reason: string | null = null) =>
    res.write('data: ' + JSON.stringify({ id: 'test', model: 'fake', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
  if (typeof reply === 'object' && 'partial' in reply) {
    chunk({ role: 'assistant', content: reply.partial })
    res.end('data: [DONE]\n\n')
    return
  }
  if (typeof reply === 'object' && 'filtered' in reply) {
    chunk({ role: 'assistant' })
    chunk({}, 'content_filter')
  } else if (typeof reply === 'object') {
    const names = Array.isArray(reply.tool) ? reply.tool : [reply.tool]
    chunk({ role: 'assistant', tool_calls: names.map((name, index) => ({ index, id: `call_${count}_${index}`, type: 'function',
      function: { name, arguments: '{}' } })) })
    chunk({}, 'tool_calls')
  } else {
    chunk({ role: 'assistant', content: reply })
    chunk({}, 'stop')
  }
  res.end('data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}\n\ndata: [DONE]\n\n')
}

async function fixture(t: TestContext, respond: Respond) {
  const folder = await mkdtemp(join(tmpdir(), 'zhimo-runtime-'))
  const calls: Wire[] = []
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const wire: Wire = JSON.parse(Buffer.concat(chunks).toString())
      const count = calls.push(wire)
      send(res, await respond(wire, count), count)
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined)
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  function open(path = join(folder, 'test.sqlite3')) {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys=ON')
    const store = new Store(db)
    initRuntime(store)
    return { db, store, settings: modelSettings(db) }
  }
  let connection = open()
  const job = connection.store.create('测试材料', '测试问题')
  const jobId = job.id
  Object.assign(job, { status: 'running', stage: 'evidence', outlineVersion: 'plan-1', mode: 'deep',
    skill: { name: 'deep-distillation', version: 'test-1', description: '', mode: 'deep' } })
  await connection.settings.save({ baseUrl, model: 'fake' })
  const { value, hash } = profileOf(connection.settings)
  job.selection = value
  job.work.profile = hash
  job.work.sourceFingerprint = 'sources-1'
  connection.store.save(job)

  const ctx: CompositionContext = { id: jobId, question: job.question, books: [], sources: [], maxTokens: 2048, maxInputChars: 100_000,
    complete: async () => { throw new Error('运行时不应调用原始 context.complete') }, search: async () => [2] }
  let notifications = 0
  t.after(async () => {
    connection.db.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  return {
    job, ctx, baseUrl, calls, folder, get store() { return connection.store }, get settings() { return connection.settings },
    get notifications() { return notifications },
    run(current = job, signal = new AbortController().signal) {
      return createResearchRun({ store: connection.store, job: current, settings: connection.settings,
        directory: folder, ctx: current.id === ctx.id ? ctx : { ...ctx, id: current.id, question: current.question },
        signal, notify: () => { notifications++ }, instructions: role => `使用测试角色 ${role}` })
    },
    async snapshot() {
      const path = join(folder, 'interrupted.sqlite3')
      await backup(connection.db, path)
      return path
    },
    restart(path?: string) {
      connection.db.close()
      connection = open(path)
      return connection.store.get(jobId)
    },
  }
}

function spec(id: string, changes?: Partial<UnitSpec>): UnitSpec {
  return { id, label: id, role: 'researcher', stage: 'evidence', ...changes }
}

function ask(ctx: CompositionContext, name = '测试请求', tools?: ToolDefinition[]) {
  return ctx.complete('仅处理合成的测试数据。', name, undefined, tools)
}

function promptOf(wire: Wire) {
  const content = wire.messages.find(message => message.role === 'user')?.content
  return typeof content === 'string' ? content : String(Array.isArray(content) ? content[0]?.text ?? '' : '')
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function tool(execute: () => Promise<void> = async () => {}, result = '测试工具结果'): ToolDefinition {
  return { name: 'lookup_test', label: '测试查阅', description: '返回一个合成测试结果。', parameters: obj({}),
    async execute() {
      await execute()
      return { content: [{ type: 'text', text: result }], details: {} }
    } }
}

test('task replay survives process reload and follows inputs, dependencies, plan and work identity', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => '测试回复')
  let run = f.run()
  assert.equal(run.ctx, f.ctx)
  const coverage = { books: [], gaps: ['测试缺口'], incomplete: true }
  const source = spec('source', { input: { a: 1, b: 2 } })
  const dependent = spec('dependent', { stage: 'write', parentId: 'parent', dependsOn: ['source'] })
  const complete = async (ctx: CompositionContext, attempt: number) => ({ content: await ask(ctx), attempt })
  assert.deepEqual(await Promise.all([run.unit(source, complete), run.unit(source, complete)]), [
    { content: '测试回复', attempt: 1 }, { content: '测试回复', attempt: 1 },
  ])
  await run.unit(dependent, complete)
  run.coverage(coverage)
  assert.deepEqual(getCoverage(f.store, f.job), coverage)
  assert.deepEqual([f.job.stage, f.job.completed, f.job.total, f.job.usage], ['write', 2, 2, 20])

  const job = f.restart()
  run = f.run(job)
  await run.unit(spec('source', { input: { b: 2, a: 1 } }), async () => assert.fail('必须重放成功结果'))
  await run.unit(dependent, async () => assert.fail('必须重放匹配的依赖结果'))
  assert.equal(f.calls.length, 2)
  await run.unit(spec('source', { input: { a: 9, b: 2 } }), complete)
  assert.equal((await run.unit(dependent, complete)).attempt, 1)
  assert.equal(f.calls.length, 4)
  assert.equal(listTasks(f.store, job).find(item => item.id === 'dependent')?.parentId, 'parent')
  assert.deepEqual(listTasks(f.store, job).find(item => item.id === 'dependent')?.dependsOn, ['source'])
  assert(f.notifications > 0)
  assert(!JSON.stringify(listActivity(f.store, job)).includes('测试回复'))
  job.outlineVersion = 'plan-2'
  f.store.save(job)
  assert.equal(getCoverage(f.store, job).incomplete, false)
  await f.run(job).unit(source, complete)
  assert.equal(f.calls.length, 5)
  job.work = initialWork()
  f.store.save(job)
  assert.deepEqual(listTasks(f.store, job), [])
  f.store.db.prepare('DELETE FROM commission WHERE id=?').run(job.id)
  for (const table of ['research_unit', 'research_request', 'research_repair', 'research_activity', 'research_coverage', 'research_reply']) {
    assert.equal(f.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0)
  }
})

test('outlining can run before approval while research and a changed profile are fenced', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => '测试大纲')
  f.job.status = 'preparing'
  delete f.job.outlineVersion
  f.store.save(f.job)
  const run = f.run()
  const first = spec('outline-first', { role: 'supervisor', stage: 'outline' })
  await assert.rejects(run.unit(spec('early'), ctx => ask(ctx)), /先确认研究计划/)
  assert.equal(await run.unit(first, ctx => ask(ctx)), '测试大纲')
  f.job.outlineVersion = 'preview-1'
  f.store.save(f.job)
  assert.equal(await run.unit(first, async () => assert.fail('初次拟纲应复用同一个结果')), '测试大纲')
  assert.equal(await run.unit({ ...first, id: 'outline-preview-1' }, ctx => ask(ctx)), '测试大纲')
  await f.settings.save({ baseUrl: f.baseUrl, model: 'other-fake' })
  await assert.rejects(run.unit(first, ctx => ask(ctx)), /模型配置已变更/)
  assert.equal(f.calls.length, 2)
})

test('nested work requests use two network slots and release them before local tools settle', { timeout: 10_000 }, async t => {
  const twoRequests = gate()
  const respondToTools = gate()
  const twoTools = gate()
  const finishTools = gate()
  let toolsRunning = 0
  const f = await fixture(t, async (wire, count) => {
    assert(hasPending(f.store, f.job))
    if (wire.tools?.length && !wire.messages.some(message => message.role === 'tool')) {
      if (count === 2) twoRequests.resolve()
      await respondToTools.promise
      return { tool: 'lookup_test' }
    }
    return '测试回复'
  })
  const lookup = tool(async () => {
    if (++toolsRunning === 2) twoTools.resolve()
    await finishTools.promise
  })
  const run = f.run()
  const parent = run.unit(spec('parent'), async () => {
    const outcomes = await Promise.allSettled(['a', 'b', 'c'].map(id => run.unit(spec(id, { parentId: 'parent' }),
      ctx => ask(ctx, id, id === 'c' ? undefined : [lookup]))))
    return outcomes.map(outcome => {
      if (outcome.status === 'rejected') throw outcome.reason
      return outcome.value
    })
  })
  await twoRequests.promise
  assert.equal(f.calls.length, 2)
  respondToTools.resolve()
  await twoTools.promise
  const outside = await run.unit(spec('outside'), ctx => ask(ctx, 'outside'))
  assert.equal(outside, '测试回复')
  assert.equal(hasPending(f.store, f.job), false)
  finishTools.resolve()
  assert.deepEqual(await parent, ['测试回复', '测试回复', '测试回复'])
  assert.equal(f.calls.length, 6)
  assert.equal(listActivity(f.store, f.job).filter(item => item.kind === 'tool').length, 2)
  assert.equal(f.job.usage, 60)
})

test('independent plans share the next free slot with a long book, even with queued and cancelled chapters', async () => {
  const signal = new AbortController().signal
  const order: string[] = []
  const first = await takeSlot(signal, 'book')
  const second = await takeSlot(signal, 'book')
  const waiting = (owner: string, name: string) => takeSlot(signal, owner).then(release => {
    order.push(name)
    release()
  })
  const stop = new AbortController()
  const cancelled = assert.rejects(takeSlot(stop.signal, 'discarded'), /aborted/)
  const work = Promise.all([waiting('book', '1'), waiting('book', '2'), waiting('plan', '3'),
    waiting('plan', '4'), waiting('another', '5')])
  stop.abort()
  await cancelled
  assert.deepEqual(order, [])
  first()
  first()
  await work
  second()
  assert.deepEqual(order, ['3', '5', '4', '1', '2'])
})

test('invalid replies retry independently with adjusted instructions and explicit resume renews ordinary retries', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => '测试回复')
  const run = f.run()
  const attempts: number[] = []
  const invalid = new InvalidReply('引文位置无效，测试私密提示不应进入日志。')
  const bad = spec('bad')
  const results = await Promise.allSettled([
    run.unit(bad, async (ctx, attempt) => { attempts.push(attempt); await ask(ctx, 'bad'); throw invalid }),
    run.unit(spec('good'), ctx => ask(ctx, 'good')),
  ])
  assert.equal(results[0].status, 'rejected')
  if (results[0].status === 'rejected') assert(results[0].reason instanceof UnitExhausted)
  assert.deepEqual(results[1], { status: 'fulfilled', value: '测试回复' })
  assert.deepEqual(attempts, [1, 2, 3, 4])
  const badCalls = f.calls.filter(wire => wire.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('bad')))
  assert.equal(badCalls.length, 4)
  assert.match(JSON.stringify(badCalls[1]), /逐项对照提供的原文和标识/)
  assert(!JSON.stringify(badCalls).includes('测试私密提示'))
  assert(!JSON.stringify(listActivity(f.store, f.job)).includes('测试私密提示'))
  assert.equal(listTasks(f.store, f.job).find(row => row.id === 'bad')?.status, 'skipped')
  const ordinary = new Error('底层操作错误')
  await assert.rejects(run.unit(spec('fault'), async () => { throw ordinary }), (error: unknown) => error === ordinary)

  const job = f.restart()
  await assert.rejects(f.run(job).unit(bad, async () => assert.fail('重启不得清空自动重试预算')), UnitExhausted)
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(await f.run(job).unit(bad, async (ctx, attempt) => { assert.equal(attempt, 5); return ask(ctx) }), '测试回复')
  assert.equal(await f.run(job).unit(spec('good'), async () => assert.fail('完成的成果需要复用')), '测试回复')
})

test('an unfinished stream remains pending after restart until an explicit revision-checked resume', { timeout: 10_000 }, async t => {
  const f = await fixture(t, (_wire, count) => count === 1 ? { partial: '不完整测试回复' } : '测试回复')
  const unit = spec('unfinished')
  await assert.rejects(f.run().unit(unit, ctx => ask(ctx)))
  assert.equal(hasPending(f.store, f.job), true)
  assert.equal(f.job.usage, 0)
  const job = f.restart()
  await assert.rejects(f.run(job).unit(unit, ctx => ask(ctx)), /没有确认结果/)
  assert.equal(f.calls.length, 1)
  const stale = f.store.get(job.id)
  f.store.save(job)
  assert.throws(() => clearPending(f.store, stale), /任务已更新/)
  assert.equal(hasPending(f.store, job), true)
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(await f.run(job).unit(unit, ctx => ask(ctx)), '测试回复')
  assert.equal(hasPending(f.store, job), false)
  assert.equal(listTasks(f.store, job)[0].attempts, 2)
  assert.equal(job.usage, 10)
})

test('a confirmed response is reused after a restart between confirmation and saving the unit', { timeout: 10_000 }, async t => {
  const f = await fixture(t, wire => `已收到 ${promptOf(wire)}`)
  const abort = new AbortController()
  const run = f.run(f.job, abort.signal)
  const completed = spec('sibling')
  await run.unit(completed, ctx => ask(ctx, '同级'))
  const unit = spec('local-work')
  const received = gate()
  const finish = gate()
  const stopped = assert.rejects(run.unit(unit, async ctx => {
    const reply = await ask(ctx, '已完成的模型请求')
    received.resolve()
    await finish.promise
    return reply
  }), { name: 'AbortError' })
  await received.promise
  let snapshot: string
  try {
    assert.equal(hasPending(f.store, f.job), false)
    assert.equal(listTasks(f.store, f.job).find(row => row.id === unit.id)?.status, 'running')
    assert.equal(f.job.usage, 20)
    snapshot = await f.snapshot()
  } finally {
    abort.abort()
    finish.resolve()
    await stopped
  }

  const job = f.restart(snapshot)
  const restored = f.run(job)
  assert.equal(await restored.unit(completed, async () => assert.fail('已保存的同级无需再运行')), '已收到 同级')
  assert.equal(await restored.unit(unit, (ctx, attempt) => {
    assert.equal(attempt, 1)
    return ask(ctx, '已完成的模型请求')
  }), '已收到 已完成的模型请求')
  assert.equal(f.calls.length, 2)
  assert.equal(job.usage, 20)
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM research_reply').get()?.n, 0)
})

for (const cutoff of ['tool', 'final'] as const) {
  test(`restarting after a paid ${cutoff} response reconstructs Pi's tool context and preserves the repair allowance`,
    { timeout: 10_000 }, async t => {
      const f = await fixture(t, (_wire, count) => count === 1 ? { tool: 'lookup_test' } : '最终修订')
      const abort = new AbortController()
      const arrived = gate()
      const finish = gate()
      const unit = spec('repair', { role: 'repairer', sectionId: 'section', stage: 'verify' })
      const stopped = assert.rejects(f.run(f.job, abort.signal).unit(unit, async ctx => {
        const reply = await ask(ctx, '带工具的请求', [tool(async () => {
          if (cutoff === 'tool') {
            arrived.resolve()
            await finish.promise
          }
        })])
        arrived.resolve()
        await finish.promise
        return reply
      }), { name: 'AbortError' })
      await arrived.promise
      let snapshot: string
      try {
        assert.equal(f.calls.length, cutoff === 'tool' ? 1 : 2)
        assert.equal(hasPending(f.store, f.job), false)
        snapshot = await f.snapshot()
      } finally {
        abort.abort()
        finish.resolve()
        await stopped
      }

      const job = f.restart(snapshot)
      let restoredToolCalls = 0
      const restored = f.run(job)
      assert.equal(await restored.unit(unit, (ctx, attempt) => {
        assert.equal(attempt, 1)
        return ask(ctx, '带工具的请求', [tool(async () => { restoredToolCalls++ })])
      }), '最终修订')
      assert.equal(restoredToolCalls, 1)
      assert.equal(f.calls.length, 2)
      assert.equal(f.calls[1].messages.filter(message => message.role === 'tool').length, 1)
      assert.equal(job.usage, 20)
      await assert.rejects(restored.unit({ ...unit, id: 'repair-again' }, ctx => ask(ctx)), UnitExhausted)
      assert.equal(f.calls.length, 2)
    })
}

test('explicit resume retries an unknown tool follow-up without resending the confirmed tool request',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, (_wire, count) => count === 1 ? { tool: 'lookup_test' } : count === 2 ? 0 : '已完成')
    const unit = spec('disconnected-follow-up')
    await assert.rejects(f.run().unit(unit, ctx => ask(ctx, '补充证据', [tool()])))
    assert.equal(f.calls.length, 2)
    assert.equal(f.job.usage, 10)
    const job = f.restart()
    assert.equal(hasPending(f.store, job), true)
    await assert.rejects(f.run(job).unit(unit, ctx => ask(ctx, '补充证据', [tool()])), /没有确认结果/)
    f.store.save(job, () => clearPending(f.store, job))
    assert.equal(await f.run(job).unit(unit, ctx => ask(ctx, '补充证据', [tool()])), '已完成')
    assert.equal(f.calls.length, 3)
    assert.deepEqual(f.calls[1], f.calls[2])
    assert.equal(job.usage, 20)
  })

test('an interrupted validation reuses the paid answer before charging once for the known invalid retry',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, (_wire, count) => count === 1 ? '坏回复' : '合成结果')
    const abort = new AbortController()
    const received = gate()
    const finish = gate()
    const unit = spec('validate')
    const stopped = assert.rejects(f.run(f.job, abort.signal).unit(unit, async ctx => {
      await ask(ctx)
      received.resolve()
      await finish.promise
      abort.signal.throwIfAborted()
      throw new InvalidReply('结构不符。')
    }), { name: 'AbortError' })
    await received.promise
    let snapshot: string
    try {
      snapshot = await f.snapshot()
    } finally {
      abort.abort()
      finish.resolve()
      await stopped
    }
    const job = f.restart(snapshot)
    const attempts: number[] = []
    assert.equal(await f.run(job).unit(unit, async (ctx, attempt) => {
      attempts.push(attempt)
      const reply = await ask(ctx)
      if (reply === '坏回复') throw new InvalidReply('结构不符。')
      return reply
    }), '合成结果')
    assert.deepEqual(attempts, [1, 2])
    assert.match(JSON.stringify(f.calls[1].messages), /上一答复未通过校验/)
    assert.equal(f.calls.length, 2)
    assert.equal(job.usage, 20)
    assert.equal(hasPending(f.store, job), false)
  })

test('a changed request cannot consume a saved response or reach the provider until an explicit resume',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, wire => `结果 ${promptOf(wire)}`)
    const unit = spec('paid')
    await assert.rejects(f.run().unit(unit, async ctx => {
      await ask(ctx, '最初请求')
      throw new Error('收到回复后的本地检查失败')
    }), /本地检查失败/)
    const job = f.restart()
    await assert.rejects(f.run(job).unit(unit, ctx => ask(ctx, '已经变化的请求')), /没有确认结果/)
    assert.equal(hasPending(f.store, job), true)
    assert.equal(f.calls.length, 1)
    assert.equal(job.usage, 10)
    f.store.save(job, () => clearPending(f.store, job))
    assert.equal(await f.run(job).unit(unit, ctx => ask(ctx, '已经变化的请求')), '结果 已经变化的请求')
    assert.equal(f.calls.length, 2)
  })

test('when only a saved follow-up cannot be reused, explicit resume still replays its confirmed tool prefix',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, (_wire, count) => count === 1 ? { tool: 'lookup_test' } : '最终答复')
    const unit = spec('changed-tool-result')
    await assert.rejects(f.run().unit(unit, async ctx => {
      await ask(ctx, '原始问题', [tool()])
      throw new Error('本地故障')
    }), /本地故障/)
    const job = f.restart()
    const changedTool = tool(undefined, '工具结果已更新')
    await assert.rejects(f.run(job).unit(unit, ctx => ask(ctx, '原始问题', [changedTool])), /没有确认结果/)
    assert.equal(f.calls.length, 2)
    f.store.save(job, () => clearPending(f.store, job))
    assert.equal(await f.run(job).unit(unit, ctx => ask(ctx, '原始问题', [changedTool])), '最终答复')
    assert.equal(f.calls.length, 3)
    assert.match(JSON.stringify(f.calls[2].messages), /工具结果已更新/)
    assert.equal(job.usage, 30)
  })

test('a definite provider rejection stays eligible for explicit retry after a restart', { timeout: 10_000 }, async t => {
  const f = await fixture(t, (_wire, count) => count === 1 ? { filtered: true } : '最终答复')
  const unit = spec('filtered')
  await assert.rejects(f.run().unit(unit, ctx => ask(ctx)))
  const job = f.restart()
  assert.equal(hasPending(f.store, job), false)
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(await f.run(job).unit(unit, ctx => ask(ctx)), '最终答复')
  assert.equal(f.calls.length, 2)
})

test('a restart after a filtered reply never silently resends the rejected request', { timeout: 10_000 }, async t => {
  const f = await fixture(t, (_wire, count) => count === 1 ? { filtered: true } : '用户已重试')
  const unit = spec('before-pause')
  let path = ''
  await assert.rejects(f.run().unit(unit, async ctx => {
    try { return await ask(ctx) }
    finally { path = await f.snapshot() }
  }))
  assert.ok(path)
  const job = f.restart(path)
  assert.equal(listTasks(f.store, job)[0].status, 'running')
  const usage = job.usage
  await assert.rejects(f.run(job).unit(unit, ctx => ask(ctx)), /没有确认结果/)
  assert.equal(f.calls.length, 1)
  assert.equal(job.usage, usage)
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(await f.run(job).unit(unit, ctx => ask(ctx)), '用户已重试')
  assert.equal(f.calls.length, 2)
  assert.equal(job.usage, usage + 10)
})

test('migration fences already billed unfinished legacy units and keeps finished or rejected legacy checkpoints',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, () => '合成结果')
    const complete = spec('completed')
    const failed = spec('incomplete')
    const invalid = spec('invalid')
    await f.run().unit(complete, ctx => ask(ctx))
    await assert.rejects(f.run().unit(failed, async ctx => {
      await ask(ctx)
      throw new Error('本地失败')
    }), /本地失败/)
    await assert.rejects(f.run().unit(invalid, async ctx => {
      await ask(ctx)
      throw new InvalidReply('无效结构')
    }), UnitExhausted)
    f.store.db.exec('DROP TABLE research_reply')
    const job = f.restart()
    assert.deepEqual(f.store.db.prepare('SELECT unit, unknown FROM research_request').all().map(row => [row.unit, row.unknown]),
      [['incomplete', 1]])
    assert.equal(await f.run(job).unit(complete, async () => assert.fail('旧完成结果仍应复用')), '合成结果')
    await assert.rejects(f.run(job).unit(failed, ctx => ask(ctx)), /没有确认结果/)
    assert.equal(f.calls.length, 6)
    f.store.save(job, () => clearPending(f.store, job))
    assert.equal(await f.run(job).unit(failed, ctx => ask(ctx)), '合成结果')
    assert.equal(f.calls.length, 7)
  })

test('pending markers from the earlier SQLite schema are unknown after migration', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => '合成回复')
  f.store.db.exec('ALTER TABLE research_request DROP COLUMN unknown')
  f.store.db.prepare('INSERT INTO research_request VALUES (?, ?, ?, ?)').run(f.job.id, f.job.work.taskId, 'legacy', 'old-request')
  const job = f.restart()
  assert.equal(f.store.db.prepare('SELECT unknown FROM research_request').get()?.unknown, 1)
  await assert.rejects(f.run(job).unit(spec('different'), ctx => ask(ctx)), /没有确认结果/)
  assert.equal(f.calls.length, 0)
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(await f.run(job).unit(spec('legacy'), ctx => ask(ctx)), '合成回复')
})

for (const unknown of [0, { partial: '没有结束标记的合成回复' }]) {
  test(`unknown ${unknown === 0 ? 'connection' : 'stream'} freezes queued requests and tool follow-ups, while a sent sibling completes`,
    { timeout: 10_000 }, async t => {
      const toolStarted = gate()
      const releaseTool = gate()
      const badStarted = gate()
      const breakReply = gate()
      const goodStarted = gate()
      const releaseGood = gate()
      const attemptsReady = gate()
      let queued = 0
      const f = await fixture(t, async (wire, count) => {
        const prompt = promptOf(wire)
        if (count === 1) return { tool: 'lookup_test' }
        if (prompt === 'bad' && count === 2) {
          badStarted.resolve()
          await breakReply.promise
          return unknown
        }
        if (prompt === 'good') {
          goodStarted.resolve()
          await releaseGood.promise
        }
        return '合成结果'
      })
      const run = f.run()
      try {
        const lookup = assert.rejects(run.unit(spec('lookup'), ctx => ask(ctx, 'lookup', [tool(async () => {
          toolStarted.resolve()
          await releaseTool.promise
        })])), /没有确认结果/)
        await toolStarted.promise
        const bad = assert.rejects(run.unit(spec('bad'), ctx => ask(ctx, 'bad')))
        await badStarted.promise
        const good = run.unit(spec('good'), ctx => ask(ctx, 'good'))
        void good.catch(() => {})
        await goodStarted.promise
        const siblings = Promise.allSettled(Array.from({ length: 6 }, (_, i) => run.unit(spec(`waiting-${i}`), ctx => {
          if (++queued === 6) attemptsReady.resolve()
          return ask(ctx, `waiting-${i}`)
        })))
        await attemptsReady.promise
        breakReply.resolve()
        await bad
        releaseTool.resolve()
        await lookup
        assert((await siblings).every(result => result.status === 'rejected' && /没有确认结果/.test(String(result.reason))))
        assert.equal(f.calls.length, 3)
        assert.deepEqual(f.store.db.prepare('SELECT unit, unknown FROM research_request ORDER BY unit').all()
          .map(row => [row.unit, row.unknown]), [['bad', 1], ['good', 0]])
        assert.equal(listTasks(f.store, f.job).find(row => row.id === 'good')?.status, 'running')
        const other = f.store.create('独立委托的合成材料', '独立问题')
        Object.assign(other, { status: 'running', outlineVersion: 'independent-plan', selection: f.job.selection })
        other.work.profile = f.job.work.profile
        f.store.save(other)
        assert.equal(await f.run(other).unit(spec('independent'), ctx => ask(ctx, 'independent')), '合成结果')

        releaseGood.resolve()
        assert.equal(await good, '合成结果')
        assert.equal(f.job.usage, 20)
        const job = f.restart()
        const restarted = f.run(job)
        assert.equal(await restarted.unit(spec('good'), async () => assert.fail('已成功的兄弟应复用')), '合成结果')
        await assert.rejects(restarted.unit(spec('different'), ctx => ask(ctx)), /没有确认结果/)
        assert.equal(f.calls.length, 4)
        f.store.save(job, () => clearPending(f.store, job))
        assert.equal(await f.run(job).unit(spec('bad'), ctx => ask(ctx, 'bad')), '合成结果')
        assert.equal(f.calls.length, 5)
        assert.equal(hasPending(f.store, job), false)
      } finally {
        breakReply.resolve()
        releaseGood.resolve()
        releaseTool.resolve()
      }
    })
}

test('a failed response checkpoint freezes before its network slot can be reused', { timeout: 10_000 }, async t => {
  const entered = gate()
  const finishFirst = gate()
  const finishSecond = gate()
  const waiting = gate()
  const f = await fixture(t, async (_wire, count) => {
    if (count === 2) entered.resolve()
    await (count === 1 ? finishFirst.promise : finishSecond.promise)
    return '合成结果'
  })
  const save = f.store.save.bind(f.store)
  let failed = false
  t.mock.method(f.store, 'save', (job: Job, changes?: () => void) => {
    if (job.usage > 0 && !failed) {
      failed = true
      throw new Error('合成数据库写入错误')
    }
    save(job, changes)
  })
  const run = f.run()
  try {
    const first = assert.rejects(run.unit(spec('first'), ctx => ask(ctx, 'first')))
    const second = run.unit(spec('second'), ctx => ask(ctx, 'second'))
    void second.catch(() => {})
    await entered.promise
    const third = assert.rejects(run.unit(spec('third'), ctx => {
      waiting.resolve()
      return ask(ctx, 'third')
    }), /没有确认结果/)
    await waiting.promise
    finishFirst.resolve()
    await Promise.all([first, third])
    assert.equal(f.calls.length, 2)
    assert.equal(f.store.db.prepare('SELECT unknown FROM research_request WHERE unit=?').get('first')?.unknown, 1)
    finishSecond.resolve()
    assert.equal(await second, '合成结果')
    assert.equal(f.job.usage, 10)
  } finally {
    finishFirst.resolve()
    finishSecond.resolve()
  }
})

test('explicit resume reopens ancestors of an exhausted grandchild, and keeps successful leaves and completed repairs',
  { timeout: 10_000 }, async t => {
    let recoverEvidence = false
    const f = await fixture(t, wire => promptOf(wire) === 'gap' && !recoverEvidence ? '缺口' : '证据')
    const root = spec('book', { role: 'supervisor' })
    const group = spec('group', { role: 'supervisor', parentId: root.id })
    const gap = spec('gap', { parentId: group.id })
    const success = spec('success', { parentId: group.id })
    const repair = spec('repair', { parentId: group.id, role: 'repairer', sectionId: 'section' })
    const pipeline = (run: ResearchRun) => run.unit(root, async () => run.unit(group, async () => {
      const good = await run.unit(success, ctx => ask(ctx, 'success'))
      const repaired = await run.unit(repair, ctx => ask(ctx, 'repair'))
      try {
        const evidence = await run.unit(gap, async ctx => {
          const answer = await ask(ctx, 'gap')
          if (answer === '缺口') throw new InvalidReply('缺少可定位的出处。')
          return answer
        })
        return { evidence, good, repaired }
      } catch (error) {
        if (!(error instanceof UnitExhausted)) throw error
        return { evidence: '', good, repaired }
      }
    }))
    assert.equal((await pipeline(f.run())).evidence, '')
    assert.equal(f.calls.length, 6)
    const job = f.restart()
    recoverEvidence = true
    assert.equal((await pipeline(f.run(job))).evidence, '')
    assert.equal(f.calls.length, 6)
    job.status = 'paused'
    f.store.save(job)
    job.status = 'running'
    f.store.save(job, () => clearPending(f.store, job))

    assert.equal((await pipeline(f.run(job))).evidence, '证据')
    assert.equal(f.calls.length, 7)
    const tasks = new Map(listTasks(f.store, job).map(task => [task.id, task]))
    assert.deepEqual(['book', 'group', 'gap', 'success', 'repair'].map(id => tasks.get(id)?.attempts), [2, 2, 5, 1, 1])
    await f.run(job).unit({ ...repair, id: 'repair-second' }, ctx => ask(ctx, 'repair-second'))
    await assert.rejects(f.run(job).unit({ ...repair, id: 'repair-third' }, ctx => ask(ctx, 'repair-third')), UnitExhausted)
    assert.equal(f.calls.length, 8)
  })

test('a restart reopens known failed descendants covered by a sealed aggregate without resetting prior attempts',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, () => '合成回复')
    const parent = spec('parent', { role: 'supervisor' })
    const child = spec('child', { parentId: parent.id })
    const sibling = spec('sibling', { parentId: parent.id })
    const run = f.run()
    await run.unit(parent, async () => {
      const results = await Promise.allSettled([
        run.unit(child, async () => { throw new Error('合成读取错误') }),
        run.unit(sibling, ctx => ask(ctx, 'sibling')),
      ])
      assert.equal(results[0].status, 'rejected')
      return { gap: true }
    })
    const job = f.restart()
    const restarted = f.run(job)
    const output = await restarted.unit(parent, async () => {
      assert.equal(await restarted.unit(sibling, async () => assert.fail('成功的叶节点应复用')), '合成回复')
      return restarted.unit(child, async (ctx, attempt) => {
        assert.equal(attempt, 2)
        return ask(ctx, 'child')
      })
    })
    assert.equal(output, '合成回复')
    assert.deepEqual(f.calls.map(promptOf), ['sibling', 'child'])
  })

test('resuming an all-empty deep reading retries cached evidence windows and produces a verified book pack',
  { timeout: 10_000 }, async t => {
    const quote = '低温窗面会凝结水汽。'
    let canFindEvidence = false
    const f = await fixture(t, wire => {
      const payload = JSON.parse(promptOf(wire))
      if (payload.evidence) return JSON.stringify({ thesis: quote, overview: '观察窗面的温度与水汽。',
        argumentSpine: ['把凝结与低温联系起来'], notes: Array.from({ length: 6 }, () => ({ text: quote, refs: ['r1'] })) })
      if (payload.rows) return JSON.stringify({ summary: quote, refs: ['r1'] })
      return JSON.stringify({ summary: '描述窗面实验。', claims: canFindEvidence ? [{ topic: '凝结', proposition: quote,
        argument: '窗面温度下降时出现水珠。', voice: 'author', anchors: [{ sourceId: 'source', block: 0, quote }], core: true }] : [] })
    })
    const book = { id: 'source', title: '合成书稿', author: '测试作者' }
    f.ctx.books = [book]
    f.ctx.sources = [{ id: book.id, bookId: book.id, title: book.title,
      blocks: [{ text: `${quote} 实验模拟了雨后空气和冷玻璃的接触。` }] }]
    const outline: Outline = { title: '观察记录', question: f.ctx.question, books: [{ bookId: book.id, role: '解释条件' }],
      sections: [{ title: '凝结', question: '窗上何时形成水珠？' }] }
    assert.deepEqual((await readBooks(f.run(), outline)).packs, [])
    assert.equal(listTasks(f.store, f.job).find(row => row.id === 'read-book-source')?.status, 'completed')
    assert(listTasks(f.store, f.job).some(row => row.role === 'researcher' && row.status === 'completed'))
    const calls = f.calls.length
    f.job.status = 'paused'
    f.store.save(f.job)
    const job = f.restart()
    canFindEvidence = true
    job.status = 'running'
    f.store.save(job, () => clearPending(f.store, job))
    const result = await readBooks(f.run(job), outline)
    assert.equal(result.packs.length, 1)
    assert(result.packs[0].citations.some(citation => citation.quote === quote && citation.sourceId === 'source'))
    assert(f.calls.length > calls)
    assert.equal(listTasks(f.store, job).find(row => row.id === 'read-book-source')?.attempts, 2)
  })

test('a single request timeout leaves its result unknown with no automatic retry', { timeout: 10_000 }, async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 180_000 ? 500 : ms))
  const entered = gate()
  const release = gate()
  const f = await fixture(t, async () => {
    entered.resolve()
    await release.promise
    return '迟到的测试回复'
  })
  try {
    const failure = assert.rejects(f.run().unit(spec('timeout'), ctx => ask(ctx)))
    await entered.promise
    await failure
    assert(hasPending(f.store, f.job))
    assert.equal(f.calls.length, 1)
    assert.equal(f.job.usage, 0)
  } finally {
    release.resolve()
  }
})

test('transient HTTP errors retry the same tool follow-up and stop after three round attempts', { timeout: 10_000 }, async t => {
  const f = await fixture(t, (_wire, count) => {
    if (count === 1) return { tool: 'lookup_test' }
    if (count === 2) return 429
    if (count === 4) return '测试回复'
    return 503
  })
  const run = f.run()
  assert.equal(await run.unit(spec('known'), ctx => ask(ctx, '测试', [tool()])), '测试回复')
  assert.equal(f.calls.length, 4)
  assert.deepEqual(f.calls[1], f.calls[2])
  assert.deepEqual(f.calls[2], f.calls[3])
  assert.equal(f.calls[3].messages.filter(message => message.role === 'tool').length, 1)
  assert.equal(f.job.usage, 20)
  await assert.rejects(run.unit(spec('unavailable'), ctx => ask(ctx)), /暂时不可用/)
  assert.equal(f.calls.length, 7)
  assert.equal(hasPending(f.store, f.job), false)
})

test('a light Pi session stops tool follow-ups at eight rounds and honors the chosen output limit', { timeout: 10_000 }, async t => {
  const f = await fixture(t, wire => wire.tools?.length ? { tool: 'lookup_test' } : '测试回复')
  const profile = await f.settings.saveProfile({ baseUrl: f.baseUrl, model: 'fake', name: '测试档', contextWindow: 200_000,
    maxTokens: 4096, levels: {}, defaultThinking: 'off', supportsImages: false, makeDefault: true })
  assert(profile)
  const selected = profileOf(f.settings)
  f.job.selection = selected.value
  f.job.work.profile = selected.hash
  f.job.mode = 'light'
  f.job.skill = { name: 'light-research', version: 'test-1', description: '', mode: 'light' }
  f.store.save(f.job)
  const run = f.run()
  let lookups = 0
  assert.equal(await run.unit(spec('tools'), ctx => {
    assert.equal(ctx.maxTokens, 4096)
    assert(ctx.maxInputChars < run.ctx.maxInputChars)
    return ask(ctx, '测试工具范围', [tool(async () => { lookups++ })])
  }), '测试回复')
  assert.equal(lookups, 8)
  assert.equal(f.calls.length, 9)
  assert(f.calls.every(wire => wire.max_tokens === 4096))
  for (const wire of f.calls.slice(0, 8)) assert.deepEqual(wire.tools?.map(value => value.function.name), ['lookup_test'])
  assert(!f.calls[8].tools?.length)
  assert.equal(f.job.usage, 90)
  await run.unit(spec('limited', { toolRounds: 2 }), async ctx => {
    await ask(ctx, '按本节限额查工具', [tool()])
    return ask(ctx, '只使用已有材料', [tool()])
  })
  assert.deepEqual(f.calls.slice(9).map(wire => Boolean(wire.tools?.length)), [true, true, false, false])
  await assert.rejects(run.unit(spec('invalid', { toolRounds: -1 }), ctx => ask(ctx)), /非负整数/)
})

test('deep rereading spends at most two tool rounds per attempt, with parallel calls and a fresh budget after validation retry',
  { timeout: 10_000 }, async t => {
    const f = await fixture(t, wire => {
      const followUps = wire.messages.filter(message => message.role === 'tool').length
      if (wire.tools?.length && (promptOf(wire) !== 'one-round' || !followUps)) return { tool: ['lookup_test', 'lookup_test'] }
      return '合成回复'
    })
    let lookups = 0
    const tools = [tool(async () => { lookups++ })]
    const run = f.run()
    assert.equal(await run.unit(spec('reread', { role: 'rereader' }), async (ctx, attempt) => {
      if (attempt === 1) {
        await ask(ctx, 'one-round', tools)
        await ask(ctx, 'two-round', tools)
        throw new InvalidReply('重新核对合成出处。')
      }
      return ask(ctx, 'retry', tools)
    }), '合成回复')
    assert.deepEqual(f.calls.map(wire => Boolean(wire.tools?.length)), [true, true, true, false, true, true, false])
    assert.deepEqual(f.calls.map(wire => /本轮查阅已关闭/.test(String(wire.messages.at(-1)?.content))),
      [false, false, false, true, false, false, true])
    assert.equal(lookups, 8)
    assert.match(JSON.stringify(f.calls[0].messages), /最多可查阅2轮工具/)
    assert.match(JSON.stringify(f.calls[2].messages), /最多可查阅1轮工具/)
  })

test('the final repair request asks for JSON after the real tool result without opening a third request',
  { timeout: 10_000 }, async t => {
    const result = { edits: [{ target: 'p1', text: '合成修订结果' }] }
    const f = await fixture(t, wire => {
      // Mimic a model that repeats its previous tool call until prompted to conclude.
      const last = wire.messages.at(-1)
      if (last?.role === 'user' && /本轮查阅已关闭.*完整 JSON.*工具调用/.test(String(last.content))) return JSON.stringify(result)
      return { tool: 'check_paragraph' }
    })
    await f.settings.save({ baseUrl: f.baseUrl, model: 'qwen3.8-flash' })
    const { hash, value } = profileOf(f.settings)
    f.job.selection = value
    f.job.work.profile = hash
    f.store.save(f.job)
    let toolCalls = 0
    const check = { ...tool(async () => { toolCalls++ }), name: 'check_paragraph' }
    const repair = spec('repair', { role: 'repairer', stage: 'verify', sectionId: 'p1' })
    const run = f.run()
    const appendMessage = t.mock.method(SessionManager.prototype, 'appendMessage')
    assert.deepEqual(await run.unit(repair, async ctx => JSON.parse(await ask(ctx, '请输出完整的修订 JSON。', [check]))), result)
    const [first, final] = f.calls
    assert.equal(f.calls.length, 2)
    assert.equal(toolCalls, 1)
    assert.deepEqual(first.tools?.map(entry => entry.function.name), ['check_paragraph'])
    assert.match(JSON.stringify(first.messages), /最多可查阅1轮工具/)
    assert.doesNotMatch(JSON.stringify(first.messages), /本轮查阅已关闭/)
    assert(!final.tools?.length)
    assert.deepEqual(final.messages.filter(message => message.role === 'system'), first.messages.filter(message => message.role === 'system'))
    assert.equal(promptOf(final), promptOf(first))
    const originalCall = final.messages.find(message => message.role === 'assistant')?.tool_calls?.[0]
    assert(originalCall?.id)
    const toolResult = final.messages.at(-2)
    assert.equal(toolResult?.role, 'tool')
    assert.equal(toolResult.tool_call_id, originalCall.id)
    assert.match(JSON.stringify(toolResult?.content), /测试工具结果/)
    const history = appendMessage.mock.calls.map(call => call.arguments[0])
    assert(history.some(message => message.role === 'toolResult' && message.toolCallId === originalCall.id))
    assert.doesNotMatch(JSON.stringify(history), /本轮查阅已关闭/)
    assert.equal(f.job.usage, 20)
    await assert.rejects(run.unit({ ...repair, id: 'second-repair' }, ctx => ask(ctx)), UnitExhausted)
    assert.equal(f.calls.length, 2)
  })

test('repair credits include tool follow-ups and remain spent after clearing an unknown outcome', { timeout: 10_000 }, async t => {
  const f = await fixture(t, (_wire, count) => count === 1 ? { tool: 'lookup_test' } : count === 2 ? 0 : '测试回复')
  const repair = (id: string, sectionId: string) => spec(id, { role: 'repairer', stage: 'verify', sectionId })
  await assert.rejects(f.run().unit(repair('first', 'sec-1'), ctx => ask(ctx, '修订', [tool()])))
  assert.equal(hasPending(f.store, f.job), true)
  assert.equal(f.calls.length, 2)
  assert(!f.calls[1].tools?.length)
  const job = f.restart()
  f.store.save(job, () => clearPending(f.store, job))
  assert.equal(hasPending(f.store, job), false)
  for (const id of ['first', 'second']) await assert.rejects(f.run(job).unit(repair(id, 'sec-1'), ctx => ask(ctx)), UnitExhausted)
  assert.equal(hasPending(f.store, job), false)
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM research_reply').get()?.n, 0)
  assert.equal(f.calls.length, 2)
  assert.equal(await f.run(job).unit(repair('other', 'sec-2'), ctx => ask(ctx)), '测试回复')
  assert.equal(f.calls.length, 3)
})

test('external cancellation fences a delayed result and prevents a queued request from reaching Pi', { timeout: 10_000 }, async t => {
  const entered = gate()
  const released = gate()
  const f = await fixture(t, async (_wire, count) => {
    if (count === 2) entered.resolve()
    await released.promise
    return '测试回复'
  })
  const abort = new AbortController()
  const run = f.run(f.job, abort.signal)
  const tasks = Promise.allSettled(['a', 'b', 'c'].map(id => run.unit(spec(id), ctx => ask(ctx))))
  await entered.promise
  const latest = f.store.get(f.job.id)
  latest.status = 'cancelled'
  latest.detail = '用户取消'
  f.store.save(latest)
  abort.abort()
  released.resolve()
  assert((await tasks).every(result => result.status === 'rejected'))
  assert.equal(f.calls.length, 2)
  const saved = f.store.get(f.job.id)
  assert.equal(saved.status, 'cancelled')
  assert.equal(saved.detail, '用户取消')
  assert.equal(saved.revision, latest.revision)
  clearPending(f.store, saved)
  assert.equal(f.store.get(saved.id).revision, latest.revision)
  assert(listTasks(f.store, saved).every(item => item.status === 'cancelled'))
})

test('resume cleanup preserves the revision and stored tasks of a published commission', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => 0)
  await assert.rejects(f.run().unit(spec('unknown'), ctx => ask(ctx)))
  f.job.status = 'published'
  f.store.save(f.job)
  const before = listTasks(f.store, f.job)
  const revision = f.job.revision
  clearPending(f.store, f.job)
  await assert.rejects(f.run().unit(spec('new'), ctx => ask(ctx)), /任务已更新/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.store.get(f.job.id).revision, revision)
  assert.deepEqual(listTasks(f.store, f.job), before)
  assert.equal(hasPending(f.store, f.job), true)
})

test('P9.10 模型接到请求后强制终止研究进程，连续重开只在明确恢复后重试一次',
  { timeout: 30_000 }, async t => {
    const received = gate()
    const release = gate()
    const f = await fixture(t, async (_, n) => {
      if (n === 2) {
        received.resolve()
        await release.promise
      }
      return '已回答' + n
    })
    const completed = spec('saved')
    const pending = spec('in-flight')
    const execute = (ctx: CompositionContext) => ask(ctx)
    assert.equal(await f.run().unit(completed, execute), '已回答1')
    const helper = fileURLToPath(new URL('./support/in-flight.ts', import.meta.url))
    const child = spawn(process.execPath, ['--import', 'tsx', helper, f.folder, f.job.id], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 20_000,
    })
    let errors = ''
    child.stderr.on('data', chunk => { errors += chunk })
    const closed = once(child, 'close')
    try {
      await Promise.race([received.promise, closed.then(() => assert.fail('子进程提前退出 ' + errors))])
    } finally {
      child.kill('SIGKILL')
      release.resolve()
      await closed
    }
    for (let n = 0; n < 3; n++) {
      const job = f.restart()
      assert.ok(hasPending(f.store, job))
      await assert.rejects(f.run(job).unit(pending, execute), /没有确认结果/)
      assert.equal(job.usage, 10)
      assert.equal(f.calls.length, 2)
    }
    const job = f.restart()
    f.store.save(job, () => clearPending(f.store, job))
    const run = f.run(job)
    assert.equal(await run.unit(completed, execute), '已回答1')
    assert.equal(await run.unit(pending, execute), '已回答3')
    assert.equal(await f.run(f.restart()).unit(pending, execute), '已回答3')
    assert.equal(f.calls.length, 3)
    assert.equal(job.usage, 20)
  })

test('P9.10 限流、服务不可用、格式错误、响应截断连续出现，按请求区分重试和暂停',
  { timeout: 30_000 }, async t => {
    const replies: Reply[] = [429, 503, '格式错误', { partial: '只收到一半' }, '完整答复']
    const f = await fixture(t, (_, n) => replies[n - 1] ?? '意外重发')
    const task = spec('mixed-faults')
    const execute = async (ctx: CompositionContext) => {
      const text = await ask(ctx)
      if (text !== '完整答复') throw new InvalidReply('结构不完整')
      return text
    }
    await assert.rejects(f.run().unit(task, execute))
    assert.equal(f.calls.length, 4)
    assert.deepEqual(f.calls[0], f.calls[1])
    assert.deepEqual(f.calls[0], f.calls[2])
    const job = f.restart()
    assert.ok(hasPending(f.store, job))
    await assert.rejects(f.run(job).unit(task, execute), /没有确认结果/)
    assert.equal(f.calls.length, 4)
    f.store.save(job, () => clearPending(f.store, job))
    assert.equal(await f.run(job).unit(task, execute), '完整答复')
    assert.equal(job.usage, 20)
    assert.equal(f.calls.length, 5)
    assert.equal(hasPending(f.store, job), false)
  })
