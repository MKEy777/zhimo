import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sampleBundle } from '../server/sample.js'
import { deepenBooks } from '../server/research/deep-notes.js'
import { globalStudy } from '../server/knowledge/global.js'
import type { ReadingResult, ResearchRun } from '../server/research/contract.js'
import { deepReply } from './support/p4-wire.js'

function fixture(answer: (input: Record<string, unknown>) => unknown) {
  const { group, sources } = sampleBundle()
  const [book] = group.books
  const { help } = group.citations
  assert.equal(help.bookId, book.id)
  const coverage = { bookId: book.id, title: book.title, scope: 'excerpt' as const,
    total: 1, read: 1, reread: 0, excluded: 0, claims: 1, covered: 0, concepts: 0, gaps: [] }
  const reading: ReadingResult = { sources, books: [book], coverage: { books: [coverage], gaps: [], incomplete: false },
    packs: [{ book, thesis: '学习可借助外物。', overview: '', argumentSpine: ['登高、顺风、舟楫和积累'],
      coverage, glossary: [], openQuestions: [], citations: [help], claims: [{
        id: 'first', bookId: book.id, topic: '善假于物', proposition: '借助外物可以扩大能力。',
        premises: [], argument: '', scope: '', core: true, sourceUnitIds: ['scan'], citations: ['help'], voice: 'author',
      }] }] }
  const calls: string[] = []
  const searched: string[] = []
  const run: ResearchRun = {
    ctx: { id: 'notes', books: [book], sources, question: '如何求学？', maxInputChars: 10000, maxTokens: 2048,
      async complete(_system, prompt) {
        const input = JSON.parse(prompt)
        calls.push(input.operation)
        return JSON.stringify(answer(input) ?? deepReply(input))
      },
      async search(id, query) {
        searched.push(id)
        return sources.find(s => s.id === id)!.blocks.flatMap((b, i) => b.text.includes(query) ? [i] : [])
      } },
    signal: new AbortController().signal, coverage() {},
    async unit(_spec, execute) {
      const value = await execute(run.ctx, 1)
      assert.notEqual(JSON.stringify(value), undefined)
      return value
    },
  }
  return { run, reading, calls, searched }
}

test('单书分组遗漏已确认的对读时按问题补查，不能绕过双侧复核或强行建立关系', async () => {
  const { group } = sampleBundle()
  const question = '借助外物与从师解惑各能解决哪些困难？'
  const books = group.books.map(b => ({ bookId: b.id, role: '主著' }))
  for (const mode of ['approved', 'independent', 'rejected', 'single', 'unrelated', 'mixed']) {
    const { run, reading, calls } = fixture(input => {
      if (input.operation === 'cluster-issue') return { groups: [
        { title: '积累', items: [1] }, ...(mode === 'mixed'
          ? [{ title: '求学', items: [2, 3] }]
          : [{ title: '从师', items: [2] }, { title: '外物', items: [3] }]),
      ] }
      if (input.operation === 'global-compare') {
        assert.equal(input.cross, true)
        if (mode === 'independent') return { relations: [], independent: [1, 2] }
      }
      if (input.operation === 'global-review' && mode === 'rejected') {
        return { decisions: [{ n: 1, accept: false, reason: '两侧原文不支持' }] }
      }
    })
    reading.books = group.books
    const claim = reading.packs[0].claims[0]
    const claims = [{ ...claim, id: 'steps', topic: '积累', proposition: '行程需要积累。', citations: ['steps'] },
      claim, { ...claim, id: 'ask', bookId: group.books[1].id, topic: '从师解惑', proposition: '老师能解惑。', citations: ['ask'] }]
    const knowledge = { claims, concepts: [], dependencies: [], gaps: [], citations: new Map(Object.entries(group.citations)) }
    const focus = mode === 'unrelated' ? '仓储温度' : question
    const outline = { title: focus, question: focus, books, sections: [
      { title: focus, question: focus, bookIds: books.slice(0, mode === 'single' ? 1 : 2).map(b => b.bookId) },
    ] }
    const gaps: string[] = []
    const result = await globalStudy(run, reading, knowledge, outline, [], [], gaps)
    const expected = mode === 'single' || mode === 'unrelated' ? 0 : mode === 'rejected' ? 3 : 1
    assert.equal(calls.filter(c => c === 'global-compare').length, expected, mode)
    assert.equal(calls.filter(c => c === 'global-review').length, mode === 'independent' ? 0 : expected, mode)
    assert.equal(result.findings.length, mode === 'approved' || mode === 'mixed' ? 1 : 0, mode)
    assert.equal(gaps.length > 0, mode === 'rejected', mode)
    for (const row of result.findings) {
      assert.deepEqual([row.leftRef, row.rightRef].sort(), ['ask', 'help'])
      assert.equal(row.adopted, false)
    }
  }
})

test('补读只检索本书，新增命题逐字定位且与初读一起复核', async () => {
  const { run, reading, searched } = fixture(input => {
    if (input.operation === 'note-omissions') return { missing: [{ query: '跬步', reason: '积累的作用' }] }
    if (input.operation === 'note-supplement') return { claim: { n: 1, quote: '不积跬步，无以至千里',
      topic: '积累', proposition: '到达远处需要累积小步。', voice: 'author' } }
  })
  const initial = structuredClone(reading)
  const { reading: enriched, notes, gaps, core, complete } = await deepenBooks(run, reading)
  assert.deepEqual(reading, initial)
  assert.deepEqual(searched, ['learning-xunzi'])
  assert.deepEqual([core, complete, gaps], [2, 2, []])
  assert.equal(enriched.packs[0].claims[0].id, 'first')
  assert.equal(enriched.packs[0].citations[1].block, 4)
  assert.equal(enriched.packs[0].citations[1].offset, 1)
  assert.equal(notes[0].sections.length, 13)
  assert.equal(notes[0].steps.length, 2)
  assert.equal(notes[0].frameworks.length, 2)
  assert.match(notes[0].sections[5].lines[0].text, /编者重建/)
  assert.match(notes[0].sections[5].lines[0].text, /所引原文未明示/)
})

test('语义复核拒绝后只追补两轮，缺口进入单书笔记，核心命题保留分母', async () => {
  const { run, reading, calls } = fixture(input => input.operation === 'note-review'
    ? { decisions: [{ n: 1, accept: false, reason: '缺少论证条件' }] } : undefined)
  const result = await deepenBooks(run, reading)
  assert.equal(calls.filter(c => c === 'note-core').length, 3)
  assert.equal(calls.filter(c => c === 'note-review').length, 3)
  assert.deepEqual([result.core, result.complete, result.reading.packs[0].claims.length], [1, 0, 0])
  assert.match(result.gaps[0], /缺少论证条件/)
  assert.equal(result.notes[0].sections[11].lines[0].gap, true)
})

test('错偏移、跨书和畸形答复不能补齐核心命题', async () => {
  const { run, reading, calls } = fixture(input => input.operation === 'note-core' ? { broken: true } : undefined)
  assert.equal((await deepenBooks(run, reading)).complete, 0)
  assert.equal(calls.filter(c => c === 'note-core').length, 3)
  const ref = reading.packs[0].citations[0]
  ref.offset++
  assert.equal((await deepenBooks(run, reading)).complete, 0)
  ref.offset--
  ref.sourceId = 'learning-han'
  assert.equal((await deepenBooks(run, reading)).complete, 0)
  assert.equal(calls.filter(c => c === 'note-core').length, 3)
})

test('补读相邻段落后逐字定位，新增依据须与原命题一起独立复核', async () => {
  const quote = '顺风而呼，声非加疾也，而闻者彰。'
  const { run, reading, calls } = fixture(input => {
    if (input.operation === 'note-core') {
      const [row] = input.rows as { nearby?: { n: number; text: string }[] }[]
      if (!row.nearby) return
      const found = row.nearby.find(item => item.text.includes(quote))
      assert.ok(found)
      return { rows: [{ n: 1, premises: ['顺风而呼，声音并未变强。'], argument: '风使声音听得更清楚。',
        scope: '顺风呼喊时', inferred: false, additional: [{ n: found.n, quote }] }] }
    }
    if (input.operation === 'note-review') {
      const [row] = input.rows as { evidence: { quote: string }[]; nearby?: unknown }[]
      assert.equal(row.nearby, undefined)
      return { decisions: [{ n: 1, accept: row.evidence.some(item => item.quote === quote), reason: '缺顺风的例证' }] }
    }
  })
  reading.packs[0].claims[0].proposition = '荀子用顺风而呼说明善于借助外物的作用。'
  const result = await deepenBooks(run, reading)
  assert.deepEqual([result.core, result.complete, result.gaps], [1, 1, []])
  assert.equal(calls.filter(c => c === 'note-review').length, 2)
  const pack = result.reading.packs[0]
  const extra = pack.citations[1]
  assert.equal(extra.block, 1)
  assert.equal(extra.quote, quote)
  assert.ok(reading.sources[0].blocks[1].text.startsWith(quote, extra.offset))
  assert.deepEqual(pack.claims[0].citations, ['help', extra.id])
  assert.deepEqual(result.notes[0].steps[0].citations, ['help', extra.id])
  assert.equal(reading.packs[0].citations.length, 1)
})

test('跨书、错段、假引和未通过复核的相邻引文不能补入资料库', async () => {
  for (const choice of [
    { n: 1, quote: '师者，所以传道受业解惑也。' },
    { n: 2, quote: '顺风而呼' },
    { n: 1, quote: '顺风而呼，人人可闻。' },
    { n: 1, quote: '顺风而呼' },
  ]) {
    const { run, reading, calls } = fixture(input => {
      if (input.operation === 'note-core') return { rows: [{ n: 1, premises: ['有风'], argument: '风有助传播声音。',
        scope: '顺风时', inferred: true, additional: [choice] }] }
      if (input.operation === 'note-review') return { decisions: [{ n: 1, accept: false }] }
    })
    const result = await deepenBooks(run, reading)
    assert.equal(result.complete, 0)
    assert.deepEqual(result.reading.packs[0].citations, reading.packs[0].citations)
    assert.equal(calls.filter(name => name === 'note-review').length, choice.n === 1 && choice.quote === '顺风而呼' ? 2 : 0)
  }
})
