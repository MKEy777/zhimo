import assert from 'node:assert/strict'
import { test } from 'node:test'
import { catchUp } from '../server/agent/catch-up.js'
import { AgentProblem } from '../server/agent/problem.js'
import type { AgentHistorySync, AgentHistoryTurn } from '../server/agent/provider.js'

function turn(id: string, text = id, clientMessageId?: string): AgentHistoryTurn {
  const user = clientMessageId ? { role: 'user' as const, text, clientMessageId } : { role: 'user' as const, text }
  return { id, messages: [user, { role: 'assistant', text: `答${text}` }] }
}

function pagesOf(pages: { turns: AgentHistoryTurn[]; nextCursor?: string }[]) {
  let reads = 0
  const history: AgentHistorySync = {
    async readPage(cursor, direction) {
      assert.equal(direction, 'desc')
      const page = pages[reads++]
      if (!page) throw new Error(`多余翻页 ${cursor ?? ''}`)
      return page
    },
  }
  return { history, reads: () => reads }
}

test('无锚点读完分页；有锚点则在已保存回合处停止，边界完全相同的回合只保留一次', async () => {
  const older = turn('a')
  const middle = turn('b', 'b', 'm')
  const newer = turn('c')
  const fresh = turn('d')
  const full = pagesOf([
    { turns: [fresh, newer, middle], nextCursor: 'p2' },
    { turns: [turn('c'), turn('b', 'b', 'm'), older], nextCursor: 'p3' },
    { turns: [turn('a')] },
  ])
  assert.deepEqual(await catchUp(full.history), [older, middle, newer, fresh])
  assert.equal(full.reads(), 3)

  const caught = pagesOf([
    { turns: [fresh, newer, middle], nextCursor: 'p2' },
    { turns: [turn('c'), turn('b', 'b', 'm'), older], nextCursor: 'p3' },
    { turns: [turn('should-not-read')] },
  ])
  assert.deepEqual(await catchUp(caught.history, 'a'), [middle, newer, fresh])
  assert.equal(caught.reads(), 2)
  const head = pagesOf([{ turns: [middle, older], nextCursor: 'more' }])
  assert.deepEqual(await catchUp(head.history, 'b'), [])
  assert.equal(head.reads(), 1)
})

test('不一致重复、乱序重叠、空编号、游标循环、超限和缺失锚点都整段拒绝', async () => {
  const cases: { pages: { turns: AgentHistoryTurn[]; nextCursor?: string }[]; anchor?: string; pattern: RegExp; reads?: number }[] = [
    { pages: [{ turns: [turn('b'), turn('a', 'a', 'm1')], nextCursor: 'n' }, { turns: [turn('a', 'a', 'm2')] }], pattern: /不一致的重复/ },
    { pages: [{ turns: [turn('a'), turn('a', 'other')] }], pattern: /不一致的重复/ },
    { pages: [{ turns: [turn('b'), turn('a')], nextCursor: 'n' }, { turns: [turn('b'), turn('x')] }], pattern: /乱序重叠/ },
    { pages: [{ turns: [turn('a'), turn('a')] }], pattern: /乱序重叠/ },
    { pages: [{ turns: [turn('b')], nextCursor: 'n' }, { turns: [turn('')] }], pattern: /空的回合编号/ },
    { pages: [{ turns: [turn('b')], nextCursor: 'c' }, { turns: [turn('a')], nextCursor: 'c' }], pattern: /游标发生循环/, reads: 2 },
    { pages: [{ turns: Array.from({ length: 1025 }, (_, index) => turn(String(index))) }], pattern: /可恢复上限/, reads: 1 },
    { pages: [{ turns: [turn('b'), turn('a')], nextCursor: 'n' }, { turns: [turn('a')] }], anchor: 'gone', pattern: /找不到已保存的最新回合/ },
  ]
  for (const item of cases) {
    const sync = pagesOf(item.pages)
    try {
      await catchUp(sync.history, item.anchor)
      assert.fail(item.pattern.source)
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error
      assert.ok(error instanceof AgentProblem)
      assert.equal(error.status, 409)
      assert.match(error.message, item.pattern)
      if (item.reads) assert.equal(sync.reads(), item.reads)
    }
  }
})

test('取消信号在翻页前后生效，不返回已读回合', async () => {
  let reads = 0
  const blocked: AgentHistorySync = {
    async readPage() { reads += 1; return { turns: [turn('a')] } },
  }
  await assert.rejects(catchUp(blocked, undefined, AbortSignal.abort()), /aborted/i)
  assert.equal(reads, 0)
  const controller = new AbortController()
  const pausing: AgentHistorySync = {
    async readPage(cursor) {
      if (cursor) controller.abort()
      return { turns: [turn(cursor ? 'b' : 'a')], nextCursor: cursor ? undefined : 'n' }
    },
  }
  await assert.rejects(catchUp(pausing, undefined, controller.signal), /aborted/i)
})

test('空页游标持续变化时在页数上限停止', async () => {
  let reads = 0
  const history: AgentHistorySync = {
    async readPage(_cursor, direction) {
      assert.equal(direction, 'desc')
      reads += 1
      return { turns: [], nextCursor: `p${reads}` }
    },
  }
  await assert.rejects(catchUp(history), (error: unknown) => {
    assert.ok(error instanceof AgentProblem && error.status === 409 && /可恢复上限/.test(error.message))
    return true
  })
  assert.equal(reads, 1024)
})
