import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CompositionContext, Outline } from '../shared/commission.js'
import type { ResearchCoverage } from '../shared/research.js'
import { InvalidReply } from '../server/composition/schema.js'
import { compileReader } from '../server/editor/index.js'
import { finishSection, type SectionDraft } from '../server/editor/draft.js'
import { extractKnowledge } from '../server/knowledge/index.js'
import { validateReferences } from '../server/library/index.js'
import { UnitExhausted, type BookPack, type ReadingResult, type ResearchRun, type UnitSpec } from '../server/research/contract.js'

function fixture(count = 2) {
  const texts = [
    ['资本在这里指可持续经营的生产设备。', '更新设备以预留折旧为前提。'],
    ['资本指可以按市价转让的资产总额。', '资本门槛取决于初始取得成本。'],
  ]
  const books = texts.slice(0, count).map((_, index) => ({
    id: `book-${index}`, title: ['设备经营', '资产定价'][index], author: ['甲', '乙'][index],
  }))
  const sources = books.map((book, index) => ({
    id: `file-${index}`, bookId: book.id, title: book.title,
    blocks: texts[index].map((value, block) => ({ text: '🧰记录：' + value, page: block + 1 })),
  }))
  const packs: BookPack[] = books.map((book, index) => {
    const citations = texts[index].map((quote, block) => ({
      id: `ref-${index}-${block}`, bookId: book.id, label: `第${block + 1}页`,
      sourceId: sources[index].id, block, offset: '🧰记录：'.length, quote,
    }))
    const coverage = { bookId: book.id, title: book.title, scope: 'full' as const,
      total: 100, read: 100, reread: 23, excluded: 0, claims: 2, covered: 2, concepts: 2, gaps: [] }
    return {
      book, thesis: texts[index][0], overview: texts[index][1], argumentSpine: texts[index], coverage,
      claims: citations.map((cite, position) => ({
        id: `c${position + 1}`, bookId: book.id, topic: position ? '资本门槛' : '资本',
        proposition: cite.quote, premises: ['在书中讨论范围内'], argument: cite.quote, scope: '本书范围',
        voice: 'author', citations: [cite.id], sourceUnitIds: [`read-pass-${book.id}`], core: true,
      })),
      glossary: [
        { title: '资本', definition: texts[index][0], aliases: ['Capital', index ? '资产资本' : '设备资本'], citations: [citations[0].id] },
        { title: '资本门槛', definition: texts[index][1], aliases: ['门槛'], citations: [citations[1].id] },
      ],
      citations, openQuestions: [],
    }
  })
  const reading: ReadingResult = {
    books, sources, packs, coverage: { books: packs.map(pack => pack.coverage), gaps: [], incomplete: false },
  }
  const outline: Outline = {
    title: '资本的含义和限制', question: '怎样识别设备的更新门槛？',
    books: books.map(book => ({ bookId: book.id, role: '主读' })),
    sections: [{ title: '从资本说起', question: '这里的资本指什么？' },
      { title: '更新的门槛', question: '哪些条件限制更新？' }],
  }
  return { outline, reading }
}

function longFixture() {
  const result = fixture()
  result.reading.packs.forEach((pack, index) => {
    const bookId = `29e90cc${index}-9602-4cad-b347-99122d10c93e`
    const sourceId = `d3759fa${index}-bcde-4a9b-a35e-54432dac9f2b`
    const source = result.reading.sources[index]
    pack.book.id = bookId
    result.outline.books[index].bookId = bookId
    pack.coverage.bookId = bookId
    source.id = sourceId
    source.bookId = bookId
    const references = new Map<string, string>()
    pack.citations.forEach((citation, offset) => {
      const id = 'cite-' + String(index * 2 + offset + 1).repeat(64)
      references.set(citation.id, id)
      Object.assign(citation, { id, bookId, sourceId })
      if (!index && !offset) {
        citation.quote += ' **@E1**'
        const block = source.blocks[citation.block]
        block.text = block.text.slice(0, citation.offset) + citation.quote
      }
    })
    pack.claims.forEach((claim, index) => {
      claim.id = `claim-read-reread-${bookId}-${sourceId}-${index + 1}`
      claim.bookId = bookId
      claim.citations = claim.citations.map(id => references.get(id)!)
    })
    for (const seed of pack.glossary) seed.citations = seed.citations.map(id => references.get(id)!)
  })
  return result
}

type Tools = NonNullable<Parameters<CompositionContext['complete']>[3]>
type ReplyContext = { operation: string; [key: string]: any }
type Override = (payload: ReplyContext, spec: UnitSpec, attempt: number, tools: Tools) => unknown | Promise<unknown>

function ordinary(payload: ReplyContext) {
  switch (payload.operation) {
    case 'lexicon':
      return { concepts: payload.entries.flatMap(({ seed }: { seed?: any }) => seed ? [{
        seedId: seed.id, title: seed.title, aliases: seed.aliases, definition: seed.definition,
        example: '假设一家店需要持有一台车床。', distinction: '定义仅适用于书中的讨论。', refs: seed.refs,
      }] : []) }
    case 'layout':
      return { introduction: '从两个用途出发。', conclusion: '回看适用范围。', chapters: [
        { title: '定义如何建立', question: '资本怎样定义？', mechanism: '区分计量对象' },
        { title: '前提如何限制应用', question: '机制的前提是什么？', mechanism: '比较限制' },
      ] }
    case 'allocate':
      return { assignments: payload.claims.map((claim: any) => ({
        claim: claim.id, chapter: claim.topic === '资本' ? 'ch01' : 'ch02',
      })) }
    case 'compare': {
      const left = payload.claims[0]
      const right = payload.claims[1] ?? left
      const from = payload.concepts.find((concept: any) => concept.bookId === left.bookId)
      const to = payload.concepts.find((concept: any) => concept.bookId === right.bookId && concept.id !== from?.id)
      return { relations: left === right && !to ? [] : [{
        left: left.id, right: right.id, leftRef: left.refs[0], rightRef: right.refs[0],
        fromConcept: from && to ? from.id : undefined, toConcept: from && to ? to.id : undefined,
        type: payload.cross ? '不可比' : '前提', explanation: '双方定义用在不同条件里，计量口径需要各自说明。',
      }] }
    }
    case 'write': {
      const { claimIds, mode } = payload.section
      const selected = payload.claims.filter((claim: any) => claimIds.includes(claim.id))
      const refs = payload.claims.map((claim: any) => claim.refs[0])
      return { title: payload.section.title, rows: [
        { kind: 'p', purpose: 'lead', text: '资本门槛先出现。再谈资本和资本。', refs },
        ...selected.map((claim: any) => ({ kind: 'p', purpose: 'argument', text: claim.proposition,
          refs: claim.refs, claimIds: [claim.id] })),
        ...payload.relations.map((row: any) => ({ kind: 'p', purpose: 'comparison', text: row.explanation,
          refs: [row.leftRef, row.rightRef], relationIds: [row.id] })),
        { kind: 'quote', purpose: 'example', text: '模型无权替换真实引文', refs: [refs[0]] },
        { kind: 'p', purpose: 'example', text: '假设小店准备换一台车床。' },
        { kind: 'p', purpose: 'bridge', text: mode === 'conclusion' ? '最后检查应用条件。' : '下一节继续讨论适用条件。' },
      ] }
    }
    case 'review':
    case 'audit':
      return { issues: [] }
    case 'repair':
      return { patches: payload.rows.map(({ id, reason: _reason, ...row }: any) => ({
        target: id, action: 'replace', row: { ...row, text: '已说明作者对结论的限定。' },
      })) }
    default:
      throw new Error('意外工序 ' + payload.operation)
  }
}

async function fakeRun(t: TestContext, reading: ReadingResult, override?: Override, limit = 24000) {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-p4-editor-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls: { operation: string; id: string; role: string }[] = []
  const searches: string[] = []
  const snapshots: ResearchCoverage[] = []
  const units: UnitSpec[] = []
  const repairs = new Map<string, number>()
  const exhausted = new Set<string>()
  const abort = new AbortController()
  const ctx: CompositionContext = {
    id: 'editor-test', question: '本地假模型测试',
    books: reading.books, sources: reading.sources, maxInputChars: limit, maxTokens: 2048,
    async search(sourceId) {
      searches.push(sourceId)
      assert.ok(reading.sources.some(source => source.id === sourceId))
      return [0, 1]
    },
    async complete() { throw new Error('必须从 unit 的独立会话调用模型') },
  }
  const run: ResearchRun = {
    ctx, signal: abort.signal,
    coverage(snapshot) { snapshots.push(structuredClone(snapshot)) },
    async unit(spec, callback) {
      assert.match(spec.id, /^edit-[a-zA-Z0-9-]+$/)
      units.push(spec)
      const path = join(directory, spec.id + '.json')
      try {
        const cached = JSON.parse(await readFile(path, 'utf8'))
        if (cached.input === JSON.stringify(spec.input)) return cached.value
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const value = await callback({
            ...ctx,
            async complete(system, prompt, bookId, tools = []) {
              assert.equal(bookId, undefined)
              assert.ok(system.length + prompt.length <= limit)
              if (spec.role === 'repairer') {
                const id = spec.sectionId!
                const total = repairs.get(id) ?? 0
                if (total >= 2) throw new UnitExhausted('超过修订总限额')
                repairs.set(id, total + 1)
              }
              const payload = JSON.parse(prompt) as ReplyContext
              calls.push({ operation: payload.operation, id: spec.id, role: spec.role })
              const response = (await override?.(payload, spec, attempt, tools)) ?? ordinary(payload)
              return typeof response === 'string' ? response : JSON.stringify(response)
            },
          }, attempt)
          await writeFile(path, JSON.stringify({ input: JSON.stringify(spec.input), value }))
          return value
        } catch (error) {
          if (!(error instanceof InvalidReply)) throw error
        }
      }
      exhausted.add(spec.id)
      throw new UnitExhausted(spec.id)
    },
  }
  return { run, calls, searches, snapshots, units, repairs, exhausted, abort }
}

test('生成多书读本，同名词按书保留，比较附双边原著，稳定单元可重放', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, async (payload, _spec, _attempt, tools) => {
    if (payload.operation === 'write' && payload.section.id === 'ch01-s1') {
      const draft = ordinary(payload) as { rows: { refs?: string[] }[] }
      draft.rows[0].refs = ['ref-0-0']
      return draft
    }
    if (payload.operation === 'write' && payload.section.mode === 'conclusion') {
      const digest = tools.find(tool => tool.name === 'edit_read_digest')!
      const result = await digest.execute('test-digest', { start: 0 }, undefined, undefined, {} as never)
      const body = JSON.parse((result.content[0] as { text: string }).text)
      assert.equal(body.total, 2)
      assert.ok(body.sections.every((section: any) => section.readings.some((row: any) => row.refs.length === 2)))
    }
    if (payload.operation !== 'compare') return
    const ref = payload.claims[0].refs[0]
    const citation = reading.packs.flatMap(pack => pack.citations).find(item => item.id === ref)!
    const read = tools.find(tool => tool.name === 'edit_read_refs')!
    const found = await read.execute('test-tool', { refs: [ref, 'missing-ref'] }, undefined, undefined, {} as never)
    assert.deepEqual(JSON.parse((found.content[0] as { text: string }).text).map((row: any) => row.quote), [citation.quote])
    const search = tools.find(tool => tool.name === 'edit_find_refs')!
    await search.execute('test-search', { sourceId: citation.sourceId, query: '资本' }, undefined, undefined, {} as never)
    await search.execute('wrong-scope', { sourceId: citation.bookId, query: '资本' }, undefined, undefined, {} as never)
  }, 6200)
  const result = await compileReader(fake.run, outline, reading)
  const { group } = result.bundle
  validateReferences(result.bundle)
  assert.equal(group.id, fake.run.ctx.id)
  assert.equal(group.sample, false)
  assert.equal(group.format, 'reader')
  assert.equal(group.incomplete, false)
  assert.deepEqual(group.chapters.map(chapter => chapter.id), ['ch00', 'ch01', 'ch02', 'ch03'])
  assert.deepEqual(result.coverage.books.map(book => [book.claims, book.covered]), [[2, 2], [2, 2]])
  assert.ok(fake.snapshots.some(report => report.books.every(book => book.covered === 0)))
  const capital = group.concepts.filter(concept => concept.title === '资本')
  assert.equal(capital.length, 2)
  assert.notEqual(capital[0].definition, capital[1].definition)
  assert.deepEqual(capital.map(concept => concept.aliases), [['Capital', '设备资本'], ['Capital', '资产资本']])
  assert.ok(capital.every(concept => concept.example && concept.distinction && concept.citations.length))
  const cross = capital[0].links.find(link => link.to === capital[1].id)!
  assert.equal(cross.type, '不可比')
  assert.ok(cross.explanation)
  assert.deepEqual(cross.citations, ['ref-0-0', 'ref-1-0'])
  const opening = group.chapters[1].blocks[1]
  assert.deepEqual(opening.terms.map(term => opening.text.slice(term.from, term.to)), ['资本门槛', '资本'])
  assert.deepEqual(opening.terms[1].ids, [capital[0].id])
  assert.ok(group.chapters[1].blocks[3].terms.some(term => term.ids.includes(capital[1].id)))
  assert.deepEqual(group.chapters[2].blocks[1].terms[1].ids, capital.map(concept => concept.id))
  assert.ok(group.chapters[1].blocks.some(block => block.kind === 'quote' && block.text === group.citations[block.citations[0]].quote))
  assert.ok(group.chapters[1].blocks.some(block => block.citations.includes('ref-0-0') && block.citations.includes('ref-1-0')))
  assert.ok(fake.searches.length >= 2)
  assert.ok(fake.units.every(unit => unit.role !== 'lexicographer' || unit.dependsOn?.includes(`read-pack-${unit.bookId}`)))
  const requests = fake.calls.length
  assert.deepEqual(await compileReader(fake.run, outline, reading), result)
  assert.equal(fake.calls.length, requests)
})

test('单书读本保留内部的有向前提关系', async t => {
  const { outline, reading } = fixture(1)
  const fake = await fakeRun(t, reading, payload => {
    if (payload.operation === 'allocate') return { assignments: payload.claims.map((claim: any) => ({ claim: claim.id, chapter: 'ch01' })) }
  })
  const result = await compileReader(fake.run, outline, reading)
  assert.equal(result.coverage.books[0].covered, 2)
  assert.ok(result.bundle.group.concepts.some(concept => concept.links.some(link => link.directed && link.type === '前提')))
  assert.ok(result.bundle.group.chapters[2].blocks.some(block => block.citations.length))
  assert.equal(result.bundle.group.incomplete, false)
})

test('正文引用已核实的关系时回填另一侧，导读和小结可用两书直接证据，不生成虚构关系', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, payload => {
    if (payload.operation !== 'write') return
    const draft = ordinary(payload) as { rows: { purpose: string; text?: string; refs?: string[] }[] }
    if (payload.section.mode === 'body') {
      const pair = draft.rows.find(row => row.purpose === 'comparison')!
      assert.equal(pair.refs?.length, 2)
      pair.refs = pair.refs!.slice(1)
      // An example can serve as the transition. The independent reviewer
      // evaluates legibility, not a count of paragraph purpose tags.
      draft.rows.find(row => row.text?.startsWith('假设小店'))!.purpose = 'bridge'
    } else {
      draft.rows.splice(-1, 0, { purpose: 'comparison', text: '两书用词相同，计量对象不同。',
        refs: payload.claims.map((claim: { refs: string[] }) => claim.refs[0]) })
    }
    return draft
  })
  const { bundle: { group } } = await compileReader(fake.run, outline, reading)
  assert.equal(group.incomplete, false)
  for (const chapter of group.chapters) {
    const paragraph = chapter.blocks.find(block => block.text.startsWith('两书用词') || block.text.startsWith('双方定义'))
    assert.equal(new Set(paragraph?.citations.map(ref => group.citations[ref].bookId)).size, 2)
  }
  assert.ok(group.concepts.some(c => c.links.some(l => l.citations?.length === 2)))
})

test('作者省略多条出处时保留整组原句，比较可另带补充材料，括号只去重已经核实的编号', async t => {
  const { outline, reading } = longFixture()
  const book = reading.packs[0]
  book.claims[0].citations.push(book.citations[1].id)
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (spec.sectionId !== 'ch01-s1' || payload.operation !== 'write') return
    const result = ordinary(payload) as { rows: { purpose: string; text?: string; refs?: string[] }[] }
    delete result.rows[1].refs
    const pair = result.rows.find(row => row.purpose === 'comparison')!
    pair.text = '这里有两种计量方式（' + payload.relations[0].id + '）。'
    pair.refs = [payload.claims[0].refs[1]]
    result.rows.find(row => row.purpose === 'example')!.purpose = 'argument'
    result.rows.push({ purpose: 'example', text: '来源不明（@R999）。' })
    return result
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  const rows = bundle.group.chapters[1].blocks
  assert.deepEqual(rows.find(row => row.id === 'ch01-s1-p2')!.citations, book.claims[0].citations)
  assert.equal(rows.find(row => row.kind === 'quote')?.text, book.citations[0].quote)
  const pair = rows.find(row => row.text === '这里有两种计量方式。')!
  assert.deepEqual(new Set(pair.citations), new Set([...book.claims[0].citations, reading.packs[1].citations[0].id]))
  assert.ok(rows.some(row => row.text === '此处待核实'))
  assert.ok(!rows.some(row => row.text.includes('@R')))
  assert.deepEqual(coverage.books.map(b => b.covered), [2, 2])
})

test('复读的长引可涵盖同位置短引，异段重句不能替代命题依据', async t => {
  for (const same of [true, false]) {
    const { outline, reading } = fixture()
    const first = reading.packs[0]
    const [short] = first.citations
    const extended = { ...short, id: 'ref-extended', quote: '记录：' + short.quote, offset: '🧰'.length }
    if (!same) extended.block = reading.sources[0].blocks.push({ ...reading.sources[0].blocks[0] }) - 1
    first.citations.push(extended)
    first.glossary[0].citations = [extended.id]
    const fake = await fakeRun(t, reading, (payload, spec) => {
      if (payload.operation === 'lexicon' && spec.bookId === first.book.id && payload.entries[0].seed) {
        return { concepts: [{ from: 'g1', title: '资本', refs: [extended.id, short.id] }, { from: 'g2' }] }
      }
      if (payload.operation !== 'write' || payload.section.mode !== 'intro') return
      const result = ordinary(payload) as { rows: object[] }
      result.rows.splice(1, 0, { purpose: 'argument', text: '开篇说明生产设备。', claimIds: [payload.claims[0].id], refs: [extended.id] })
      return result
    })
    const { bundle } = await compileReader(fake.run, outline, reading)
    const block = bundle.group.chapters[0].blocks.find(block => block.id === 'ch00-s1-p2')!
    assert.equal(block.text, same ? '开篇说明生产设备。' : '此处待核实')
    if (same) {
      assert.deepEqual(block.citations, [extended.id])
      assert.deepEqual(bundle.group.concepts.find(item => item.bookId === first.book.id && item.title === '资本')?.citations, [extended.id])
    }
  }
})

test('深度段内引文恢复唯一原书字形，未能逐字定位的长句作为转述送审', async t => {
  const { reading, outline } = fixture()
  const original = reading.packs[0].citations[0]
  original.quote = '生產設備需要定期更新。'
  reading.sources[0].blocks[0].text = '🧰记录：' + original.quote
  let verified = false
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (spec.sectionId !== 'ch01-s1') return
    if (payload.operation === 'write') {
      const result = ordinary(payload) as { rows: { text: string }[] }
      result.rows[1].text = '书中说“生产设备需要定期更新”，可理解为“机器有使用期限”。'
      return result
    }
    if (payload.operation === 'review') {
      assert.equal(payload.rows[1].text, '书中说“生產設備需要定期更新”，可理解为机器有使用期限。')
      assert.deepEqual(payload.rows[1].paraphrases, ['机器有使用期限'])
      verified = true
    }
  })
  const { bundle } = await compileReader(fake.run, outline, reading)
  assert.ok(verified)
  assert.equal(bundle.group.citations[original.id].quote, original.quote)
  assert.ok(bundle.group.chapters[1].blocks.some(row => row.text.includes('“生產設備需要定期更新”')))
})

test('审校意见中的原句跨轮可辨，要求补写的核心段必须重新送审，重放不会扣次', async t => {
  const { outline, reading } = longFixture()
  let checked = false
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (spec.sectionId !== 'ch01-s1') return
    if (payload.operation === 'write') {
      const result = ordinary(payload) as { rows: object[] }
      result.rows.splice(2, 1)
      return result
    }
    if (payload.operation === 'review' && !payload.previous.length) {
      assert.equal(payload.books.length, 2)
      return { issues: [{ target: payload.rows[1].id, reason: '请解释 ' + payload.evidence[1].ref + ' 的计量口径。' }] }
    }
    if (payload.operation === 'repair') {
      assert.equal(payload.rows.length, 2)
      assert.match(payload.rows[0].reason, /按市价转让/)
      assert.doesNotMatch(payload.rows[0].reason, /@E\d+/)
      assert.equal(payload.rows[1].text, '')
      assert.equal(payload.rows[1].claimIds.length, 1)
      return { patches: [
        { target: payload.rows[0].id, action: 'keep' },
        { target: payload.rows[1].id, action: 'replace', row: { text: '另一部书以能否按市价转让界定资产。' } },
      ] }
    }
    if (payload.operation === 'review') {
      assert.equal(payload.rows.length, 2)
      assert.ok(payload.rows.some((row: { text: string }) => row.text.includes('能否按市价转让')))
      checked = true
    }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  assert.ok(checked)
  assert.deepEqual(coverage.books.map(b => b.covered), [2, 2])
  const rows = bundle.group.chapters[1].blocks
  assert.ok(rows.at(-2)?.revised && rows.at(-2)?.text.includes('能否按市价转让'))
  assert.match(rows.at(-1)!.text, /^下一节/)
  const calls = fake.calls.length
  await compileReader(fake.run, outline, reading)
  assert.equal(fake.calls.length, calls)
  assert.equal(fake.repairs.get('ch01-s1'), 1)
})

test('补写空段不能被 keep、直引或外部编号冒充为正文', async t => {
  const { outline, reading } = fixture()
  for (const action of ['keep', 'quote', 'foreign']) {
    const fake = await fakeRun(t, reading, (payload, spec) => {
      if (spec.sectionId !== 'ch01-s1') return
      if (payload.operation === 'write') {
        const result = ordinary(payload) as { rows: object[] }
        result.rows.splice(2, 1)
        return result
      }
      if (payload.operation === 'repair') {
        return { patches: [{ target: payload.rows[0].id, action: action === 'keep' ? 'keep' : 'replace',
          row: action === 'quote' ? { kind: 'quote' } : { text: '未核实的论述。', refs: ['@E999'] } }] }
      }
    })
    const { bundle, coverage } = await compileReader(fake.run, outline, reading)
    assert.deepEqual(coverage.books.map(b => b.covered), [2, 1])
    assert.ok(coverage.incomplete)
    assert.equal(fake.repairs.get('ch01-s1'), 2)
    assert.ok(bundle.group.chapters[1].blocks.every(row => row.text && !row.text.includes('未核实的论述')))
  }
})

test('研究读本首次修订撤下唯一论证时，剩余一次机会仅补写缺失命题并独立复审', async t => {
  for (const accept of [false, true]) {
    const { reading } = fixture(1)
    const [pack] = reading.packs
    const [claim] = pack.claims
    const plan = { id: 'ch01-s1', chapterId: 'ch01', mode: 'body' as const,
      title: '生产设备', focus: '资产范围', bridge: '', claimIds: [claim.id], extraIds: [] }
    const draft: SectionDraft = { plan, title: plan.title, gaps: [], withdrawn: [], rows: [{
      id: 'ch01-s1-p1', purpose: 'argument', kind: 'p', text: '超出范围的断言。',
      claimIds: [claim.id], relationIds: [], refs: claim.citations,
    }] }
    const fake = await fakeRun(t, reading, payload => {
      const [row] = payload.rows
      if (payload.operation === 'repair') {
        if (row.text) return { patches: [{ target: row.id, action: 'withdraw' }] }
        assert.deepEqual(row.claimIds, [claim.id])
        return { patches: [{ target: row.id, action: 'replace', row: { text: '本书把生产设备视作资本。' } }] }
      }
      assert.equal(payload.operation, 'review')
      assert.equal(row.text, '本书把生产设备视作资本。')
      return { issues: accept ? [] : [{ target: row.id, reason: '未保留经营条件。' }] }
    })
    const knowledge = { claims: [claim], citations: new Map(pack.citations.map(c => [c.id, c])), concepts: [], gaps: [],
      dependencies: [], archive: { version: 1 as const, entries: [], findings: [], citations: {},
        coverage: { core: 1, complete: 1, written: 0, checked: 1, candidates: 0, processed: 0, findings: 0, bilateral: 0, unresolved: 0 } } }
    const result = await finishSection(fake.run, reading, knowledge, { plan, claims: [claim], relations: [] }, draft,
      [{ target: draft.rows[0].id, reason: '证据不足。' }])
    assert.deepEqual(fake.calls.map(c => c.operation), ['repair', 'repair', 'review'])
    assert.equal(result.rows.length, accept ? 1 : 0)
    assert.equal(result.withdrawn[0].id, draft.rows[0].id)
    if (accept) assert.deepEqual(result.rows[0].refs, claim.citations)
  }
})

test('退出成品的段落保留缺口提示，编审内部编号不会作为读者说明', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, payload => {
    if (payload.operation === 'audit') return { issues: [{ target: 'ch01-s1-p2', reason: '此处将 @E3 误作 @E2 的下文。' }] }
    if (payload.operation === 'repair') return { patches: [{ target: payload.rows[0].id, action: 'withdraw' }] }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  assert.ok(bundle.group.incomplete)
  assert.ok(coverage.gaps.some(gap => gap.includes('依据未通过复核')))
  assert.doesNotMatch(coverage.gaps.join(' '), /@E[23]/)
  const first = coverage.topics?.find(item => item.headingId === 'ch01-s1-head')
  assert.ok(first?.hasGaps)
  assert.ok(!first.argumentIds.includes('ch01-s1-p2'))
  assert.ok(first.argumentIds.includes('ch01-s1-p3'))
  assert.deepEqual(bundle.group.topics, coverage.topics)
  assert.ok(bundle.group.chapters[1].blocks.some(row => row.text === '此处待核实'))
})

test('研究要点只指向终稿，撤掉全部论证后定位本节标题，不以引语或相邻章节补数', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, payload => {
    if (payload.operation === 'audit') return { issues: ['p2', 'p3', 'p4'].map(id =>
      ({ target: 'ch01-s1-' + id, reason: '论断缺少依据。' })) }
    if (payload.operation === 'repair') return { patches: payload.rows.map(({ id }: { id: string }) =>
      ({ target: id, action: 'withdraw' })) }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  const [first, second] = bundle.group.topics!
  assert.deepEqual(first.argumentIds, [])
  assert.ok(first.hasGaps)
  assert.ok(second.argumentIds.length)
  assert.deepEqual(coverage.topics, bundle.group.topics)
  const blocks = bundle.group.chapters.find(chapter => chapter.id === first.chapterId)!.blocks
  assert.equal(blocks.find(block => block.id === first.headingId)?.kind, 'h3')
  const quoted = blocks.find(block => block.kind === 'quote')!
  blocks.push({ id: 'next-head', kind: 'h3', text: '另一节', citations: [], terms: [] },
    { ...quoted, id: 'next-body', kind: 'p' })
  for (const id of [quoted.id, 'ch01-s1-p2', second.argumentIds[0], 'next-body']) {
    first.argumentIds = [id]
    assert.throws(() => validateReferences(bundle), /研究要点无法定位/)
  }
})

test('先通审定稿后写卷末，撤下的论证不经初稿、词卡、引语或工具重新进入结论', async t => {
  const { outline, reading } = fixture()
  const original = reading.packs[0].citations[0]
  const rejected = '只要有资本就不必考虑任何门槛。'
  const corrected = '这里的资本是特定经营条件下的存量。'
  reading.packs[0].claims[0].proposition = rejected
  reading.packs[0].thesis = rejected
  let ending = false
  let rechecked = false
  const fake = await fakeRun(t, reading, async (payload, spec, _attempt, tools) => {
    if (payload.operation === 'audit') {
      assert.equal(ending, false)
      assert.ok(payload.paragraphs.some((item: any) => item.target === 'ch01-s1-p2' && item.text === rejected))
      return { issues: [
        { target: 'ch01-s1-p2', reason: '所述门槛没有依据。' },
        { target: 'ch01-s1-p3', reason: '明确资本的使用范围。' },
        { target: 'ch01-s1-p4', reason: '两侧解释需撤下。' },
      ] }
    }
    if (payload.operation === 'repair') {
      return { patches: payload.rows.map(({ id }: any) => id === 'ch01-s1-p3'
        ? { target: id, action: 'replace', row: { text: corrected } }
        : { target: id, action: 'withdraw' }) }
    }
    if (spec.id === 'edit-review-ch01-s1-1') rechecked = true
    if (payload.operation !== 'write' || payload.section.mode !== 'conclusion') return
    ending = true
    assert.equal(rechecked, true)
    assert.ok(payload.finalReadings.some((row: any) => row.text === corrected))
    assert.ok(!JSON.stringify(payload).includes(rejected))
    assert.ok(!JSON.stringify(payload).includes(original.id))
    const tool = tools.find(item => item.name === 'edit_read_digest')!
    const result = await tool.execute('digest', { start: 0 }, undefined, undefined, {} as never)
    assert.ok(!JSON.stringify(result.content).includes(rejected))
    assert.ok(JSON.stringify(result.content).includes(corrected))
    const refs = tools.find(item => item.name === 'edit_read_refs')!
    const missing = await refs.execute('read', { refs: [original.id] }, undefined, undefined, {} as never)
    assert.equal((missing.content[0] as { text: string }).text, '[]')
    const answer = ordinary(payload) as { rows: any[] }
    answer.rows.push({ purpose: 'argument', text: rejected, refs: [original.id] })
    return answer
  })
  const result = await compileReader(fake.run, outline, reading)
  assert.equal(ending, true)
  assert.ok(result.bundle.group.citations[original.id], '可在正文核对未被撤下的独立原句')
  assert.ok(!JSON.stringify(result.bundle.group.chapters.at(-1)).includes(rejected))
  assert.ok(result.bundle.group.chapters.at(-1)!.blocks.some(row => row.text === '此处待核实'))
  const before = fake.calls.length
  assert.deepEqual(await compileReader(fake.run, outline, reading), result)
  assert.equal(fake.calls.length, before)
})

test('复核只发争议段落，已撤下的段落不再调用模型，同节已核实内容不受影响', async t => {
  const { outline, reading } = fixture()
  let rechecks = 0
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation === 'audit') return { issues: [
      { target: 'ch01-s1-p2', reason: '请再确认作者。' },
      { target: 'ch02-s1-p2', reason: '无法核实，建议撤下。' },
    ] }
    if (payload.operation === 'repair' && spec.sectionId === 'ch02-s1') {
      return { patches: [{ target: payload.rows[0].id, action: 'withdraw' }] }
    }
    if (payload.operation === 'review' && payload.previous?.length) {
      assert.equal(spec.sectionId, 'ch01-s1')
      assert.equal(spec.toolRounds, 1)
      assert.equal(payload.rows.length, 1)
      assert.equal(payload.rows[0].id, payload.previous[0].target)
      rechecks++
      return { issues: [] }
    }
  })
  const result = await compileReader(fake.run, outline, reading)
  assert.equal(rechecks, 1)
  assert.ok(!fake.calls.some(call => call.id === 'edit-review-ch02-s1-1'))
  assert.deepEqual(result.coverage.books.map(b => b.covered), [1, 2])
  assert.equal(result.bundle.group.chapters[2].blocks.find(b => b.id === 'ch02-s1-p2')?.text, '此处待核实')
})

test('全书通审定向修订，结构错误重试耗尽后留下待核实并扣除核心覆盖', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, (payload, spec, attempt) => {
    if (payload.operation === 'audit') return { issues: [
      { target: 'ch01-s1-p2', reason: '本段作者归属需要修正。' },
      { target: 'ch02-s1-p2', reason: '本段前提缺少证据。' },
    ] }
    if (payload.operation === 'repair' && (spec.sectionId === 'ch02-s1' || attempt === 1)) return '{invalid}'
  })
  const result = await compileReader(fake.run, outline, reading)
  assert.equal(fake.repairs.get('ch01-s1'), 2)
  assert.equal(fake.repairs.get('ch02-s1'), 2)
  assert.ok(fake.exhausted.has('edit-repair-ch02-s1-1'))
  assert.ok(fake.calls.some(call => call.id === 'edit-review-ch01-s1-1'))
  const fixed = result.bundle.group.chapters[1].blocks.find(block => block.id === 'ch01-s1-p2')
  const withheld = result.bundle.group.chapters[2].blocks.find(block => block.id === 'ch02-s1-p2')
  assert.equal(fixed?.text, '已说明作者对结论的限定。')
  assert.equal(fixed?.revised, true)
  assert.equal(fixed?.edited, undefined)
  assert.equal(withheld?.text, '此处待核实')
  assert.deepEqual(withheld?.citations, [])
  assert.deepEqual(result.coverage.books.map(book => book.covered), [1, 2])
  assert.ok(result.coverage.incomplete && result.bundle.group.incomplete)
  assert.ok(result.coverage.gaps.some(gap => gap.includes('核心命题未写入')))
})

test('非结构失败等待同批单元收尾并向上抛出，零证据不成书', async t => {
  const { outline, reading } = fixture()
  const upstream = new Error('模拟服务中断')
  let drained = false
  const fake = await fakeRun(t, reading, async (payload, spec) => {
    if (payload.operation !== 'lexicon') return
    if (spec.bookId === reading.books[0].id) throw upstream
    await new Promise(resolve => setImmediate(resolve))
    drained = true
  })
  await assert.rejects(compileReader(fake.run, outline, reading), error => error === upstream)
  assert.equal(drained, true)
  for (const pack of reading.packs) pack.citations = []
  const empty = await fakeRun(t, reading)
  await assert.rejects(compileReader(empty.run, outline, reading), UnitExhausted)
  assert.equal(empty.units.some(unit => unit.id === 'edit-publish'), false)
  assert.equal(empty.snapshots.at(-1)?.incomplete, true)
})

test('比较服务中断后重放已缓存工序并恢复成书', async t => {
  const { outline, reading } = fixture()
  const upstream = new Error('比较会话中断')
  let available = false
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (!available && payload.operation === 'compare' && spec.sectionId === 'ch01-s1') throw upstream
  })
  await assert.rejects(compileReader(fake.run, outline, reading), error => error === upstream)
  assert.equal(fake.units.some(unit => unit.id === 'edit-publish'), false)
  const calls = fake.calls.length
  available = true
  const result = await compileReader(fake.run, outline, reading)
  assert.ok(result.bundle.group.chapters[1].blocks.some(block => block.citations.length === 2))
  assert.ok(fake.calls.slice(calls).some(call => call.id === 'edit-compare-ch01-s1'))
  assert.equal(fake.calls.slice(calls).some(call => call.operation === 'lexicon' || call.operation === 'allocate'), false)
})

test('错用同侧出处的比较降级为缺口，正文零可核验论证时拦截发布', async t => {
  const { outline, reading } = fixture()
  const invalidCompare = await fakeRun(t, reading, payload => {
    if (payload.operation !== 'compare') return
    const normal = ordinary(payload) as { relations: { leftRef: string; rightRef: string }[] }
    return { relations: normal.relations.map(item => ({ ...item, rightRef: item.leftRef })) }
  })
  const result = await compileReader(invalidCompare.run, outline, reading)
  assert.ok(invalidCompare.exhausted.has('edit-compare-ch01-s1'))
  assert.ok(result.coverage.gaps.some(gap => gap.includes('论证对照未能核实')))
  assert.ok(result.bundle.group.concepts.every(concept => !concept.links.length))
  const noBody = await fakeRun(t, reading, payload => {
    if (payload.operation === 'write' && payload.section.mode === 'body') return '{}'
  })
  await assert.rejects(compileReader(noBody.run, outline, reading), /终稿没有已核验的原著论证/)
  assert.equal(noBody.units.some(unit => unit.id === 'edit-publish'), false)
  assert.ok(noBody.snapshots.at(-1)?.books.every(book => book.covered === 0))
})

test('短上下文用局部编号往返工具和模型，书号、证据偏移、直引及自由文本保持原样', async t => {
  const { outline, reading } = longFixture()
  const original = reading.packs[0].citations[0]
  const punctuation = `这里讨论术语“资本”，保留标识 ${original.id} 与 @E1。`
  let exactQuoteInTool = false
  let checkedDigest = false
  let checkedRepair = false
  async function tool(tools: Tools, name: string, input: object) {
    const definition = tools.find(item => item.name === name)!
    const result = await definition.execute('local-fake', input, undefined, undefined, {} as never)
    return JSON.parse((result.content[0] as { text: string }).text)
  }
  const fake = await fakeRun(t, reading, async (payload, spec, _attempt, tools) => {
    if (payload.operation === 'lexicon') {
      assert.match(payload.book.id, /^@B\d+$/)
      return { concepts: payload.entries.flatMap(({ seed }: { seed?: { id: string; title: string } }) => seed ? [{
        seedId: seed.id, aliases: seed.title === '资本' ? ['capital', ' Capital ', null, ''] : [],
        example: '假设一家店买了一台设备。', distinction: '适用范围由该书规定。',
      }] : []) }
    }
    if (payload.operation === 'layout') {
      const book = await tool(tools, 'edit_read_book_map', { book: 1, start: 0 })
      assert.equal(book.bookId, payload.books[0].bookId)
      assert.match(book.bookId, /^@B\d+$/)
      const { chapters } = ordinary(payload) as { chapters: { title: string; question: string }[] }
      return { chapters: chapters.map(({ title, question }) => ({ title, question })) }
    }
    if (payload.operation === 'allocate') {
      assert.ok(payload.claims.every((claim: { id: string }) => /^@C\d+$/.test(claim.id)))
      return { chapters: payload.claims.map((claim: { topic: string }) => payload.chapters[claim.topic === '资本' ? 0 : 1].id) }
    }
    if (payload.operation === 'compare') {
      const claim = payload.claims[0]
      assert.match(claim.id, /^@C\d+$/)
      assert.match(claim.bookId, /^@B\d+$/)
      assert.match(payload.concepts[0].id, /^@T\d+$/)
      const ref = claim.refs[0]
      assert.match(ref, /^@E\d+$/)
      const quotes = await tool(tools, 'edit_read_refs', { refs: [ref, original.id, claim.bookId] })
      assert.equal(quotes.length, 1)
      assert.equal(quotes[0].ref, ref)
      assert.equal(quotes[0].bookId, claim.bookId)
      assert.match(quotes[0].sourceId, /^@S\d+$/)
      assert.deepEqual(await tool(tools, 'edit_find_refs', { sourceId: claim.bookId, query: '@E1' }), [])
      assert.deepEqual(await tool(tools, 'edit_find_refs', { sourceId: original.sourceId, query: '@E1' }), [])
      const hits = await tool(tools, 'edit_find_refs', { sourceId: quotes[0].sourceId, query: '@E1' })
      assert.ok(hits.some((hit: { ref: string }) => hit.ref === ref))
      if (quotes[0].quote.includes('**@E1**')) {
        assert.equal(quotes[0].quote, original.quote)
        exactQuoteInTool = true
      }
      const response = ordinary(payload) as { relations: { leftRef?: string; rightRef?: string }[] }
      return { relations: response.relations.map(({ leftRef: _left, rightRef: _right, ...rest }) => rest) }
    }
    if (payload.operation === 'write') {
      if (payload.section.mode === 'conclusion') {
        const digest = await tool(tools, 'edit_read_digest', { start: 0 })
        assert.ok(digest.sections[0].readings[0].refs.every((ref: string) => /^@E\d+$/.test(ref)))
        checkedDigest = true
      }
      const draft = ordinary(payload) as { rows: { kind?: string; purpose: string; text?: string; refs?: string[] }[] }
      for (const row of draft.rows) {
        if (row.purpose === 'argument' || row.purpose === 'comparison') delete row.refs
      }
      delete draft.rows[0].kind
      if (spec.sectionId === 'ch01-s1') draft.rows[0].text = punctuation
      return { rows: draft.rows }
    }
    if (payload.operation === 'review' && spec.sectionId === 'ch01-s1') {
      const page = await tool(tools, 'edit_read_section', { sectionId: payload.sectionId, start: 4 })
      const quote = page.rows.find((row: { kind: string }) => row.kind === 'quote')
      assert.equal(quote.text, original.quote)
      assert.match(quote.refs[0], /^@E\d+$/)
      assert.deepEqual(await tool(tools, 'edit_read_section', { sectionId: 'absent', start: 0 }), {})
    }
    if (payload.operation === 'audit') {
      const target = payload.sections.flatMap((section: { targets: string[] }) => section.targets)
        .find((target: string) => target === 'ch01-s1-p2')
      return { issues: target ? [{ target }] : [] }
    }
    if (payload.operation === 'repair') {
      assert.match(payload.rows[0].refs[0], /^@E\d+$/)
      assert.match(payload.rows[0].claimIds[0], /^@C\d+$/)
      checkedRepair = true
      return { patches: [{ target: payload.rows[0].id, action: 'replace', row: { text: '设备经营一书给出设备资本的适用范围。' } }] }
    }
  }, 3400)
  const result = await compileReader(fake.run, outline, reading)
  validateReferences(result.bundle)
  const group = result.bundle.group
  assert.ok(exactQuoteInTool && checkedDigest && checkedRepair)
  assert.ok(fake.searches.includes(original.sourceId))
  assert.ok(fake.units.some(unit => unit.id.startsWith('edit-plan-map') &&
    JSON.stringify(unit.input).includes(reading.packs[0].claims[0].id)))
  assert.equal(group.incomplete, false)
  assert.deepEqual(result.coverage.books.map(book => [book.claims, book.covered]), [[2, 2], [2, 2]])
  assert.equal(group.chapters[1].blocks[1].text, punctuation)
  assert.equal(group.chapters[1].blocks[2].revised, true)
  assert.equal(group.chapters[1].blocks[2].edited, undefined)
  assert.deepEqual(group.chapters[1].blocks[2].citations, [original.id])
  assert.ok(group.chapters[1].blocks.some(block => block.kind === 'quote' && block.text === original.quote))
  assert.deepEqual(group.citations[original.id], original)
  assert.ok(group.concepts.some(concept => concept.links.some(link =>
    link.citations?.includes(original.id) && link.citations?.includes(reading.packs[1].citations[0].id))))
  assert.deepEqual(group.concepts.find(concept => concept.title === '资本')?.aliases, ['Capital', '设备资本'])
})

test('局部坏引文与修订不拖累同批有效内容，缺口和剩余覆盖如实保留', async t => {
  const { outline, reading } = fixture()
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation === 'compare' && spec.sectionId === 'ch01-s1') {
      const result = ordinary(payload) as { relations: { leftRef: string }[] }
      return { relations: [...result.relations, { ...result.relations[0], leftRef: '@E999' }] }
    }
    if (payload.operation === 'write' && spec.sectionId === 'ch02-s1') {
      const result = ordinary(payload) as { rows: object[] }
      result.rows.splice(-1, 0, { purpose: 'example', text: '伪造原著内容', refs: ['@E999'] })
      return result
    }
    if (payload.operation === 'audit') {
      const targets = payload.sections.flatMap((section: { targets: string[] }) => section.targets)
      return { issues: ['ch01-s1-p2', 'ch01-s1-p3'].filter(target => targets.includes(target))
        .map(target => ({ target, reason: '核对本段归属。' })) }
    }
    if (payload.operation === 'repair') {
      return { patches: payload.rows.map((row: { id: string }) => ({ target: row.id, action: 'replace',
        row: row.id.endsWith('-p2') ? { text: '给首个主张加上准确归属。' } : { refs: ['@E999'] } })) }
    }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  assert.equal(fake.calls.filter(call => call.id === 'edit-compare-ch01-s1').length, 1)
  assert.equal(fake.calls.filter(call => call.id === 'edit-write-ch02-s1').length, 1)
  assert.equal(fake.repairs.get('ch01-s1'), 2)
  assert.ok(bundle.group.chapters[1].blocks.some(block => block.revised && !block.edited && block.citations.includes('ref-0-0')))
  assert.ok(bundle.group.chapters[1].blocks.some(block => block.id === 'ch01-s1-p3' && block.text === '此处待核实'))
  assert.ok(bundle.group.chapters[2].blocks.some(block => block.text === '此处待核实'))
  assert.ok(bundle.group.chapters[2].blocks.every(block => !block.text.includes('伪造原著') && !block.citations.includes('@E999')))
  assert.ok(bundle.group.concepts.some(concept => concept.links.length))
  assert.deepEqual(coverage.books.map(book => book.covered), [2, 1])
  assert.ok(coverage.incomplete)
})

test('命题编号误入词条或出处字段时只解析当前批可确定的原句', async t => {
  for (const limit of [3400, 24000]) {
    const { outline, reading } = longFixture()
    for (const pack of reading.packs) pack.glossary = pack.glossary.slice(0, 1)
    let checkedMixed = 0
    const fake = await fakeRun(t, reading, (payload, spec) => {
      if (payload.operation !== 'lexicon') return
      const entries = payload.entries as { seed?: { id: string; refs: string[] }; claim?: { id: string; refs: string[] } }[]
      const seed = entries.find(row => row.seed)?.seed
      const claim = entries.find(row => row.claim)?.claim
      if (!seed || !claim) return { concepts: [] }
      assert.match(claim.id, /^@C\d+$/)
      assert.equal(seed.refs[0], claim.refs[0])
      const raw = reading.packs.find(pack => pack.book.id === spec.bookId)!.citations[0]
      assert.ok(payload.evidence.some((item: { ref: string; quote: string }) => item.ref === claim.refs[0] && item.quote === raw.quote))
      checkedMixed++
      return `{"concepts":[{"from":"${seed.id}","refs":["${seed.refs[0]}","${claim.id}"],"distinction":"把"市值"与其他口径分开。"},
        {"seedId":"${claim.id}","title":"书中计量对象","definition":"按原句明确计量所针对的对象。","refs":["${claim.id}"]}]}`
    }, limit)
    const { bundle, coverage } = await compileReader(fake.run, outline, reading)
    assert.equal(checkedMixed, 2)
    assert.equal(coverage.incomplete, false)
    assert.ok(bundle.group.concepts.some(concept => concept.distinction === '把"市值"与其他口径分开。'))
    const derived = bundle.group.concepts.filter(concept => concept.title === '书中计量对象')
    assert.deepEqual(derived.map(concept => concept.citations), reading.packs.map(pack => [pack.citations[0].id]))
    validateReferences(bundle)
  }
})

test('词卡重复给出明确出处可修复，多锚点歧义和越界编号仍留缺口', async t => {
  const { outline, reading } = longFixture()
  for (const pack of reading.packs) {
    pack.glossary = pack.glossary.slice(0, 1)
    pack.claims[0].citations.push(pack.citations[1].id)
  }
  const fake = await fakeRun(t, reading, payload => {
    if (payload.operation !== 'lexicon') return
    const seed = payload.entries[0].seed
    const { id, refs } = payload.entries[1].claim
    return { concepts: [
      { from: seed.id, refs: [refs[0], id], example: '设例，用不同量来对照。' },
      { seedId: id, title: '有明确出处', definition: '解释所量对象。', refs: [refs[0], id] },
      { from: id, title: '不能猜出处', definition: '缺两个候选出处中的选择。', refs: [id] },
      { seedId: '@C999', title: '不存在的来源', definition: '未知编号即使伴随真出处也不能用。', refs: [refs[0]] },
      { from: id, title: '混入假锚点', definition: '已给出处仍不能掩盖越界。', refs: [refs[0], '@E999'] },
    ] }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  assert.equal(fake.calls.filter(call => call.operation === 'lexicon').length, 2)
  assert.equal(bundle.group.concepts.filter(concept => concept.title === '有明确出处').length, 2)
  assert.ok(bundle.group.concepts.every(concept => !['不能猜出处', '不存在的来源', '混入假锚点'].includes(concept.title)))
  assert.ok(coverage.gaps.some(gap => gap.includes('概念的例子和边界有待核实')))
  assert.deepEqual(coverage.books.map(book => book.covered), [2, 2])
})

test('词卡撤回可按唯一 id 定位，冲突编号不得撤下有效词义，读者看到术语而非批次', async t => {
  const { reading } = longFixture()
  const [first] = reading.packs
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation === 'lexicon' && spec.bookId === first.book.id && payload.entries[0].seed) {
      return { concepts: [{ from: 'g1' }, { from: 'g2' }],
        removed: [{ id: 'g1' }, { id: 'g2', from: 'g1' }, 'g99'] }
    }
  })
  const result = await extractKnowledge(fake.run, reading)
  assert.deepEqual(result.concepts.filter(c => c.bookId === first.book.id).map(c => c.title), ['资本门槛'])
  assert.ok(result.gaps.some(gap => gap.message.includes('「资本」') && gap.message.includes('已撤下')))
  assert.ok(result.gaps.every(gap => !/第 \d+ 批|g99/.test(gap.message)))
})

test('结构化撤回优先，已撤词义不能由遗漏回退或另一批同义词卡补回', async t => {
  const { reading } = longFixture()
  const [first, second] = reading.packs
  const [ref] = first.citations
  const unsupported = { title: '踧踖', definition: '指仪容恭敬。', aliases: [], citations: [ref.id] }
  first.glossary = [
    ...Array.from({ length: 12 }, (_, index) => ({
      title: `候选${index + 1}`, definition: '出处尚不支持这一旧释义。', aliases: [], citations: [ref.id],
    })),
    { ...unsupported, title: '旧释异名' }, unsupported,
    { title: '设备', definition: ref.quote, aliases: [], citations: [ref.id] },
  ]
  first.glossary[0] = { ...unsupported, title: '另一条踧踖旧释' }
  second.glossary[0] = { ...second.glossary[0], title: '踧踖', definition: '另一部书的词义。' }
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation !== 'lexicon' || spec.bookId !== first.book.id) return
    const seeds = payload.entries.flatMap((entry: { seed?: { id: string } }) => entry.seed ? [entry.seed] : [])
    if (seeds.some((seed: { id: string }) => seed.id === 'g14')) {
      return { removed: [{ from: 'g14', reason: '所给原句不含「踧踖」，暂撤。' },
        { from: 'g2', reason: '这个编号不在当前批。' }, { from: '@B1', reason: '书号不是词卡。' }] }
    }
    if (seeds.some((seed: { id: string }) => seed.id === 'g1')) return { concepts: [{ from: 'g1' }] }
    return { concepts: [] }
  }, 3400)
  const result = await extractKnowledge(fake.run, reading)
  const local = result.concepts.filter(concept => concept.bookId === first.book.id)
  assert.deepEqual(local.map(concept => concept.title), ['设备'])
  assert.equal(local[0].definition, ref.quote)
  assert.ok(result.concepts.some(concept => concept.bookId === second.book.id && concept.title === '踧踖'))
  assert.ok(result.gaps.some(gap => gap.bookId === first.book.id && gap.message.includes('已撤下')))
  assert.ok(result.gaps.every(gap => !gap.message.includes('g14') && !gap.message.includes('@B1')))
  assert.equal(fake.calls.filter(call => call.id === `edit-lex-${first.book.id}-7`).length, 1)
})

test('兼容原实跑的撤回措辞与出处尾注，保留锚点和原文中的真实编号字样', async t => {
  const { reading } = longFixture()
  const pack = reading.packs[0]
  const [first, second] = pack.citations
  const literalName = '设备代号（@E2）'
  second.quote = `名称「${literalName}」为原著所用。`
  const block = reading.sources[0].blocks[second.block]
  block.text = block.text.slice(0, second.offset) + second.quote
  pack.glossary = [
    { title: '周而不比', definition: '这是需要重新核实的旧定义。', aliases: [], citations: [first.id] },
    { title: '仁', definition: '不能仅以专才判定一种完整德行。', aliases: [], citations: [second.id] },
    { title: '器', definition: '孔子以瑚琏喻子贡。', aliases: [], citations: [second.id] },
    { title: literalName, definition: second.quote, aliases: [], citations: [second.id] },
  ]
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation !== 'lexicon' || spec.bookId !== pack.book.id) return
    return { concepts: payload.entries.flatMap((row: { seed?: { id: string; title: string; refs: string[] } }) => {
      const seed = row.seed
      if (!seed) return []
      const ref = seed.refs[0]
      const base = { from: seed.id, refs: [ref] }
      if (seed.title === '周而不比') return [{ ...base,
        definition: '暂未找到相关原诗。', distinction: `现有材料未收录该句，无法由 ${ref} 直接验证，需撤下或补录正确原句。` }]
      if (seed.title === '器') return [{ ...base,
        distinction: '虽然旧义有解释价值，但原 seed 定义中「孔子以瑚琏喻子贡」在现有证据中无法验证，应标记为待补出处。' }]
      if (seed.title === '仁') return [{ ...base, example: `原书举到专才（${ref}），如 ${ref}「${literalName}」所示。`,
        distinction: '原文没有解释怎样练成这种德行。' }]
      return [{ ...base, title: literalName, definition: second.quote, example: `阅原句（${ref}）。`, distinction: '未知证据（@E999）' }]
    }) }
  })
  const result = await extractKnowledge(fake.run, reading)
  const cards = result.concepts.filter(concept => concept.bookId === pack.book.id)
  assert.deepEqual(cards.map(concept => concept.title), ['仁', literalName])
  assert.equal(cards[0].example, `原书举到专才，如原文「${literalName}」所示。`)
  assert.deepEqual(cards[0].citations, [second.id])
  assert.equal(cards[1].definition, second.quote)
  assert.equal(cards[1].example, '阅原句。')
  assert.equal(cards[1].distinction, undefined)
  assert.deepEqual(result.citations.get(second.id), second)
  assert.ok(result.gaps.some(gap => gap.message.includes('已撤下')))
})

test('同书同证同释合并且保留别名，不合并同名异义或异书词卡', async t => {
  const { reading } = longFixture()
  const [first, second] = reading.packs
  const [a, b] = first.citations
  const definition = '只计入能够持续生产的设备。'
  first.glossary = [
    { title: '资本', definition, aliases: ['设备资本'], citations: [a.id, b.id] },
    { title: '生产资本', definition, aliases: ['生产性资产'], citations: [b.id, a.id] },
    { title: '资本', definition: '另一义指可出售的物件。', aliases: ['市价资本'], citations: [a.id, b.id] },
  ]
  second.glossary = [{ title: '资本', definition, aliases: [], citations: [second.citations[0].id] }]
  const fake = await fakeRun(t, reading)
  const { concepts } = await extractKnowledge(fake.run, reading)
  assert.equal(concepts.length, 3)
  assert.equal(concepts.filter(concept => concept.bookId === first.book.id && concept.title === '资本').length, 2)
  assert.deepEqual(concepts[0].aliases, ['设备资本', '生产资本', '生产性资产'])
  assert.ok(concepts.some(concept => concept.bookId === second.book.id && concept.definition === definition))
})

test('旧析词记录热重放不重跑模型，过滤旧的缺证回填', async t => {
  const { reading } = fixture(1)
  const [pack] = reading.packs
  const [a, b] = pack.citations
  const fake = await fakeRun(t, reading)
  const run = fake.run
  const realUnit = run.unit
  run.unit = async <T>(spec: UnitSpec, execute: (ctx: CompositionContext, attempt: number) => Promise<T>): Promise<T> => {
    if (spec.id !== `edit-lex-${pack.book.id}-1`) return realUnit(spec, execute)
    assert.deepEqual(spec.input, { entries: ['g1', 'g2', 'c1'], selector: 'from' })
    const unitId = spec.id
    return { unitId, failed: true, concepts: [
      { id: `${unitId}-1`, bookId: pack.book.id, title: '资本', definition: a.quote, aliases: ['Capital'], citations: [a.id], links: [] },
      { id: `${unitId}-seed-1`, bookId: pack.book.id, title: '无依据回填', definition: '原句不包含此解释。', aliases: [], citations: [b.id], links: [] },
    ] } as T
  }
  const result = await extractKnowledge(run, reading)
  assert.deepEqual(result.concepts.map(concept => concept.title), ['资本'])
  assert.deepEqual(result.concepts[0].citations, [a.id])
  assert.ok(!fake.calls.some(call => call.id === `edit-lex-${pack.book.id}-1`))
})

test('比较可直接使用两侧已给词义，拒绝串侧锚点且说明不露编号', async t => {
  const { outline, reading } = longFixture()
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation !== 'compare' || spec.sectionId !== 'ch01-s1') return
    const [left, right] = payload.concepts.filter((concept: { title: string }) => concept.title === '资本')
    const good = { left: left.id, right: right.id, leftRef: left.refs[0], rightRef: right.refs[0], type: '不可比',
      explanation: `${left.id.slice(1)} 的范围与 ${right.id} 不同，计量前提不同。` }
    return { relations: [good, { ...good, rightRef: good.leftRef, explanation: '伪造双侧出处。' }] }
  })
  const { bundle, coverage } = await compileReader(fake.run, outline, reading)
  const concept = bundle.group.concepts.find(concept => concept.bookId === reading.books[0].id && concept.title === '资本')!
  const linked = concept.links.find(link => link.type === '不可比')!
  assert.deepEqual(linked.citations, reading.packs.map(pack => pack.citations[0].id))
  assert.match(linked.explanation!, /设备经营.*资产定价/u)
  assert.doesNotMatch(linked.explanation!, /@?T\d+|伪造/u)
  assert.ok(coverage.gaps.some(gap => gap.includes('论证对照未能核实')))
})

test('窄题规划仍携带各书主线，确认要点各有正文落点，孤立漏字段可由唯一锚点补回', async t => {
  const { outline, reading } = fixture()
  const additional = { title: '维护费用', question: '怎样区分维护和取得成本？', bookIds: [reading.books[1].id] }
  outline.sections.push(additional)
  const seen = new Map<string, string[]>()
  const fake = await fakeRun(t, reading, (payload, spec) => {
    if (payload.operation === 'layout') {
      assert.ok(payload.books.every((book: { thesis?: string; spine?: string[] }) => book.thesis && book.spine?.length))
      assert.equal(payload.requested[2].question, additional.question)
      const result = ordinary(payload) as { chapters: Record<string, unknown>[] }
      result.chapters[0].checkpoints = [1]
      result.chapters[1].checkpoints = [1, 3]
      return result
    }
    if (payload.operation !== 'write' || payload.section.mode !== 'body') return
    seen.set(spec.sectionId!, (payload.section.requested ?? []).map((row: { question: string }) => row.question))
    if (spec.sectionId !== 'ch01-s1') return
    const result = ordinary(payload) as { rows: { purpose: string; claimIds?: string[]; relationIds?: string[] }[] }
    delete result.rows.find(row => row.purpose === 'argument')!.claimIds
    delete result.rows.find(row => row.purpose === 'comparison')!.relationIds
    return result
  }, 3400)
  const { coverage } = await compileReader(fake.run, outline, reading)
  assert.deepEqual([...seen.values()].flat().sort(), outline.sections.map(section => section.question).sort())
  assert.ok(seen.get('ch02-s1')?.includes(additional.question))
  assert.deepEqual(coverage.topics?.map(point => point.question), outline.sections.map(section => section.question))
  assert.equal(coverage.topics?.[2].chapterId, 'ch02')
  assert.ok(coverage.topics?.every(point => point.argumentIds.length && !point.hasGaps))
  assert.deepEqual(coverage.books.map(book => book.covered), [2, 2])
  assert.equal(coverage.incomplete, false)
})

test('3400 字符预算容纳长论证卡与九章要点，所有核心命题仍入稿', async t => {
  const { outline, reading } = longFixture()
  const detail = '这里的解释需要兼顾论证前提、反例与适用条件。'
  for (const pack of reading.packs) {
    pack.thesis += detail.repeat(12)
    pack.argumentSpine = [detail.repeat(12), detail.repeat(10)]
    for (const claim of pack.claims) {
      claim.proposition += detail.repeat(12)
      claim.premises = Array.from({ length: 5 }, () => detail.repeat(5))
      claim.argument = detail.repeat(12)
      claim.scope = detail.repeat(12)
      claim.counter = detail.repeat(12)
    }
  }
  const chapters = Array.from({ length: 9 }, (_, index) => ({
    title: `第${index + 1}章 ${'可验证的具体解释'.repeat(7)}`,
    question: `疑问${index + 1} ${detail.repeat(5)}`,
    mechanism: detail.repeat(8),
    checkpoints: [index + 1],
  }))
  outline.sections = chapters.map(({ title, question }) => ({ title, question }))
  const fake = await fakeRun(t, reading, payload => payload.operation === 'layout' ? { chapters } : undefined, 3400)
  const { coverage, bundle } = await compileReader(fake.run, outline, reading)
  assert.deepEqual(coverage.books.map(book => book.covered), [2, 2])
  assert.equal(bundle.group.chapters.length, 11)
  assert.equal(coverage.incomplete, false)
})
