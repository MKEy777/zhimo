import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { validRange, type ReaderMark } from '../shared/location.js'
import { blockKey, fragments, indexMarks } from '../web/reading/ranges.js'

test('UTF-16 精确选区不能截断代理对或自动迁移到同一块的相似句', () => {
  const text = '甲，𠀀e\u0301甲，乙'
  assert.equal(validRange(text, 2, 6, '𠀀e\u0301'), true)
  for (const [from, to] of [[2, 3], [3, 4], [0, 10], [0, 0], [-1, 1], [0, 0.5]]) {
    assert.equal(validRange(text, from, to, text.slice(from, to)), false)
  }
  assert.equal(validRange(text, 6, 9, '甲，𠀀'), false)
  assert.equal(validRange(text, 4, 6, 'é'), false)
})

test('重叠划线、命中与词卡分段使用同一坐标，段号冲突彼此独立', () => {
  const a: ReaderMark = { id: 'a', chapterId: 'a:b', blockId: 'c', kind: 'highlight', color: 'gold', from: 1, to: 6 }
  const b: ReaderMark = { ...a, id: 'b', kind: 'note', from: 4, to: 8 }
  const marks = indexMarks([a, b, { ...a, chapterId: 'a', blockId: 'b:c' }])
  const row = marks.get(blockKey('a:b', 'c'))!
  assert.deepEqual(row, [a, b])
  const cuts = [0, 2, 7].flatMap((start, i) => fragments(start, [2, 7, 9][i], row, { from: 5, to: 7 }))
  const text = '甲，𠀀e\u0301甲，乙'
  assert.equal(cuts.map(f => text.slice(f.from, f.to)).join(''), text)
  for (const item of row) assert.equal(cuts.filter(f => f.marks.includes(item)).map(f => text.slice(f.from, f.to)).join(''), text.slice(item.from, item.to))
  assert.equal(cuts.filter(f => f.found).map(f => text.slice(f.from, f.to)).join(''), text.slice(5, 7))
})

test('后台旧请求不回写，新旧客户端均可保存，改写后重新打开会收紧续读偏移', async t => {
  const db = new DatabaseSync(':memory:')
  const sample = sampleBundle()
  const app = Fastify()
  const next = Fastify()
  t.after(async () => { await app.close(); await next.close(); db.close() })
  registerReader(app, db, [sample])
  const url = '/api/groups/learning'
  const original = sample.group.chapters[0].blocks[0].text
  const where = { chapterId: 'borrow', blockId: 'opening' }
  const save = (offset: number, sampledAt?: number) => app.inject({ method: 'PUT', url: url + '/progress',
    payload: { ...where, offset, percent: 10, sampledAt } })
  assert.equal((await save(original.length + 1)).statusCode, 400)
  assert.equal((await save(2)).statusCode, 200)
  const now = Date.now() + 1
  assert.deepEqual((await save(original.length, now)).json(), { ...where, offset: original.length, percent: 10 })
  assert.equal((await save(1, now - 1000)).json().offset, original.length)
  assert.equal((await app.inject({ method: 'POST', url: url + '/replace', payload: { ...where, original, replacement: '短句' } })).statusCode, 200)
  registerReader(next, db, [sampleBundle()])
  assert.equal((await next.inject(url)).json().progress.offset, 2)
})

test('预览后新增标记阻止采纳，改写后加批注也阻止撤销', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => { await app.close(); db.close() })
  const sample = sampleBundle()
  let active = true
  registerReader(app, db, [sample], (id, chapter, block) => active && id === 'learning' && chapter === 'borrow' && block === 'opening')
  const original = sample.group.chapters[0].blocks[0].text
  const replacement = '先做一个小实验。'
  const post = (undo: boolean) => app.inject({ method: 'POST', url: '/api/groups/learning/' + (undo ? 'undo' : 'replace'),
    payload: { chapterId: 'borrow', blockId: 'opening', original: undo ? replacement : original, replacement } })
  assert.equal((await post(false)).statusCode, 409)
  active = false
  assert.equal((await post(false)).json().text, replacement)
  active = true
  assert.equal((await post(true)).statusCode, 409)
  active = false
  assert.equal((await post(true)).json().text, original)
})
