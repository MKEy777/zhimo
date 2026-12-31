import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CompositionContext, Outline } from '../shared/commission.js'
import { planReader, type ReaderPlan } from '../server/editor/plan.js'
import type { Knowledge } from '../server/knowledge/index.js'
import { archiveForWriting, researchRelations } from '../server/knowledge/archive.js'
import type { BookPack, Claim, ReadingResult, ResearchRun } from '../server/research/contract.js'

const briefs = [
  { title: '原书起点', question: '原书从哪些起点出发？', mechanism: '辨认不同的起点与论证范围', checkpoints: [1] },
  { title: '工序时机', question: '何时应当切换工序？', mechanism: '解释工序的切换', checkpoints: [2] },
  { title: '地块保水', question: '地块怎样保水？', mechanism: '围绕保水对读', checkpoints: [3] },
  { title: '冷藏损耗', question: '冷藏时怎样减少损耗？', mechanism: '比较冷藏条件', checkpoints: [4] },
]

function fixture(topics: [book: number, topic: string, count: number][]) {
  const books = [
    { id: 'fields', title: '田间记录', author: '甲' },
    { id: 'storage', title: '仓储记录', author: '乙' },
  ]
  const claims: Claim[] = topics.flatMap(([book, topic, count], group) => Array.from({ length: count }, (_, index) => {
    const id = `c-${group + 1}-${index + 1}`
    return { id, bookId: books[book].id, topic, proposition: `${topic}决定某项条件。第 ${index + 1} 项。`,
      premises: ['该条件可观察。'], argument: '在相同条件下对照。', scope: '只限书中场景。',
      voice: 'author', citations: [`ref-${id}`], sourceUnitIds: [`read-${book}`], core: index % 5 !== 4 }
  }))
  const packs: BookPack[] = books.map(book => {
    const local = claims.filter(claim => claim.bookId === book.id)
    return { book, thesis: `${book.title}按工序组织论证。`, overview: '比较各步骤适用条件。',
      argumentSpine: [...new Set(local.map(claim => claim.topic))], claims: local, glossary: [], openQuestions: [],
      citations: [], coverage: { bookId: book.id, title: book.title, scope: 'full', total: 0, read: 0, reread: 0,
        excluded: 0, claims: local.length, covered: local.length, concepts: 0, gaps: [] } }
  })
  const outline: Outline = { title: '生产条件与工序', question: '怎样确定更换工序的时机？',
    books: books.map(book => ({ bookId: book.id, role: '通读主线' })),
    sections: briefs.map(({ title, question }, index) => ({
      title, question, ...(index >= 2 ? { bookIds: [books[index - 2].id] } : {}),
    })) }
  const knowledge: Knowledge = { claims, concepts: [], citations: new Map(), gaps: [], dependencies: [] }
  const reading: ReadingResult = { books, packs, sources: [],
    coverage: { books: packs.map(pack => pack.coverage), gaps: [], incomplete: false } }
  return { outline, reading, knowledge }
}

type Wire = { operation: string; claims?: { id: string; topic: string }[] }

async function fakeRun(t: TestContext, data: ReturnType<typeof fixture>, allocate: (topic: string) => string, budget = 24000) {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-p4-layout-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ctx: CompositionContext = {
    id: 'layout-fake', question: data.outline.question, books: data.reading.books, sources: [],
    maxInputChars: budget, maxTokens: 2048,
    async search() { throw new Error('规划不应检索原著') },
    async complete() { throw new Error('模型请求需在可重放单元内') },
  }
  const calls: string[] = []
  const run: ResearchRun = {
    ctx, signal: new AbortController().signal, coverage() {},
    async unit(spec, execute) {
      const path = join(directory, `${spec.id}.json`)
      const key = JSON.stringify({ input: spec.input, dependencies: spec.dependsOn })
      try {
        const saved = JSON.parse(await readFile(path, 'utf8'))
        if (saved.key === key) return saved.result
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const result = await execute({ ...ctx, async complete(system, raw) {
        assert.ok(system.length + raw.length <= budget)
        const prompt = JSON.parse(raw) as Wire
        calls.push(prompt.operation)
        if (prompt.operation === 'layout') return JSON.stringify({ chapters: briefs })
        assert.equal(prompt.operation, 'allocate')
        return JSON.stringify({ chapters: prompt.claims!.map(claim => allocate(claim.topic)) })
      } }, 1)
      await writeFile(path, JSON.stringify({ key, result }))
      return result
    },
  }
  return { run, calls, frozenPath: join(directory, 'edit-plan-freeze.json') }
}

function chaptersOf(plan: ReaderPlan) {
  return plan.chapters.filter(chapter => chapter.sections[0]?.mode === 'body')
}

const unevenTopics: [number, string, number][] = [
  [0, '地块保水', 15], [0, '地块排水', 7], [0, '整地深度', 4],
  [1, '冷藏损耗', 14], [1, '仓储温差', 2],
  [0, '工序时机', 15], [1, '工序时机', 6],
]

test('三条书内判断在前时仍给跨书判断预留写作位置，原专题顺序与采用标记保持原样', async t => {
  const data = fixture([[0, '地块保水', 1], [0, '工序时机', 3], [1, '冷藏损耗', 1]])
  const { knowledge, outline, reading } = data
  const [left, ...partners] = knowledge.claims
  const findings = partners.map((right, index) => ({
    id: 'pair-' + index, left: left.id, right: right.id, topicId: 'topic',
    leftRef: left.citations[0], rightRef: right.citations[0], type: '不可比' as const,
    explanation: '两处论述分别讨论各自条件。', adopted: false,
  }))
  const citations = Object.fromEntries(knowledge.claims.map(c => [c.citations[0], {
    id: c.citations[0], bookId: c.bookId, quote: c.proposition, block: 0, offset: 0, sourceId: c.bookId, label: c.topic,
  }]))
  knowledge.archive = archiveForWriting({ version: 1, entries: [], citations, findings,
    coverage: { core: 5, complete: 5, written: 0, checked: 5, candidates: 0, processed: 0, findings: 1, bilateral: 1, unresolved: 0 } })
  const fake = await fakeRun(t, data, topic => topic === '地块保水' ? 'ch01' : 'ch02')
  const plan = await planReader(fake.run, outline, reading, knowledge)
  const selected = chaptersOf(plan).flatMap(c => c.sections).find(section => section.claimIds.includes(left.id))!
  assert.deepEqual(selected.extraIds, [partners[3].id])
  const offered = researchRelations(knowledge, knowledge.claims.map(c => c.id)).slice(0, 3)
  assert.deepEqual(offered.map(r => r.id), ['pair-3', 'pair-0', 'pair-1'])
  assert.deepEqual(findings.map(f => f.id), ['pair-0', 'pair-1', 'pair-2', 'pair-3'])
  assert.ok(findings.every(f => !f.adopted))
})

test('命题集中在同一大章时按主题拆分，保留其他章的依据和全部确认要点', async t => {
  const data = fixture(unevenTopics)
  const fake = await fakeRun(t, data, topic => topic === '工序时机' ? 'ch02' : 'ch01')
  const { outline, reading, knowledge } = data
  const plan = await planReader(fake.run, outline, reading, knowledge)
  const body = chaptersOf(plan)
  const sections = body.flatMap(chapter => chapter.sections)
  assert.equal(fake.calls.filter(operation => operation === 'layout').length, 1)
  assert.equal(fake.calls.filter(operation => operation === 'allocate').length,
    reading.packs.reduce((count, pack) => count + Math.ceil(pack.claims.length / 3), 0))
  assert.ok(body.length > 3)
  assert.ok(body.every(chapter => chapter.sections.length > 0 && chapter.sections.length <= 6))
  assert.equal(new Set(body.map(chapter => chapter.title)).size, body.length)
  assert.ok(sections.every(section => section.claimIds.length > 0))
  assert.deepEqual(sections.flatMap(section => section.claimIds).sort(), knowledge.claims.map(claim => claim.id).sort())
  assert.deepEqual(sections.flatMap(section => section.requested ?? []).map(point => point.question).sort(),
    outline.sections.map(point => point.question).sort())
  const byId = new Map(knowledge.claims.map(claim => [claim.id, claim]))
  const chapterTopics = (chapter: typeof body[number]) => chapter.sections.flatMap(section =>
    section.claimIds.map(id => byId.get(id)!.topic))
  for (const chapter of body) {
    const topics = chapterTopics(chapter)
    if (topics.includes('工序时机')) assert.deepEqual([...new Set(topics)], ['工序时机'])
    assert.ok(chapter.sections.every(section => section.chapterId === chapter.id))
  }
  for (const [point, topic] of [[outline.sections[2], '地块保水'], [outline.sections[3], '冷藏损耗']] as const) {
    const section = sections.find(section => section.requested?.some(item => item.question === point.question))!
    assert.ok(section.claimIds.some(id => byId.get(id)?.topic === topic))
  }
  assert.equal(plan.chapters[0].sections[0].bridge, body[0].title)
  assert.equal(plan.chapters.at(-1)!.sections[0].mode, 'conclusion')
  for (const [index, chapter] of body.entries()) {
    assert.equal(chapter.sections.at(-1)!.bridge, body[index + 1]?.title ?? '卷末综合')
  }
})

test('长稿全数落在一章时限每章六节，单一大主题仍可连续展开', async t => {
  const data = fixture([[0, '地块保水', 31], [1, '冷藏损耗', 4]])
  const fake = await fakeRun(t, data, () => 'ch01', 3400)
  const plan = await planReader(fake.run, data.outline, data.reading, data.knowledge)
  const chapters = chaptersOf(plan)
  assert.ok(chapters.every(chapter => chapter.sections.length <= 6))
  assert.equal(chapters.flatMap(chapter => chapter.sections.flatMap(section => section.claimIds)).length, 35)
  assert.equal(chapters.filter(chapter => chapter.title.startsWith('地块保水')).length, 3)
  assert.ok(chapters.some(chapter => chapter.title.includes('冷藏损耗')))
  assert.ok(chapters.some(chapter => chapter.sections.some(section => section.requested?.some(point => point.title === '工序时机'))))
})

test('短书维持确认章节与旧占位结构', async t => {
  const data = fixture([[0, '地块保水', 1], [1, '冷藏损耗', 1]])
  const fake = await fakeRun(t, data, topic => topic === '地块保水' ? 'ch01' : 'ch04')
  const plan = await planReader(fake.run, data.outline, data.reading, data.knowledge)
  const chapters = chaptersOf(plan)
  assert.deepEqual(chapters.map(chapter => chapter.title), briefs.map(brief => brief.title))
  assert.deepEqual(chapters.map(chapter => chapter.sections[0].claimIds.length), [1, 0, 0, 1])
  assert.ok(chapters.slice(1, 3).every(chapter => chapter.sections[0].extraIds.length > 0))
  assert.deepEqual(chapters.map(chapter => chapter.sections[0].requested?.[0].title), briefs.map(brief => brief.title))
})

test('长稿分配漏掉的孤立主题独立留在原著补充议题', async t => {
  const data = fixture([[0, '地块保水', 16], [0, '剪枝', 1], [1, '工序时机', 6]])
  const fake = await fakeRun(t, data, topic => topic === '剪枝' ? 'unrecognized' : topic === '工序时机' ? 'ch02' : 'ch01')
  const result = await planReader(fake.run, data.outline, data.reading, data.knowledge)
  const supplement = chaptersOf(result).find(chapter => chapter.title === '原著其余论点')!
  assert.deepEqual(supplement.sections.flatMap(section => section.claimIds),
    data.knowledge.claims.filter(claim => claim.topic === '剪枝').map(claim => claim.id))
  assert.deepEqual(supplement.sections.flatMap(section => section.extraIds), [])
  assert.ok(result.gaps.some(gap => gap.includes('章节分配需要复核')))
})

test('确认跨书对读时可选对侧的相关原句，无相关材料时不凑对照', async t => {
  const data = fixture([[0, '地块保水', 1], [0, '工序时机', 1], [1, '储存通风', 1], [1, '货架计数', 1]])
  const both = data.reading.books.map(book => book.id)
  data.outline.sections[0] = { ...data.outline.sections[0], bookIds: both,
    question: '《田间记录》与《仓储记录》分别怎样「减慢失水」？' }
  data.outline.sections[1] = { ...data.outline.sections[1], bookIds: both,
    question: '两书对读，怎样改善作业条件？' }
  const companion = data.knowledge.claims.find(claim => claim.topic === '储存通风')!
  const ref = companion.citations[0]
  data.knowledge.citations.set(ref, { id: ref, bookId: companion.bookId, sourceId: 'storage-source',
    label: '第二节', quote: '挡风储存可以减慢失水。', block: 0, offset: 0 })
  const fake = await fakeRun(t, data, topic => topic === '地块保水' ? 'ch01' : topic === '工序时机' ? 'ch02' : 'ch04', 3400)
  const plan = await planReader(fake.run, data.outline, data.reading, data.knowledge)
  const [first, second, , fourth] = chaptersOf(plan)
  assert.deepEqual(first.sections[0].extraIds, [companion.id])
  assert.deepEqual(second.sections[0].extraIds, [])
  assert.ok(fourth.sections.some(section => section.claimIds.includes(companion.id)))
  assert.equal(first.sections[0].claimIds.length, 1)
  assert.deepEqual(first.sections[0].requested, [{ title: data.outline.sections[0].title, question: data.outline.sections[0].question }])
})

test('按旧冻结单元的原始输入热重放，保留已经写作所用的章节编号', async t => {
  const data = fixture(unevenTopics)
  const fake = await fakeRun(t, data, topic => topic === '工序时机' ? 'ch02' : 'ch01')
  const generated = await planReader(fake.run, data.outline, data.reading, data.knowledge)
  const saved = JSON.parse(await readFile(fake.frozenPath, 'utf8'))
  const originalInput = {
    assignments: data.reading.packs.flatMap(pack => pack.claims.map(claim => [claim.id, claim.topic === '工序时机' ? 'ch02' : 'ch01'])),
    layout: { introduction: '交代问题、阅读路线及书目范围。', conclusion: '归纳机制、适用范围和仍待核实之处。', chapters: briefs },
    confirmed: data.outline.sections.map((point, index) => {
      const chapterId = `ch0${index + 1}`
      return [chapterId, [{ number: index + 1, title: point.title, question: point.question, bookIds: point.bookIds, chapterId }]]
    }),
    termIds: [],
  }
  assert.deepEqual(JSON.parse(saved.key).input, JSON.parse(JSON.stringify(originalInput)))
  const oldPlan: ReaderPlan = { ...generated, chapters: [
    generated.chapters[0],
    { id: 'ch01', title: '原来的第一章', sections: [
      { id: 'ch01-s14', chapterId: 'ch01', mode: 'body', title: '已写旧小节',
        focus: '继续旧任务', bridge: '卷末综合', claimIds: [data.knowledge.claims[0].id], extraIds: [] },
    ] },
    generated.chapters.at(-1)!,
  ] }
  await writeFile(fake.frozenPath, JSON.stringify({ key: saved.key, result: oldPlan }))
  fake.calls.length = 0
  assert.deepEqual(await planReader(fake.run, data.outline, data.reading, data.knowledge), oldPlan)
  assert.deepEqual(fake.calls, [])
})
