import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { CompositionContext, Manuscript, Outline } from '../shared/commission.js'
import type { ResearchCoverage } from '../shared/research.js'
import { InvalidReply } from '../server/composition/schema.js'
import { UnitExhausted } from '../server/research/contract.js'
import type { ResearchRun, UnitSpec } from '../server/research/contract.js'
import { extract } from '../server/research/evidence.js'
import { bookQuestions, proposeDeep, readBooks } from '../server/research/index.js'
import type { Passage } from '../server/research/passages.js'

const question = '为什么雨后开窗？'
const quote = '水汽循冷面凝结。'
const bounded = (output: unknown) => '本次研读完成。\n```json\n' + JSON.stringify({ data: output }) + '\n```'
const file = (id: string, blocks: Manuscript['blocks']): Manuscript => ({ id, bookId: id, title: `稿 ${id}`, blocks })
const book = (source: Manuscript) => ({ id: source.id, title: source.title, author: '甲' })
const context = (sources: Manuscript[], complete: CompositionContext['complete']): CompositionContext => ({
  id: 'group', question, books: sources.map(book), sources, maxInputChars: 5200, maxTokens: 2048,
  complete, search: async () => [],
})
const plan = (...books: Outline['books']): Outline => ({ title: '观察和推理', question, books,
  sections: [{ title: '潮湿和通风', question }] })

type FakeModel = (spec: UnitSpec, attempt: number, payload: Record<string, unknown>,
  tools: Parameters<CompositionContext['complete']>[3]) => string | Promise<string>

function fakeRun(sources: Manuscript[], directory: string, model: FakeModel, search?: CompositionContext['search']) {
  const calls: { spec: UnitSpec; attempt: number }[] = []
  const updates: ResearchCoverage[] = []
  const ctx = context(sources, async () => { throw new Error('Model call outside a research unit') })
  if (search) ctx.search = search
  const run: ResearchRun = {
    ctx, signal: new AbortController().signal,
    async unit(spec, execute) {
      const path = join(directory, `${spec.id}.json`)
      const replayed = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (replayed) return JSON.parse(replayed)
      for (let attempt = 1; attempt <= 2; attempt++) {
        const stage: CompositionContext = { ...ctx, complete: async (system, prompt, legacyId, tools) => {
          assert.equal(legacyId, undefined)
          assert.ok(system.length + prompt.length <= ctx.maxInputChars)
          calls.push({ spec, attempt })
          const result = await model(spec, attempt, JSON.parse(prompt), tools)
          assert.ok(result.length < 1800, 'fake reply should resemble a small production response')
          return result
        } }
        try {
          const result = await execute(stage, attempt)
          await writeFile(path, JSON.stringify(result))
          return JSON.parse(JSON.stringify(result))
        } catch (error) {
          if (!(error instanceof InvalidReply)) throw error
        }
      }
      throw new UnitExhausted(spec.id)
    },
    coverage: value => updates.push(structuredClone(value)),
  }
  return { run, calls, updates }
}

const guide = (refs: string[]) => bounded({ thesis: '通风可以带走水汽。', overview: '先观察冷面，再对照通风时的变化。',
  argumentSpine: ['观察凝结', '分析触发条件', '核对通风的作用'], notes: Array.from({ length: 6 }, () => ({ text: '需要关注凝结的条件。', refs })) })

function evidence(row: Passage, offset: number | undefined, text = quote) {
  return bounded({ summary: '从观察过渡到机制。', claims: [{ topic: '冷面凝结', proposition: '遇冷时水汽可能凝结。',
    premises: ['空气中有水汽'], argument: '湿空气经过温度较低的表面。', scope: '降温至露点时',
    counter: '加热后该条件不再满足。', voice: 'author', core: true, anchors: [{ sourceId: row.sourceId, block: row.block, quote: text, offset }] }],
  terms: [{ title: '露点', definition: '水汽开始凝结的温度。', aliases: ['dew point'], claim: 1 }],
  questions: ['自然通风什么时候更有效？'], focus: { question: '核对湿空气的适用条件。', block: row.block, query: '水汽' } })
}

const model: FakeModel = (spec, _attempt, payload) => {
  if (payload.operation === 'choose_rereads') return bounded({ blocks: [] })
  if (spec.id.startsWith('read-guide-')) return guide((payload.evidence as { ref: string }[]).slice(0, 2).map(item => item.ref))
  if (spec.role === 'synthesizer') return bounded({ summary: '归纳各部分：凝结取决于温度和水汽。', refs: [] })
  const rows = payload.passages as Passage[]
  const row = rows.find(row => row.text.includes(quote))
  return row ? evidence(row, row.from + row.text.lastIndexOf(quote)) : bounded({ summary: '此段继续描述观察。', claims: [] })
}

test('deep proposal preserves the narrow question, physical assignment and logical references', async () => {
  const sources = ['volume-a', 'volume-b', 'guide'].map(id => file(id, [{ text: `样本 ${id}` }]))
  let duplicate = false
  const previous = plan({ bookId: 'volume-a', role: '旧分工', sourceIds: ['volume-a', 'volume-b'], auxiliaryIds: ['guide'] })
  const ctx = context(sources, async (_system, prompt) => {
    const input = JSON.parse(prompt)
    assert.equal(input.feedback, '保留第二卷，附录另标。')
    assert.deepEqual(input.previous.books[0].sourceIds, ['b1', 'b2'])
    assert.equal(input.samples.length, 3)
    return bounded({ title: '两卷的研究计划', question: '故意改宽的问题',
      books: [{ bookId: 'b1', title: '潮湿观察', author: '甲', mainQuestion: '水汽何时会凝结？', role: '第一卷观察，第二卷解释',
        sourceIds: ['b1', 'b2'], auxiliaryIds: [duplicate ? 'b2' : 'b3'], scope: 'excerpt' }],
      sections: [{ title: '观察与解释', question: '两卷如何推进？', bookIds: ['b1'] }] })
  })
  const outline = await proposeDeep(ctx, previous, '保留第二卷，附录另标。')
  assert.equal(outline.question, question)
  assert.equal(outline.books[0].role, '水汽何时会凝结？ 第一卷观察，第二卷解释')
  assert.deepEqual(outline.books[0].sourceIds, ['volume-a', 'volume-b'])
  assert.deepEqual(outline.books[0].auxiliaryIds, ['guide'])
  assert.deepEqual(outline.sections[0].bookIds, ['volume-a'])
  duplicate = true
  await assert.rejects(proposeDeep(ctx, previous, '保留第二卷，附录另标。'), InvalidReply)
})

test('先独立看长稿样本，再带入窄问题拟纲。识别结果不增加确认且能重放', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-book-lines-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const source = file('a', [{ text: '文章开头。' + '全文谈气候、生活和物候。'.repeat(150) + '文章结尾。' }])
  const line = { id: 'b1', question: '气候与生活有什么关系？' }
  const adapted = fakeRun([source], directory, (spec, _attempt, input, tools) => {
    assert.equal(spec.id, 'plan-books')
    assert.equal(tools, undefined)
    assert.ok(!JSON.stringify(input).includes(question))
    assert.ok(!JSON.stringify(input).includes(source.blocks[0].text))
    return bounded({ lines: [line, { id: 'b1', question: '重复' }, { id: 'b2', question: '越界' }] })
  })
  const opening = await bookQuestions(adapted.run)
  assert.deepEqual(opening, [line])
  assert.deepEqual(await bookQuestions(adapted.run), opening)
  assert.equal(adapted.calls.length, 1)
  const ctx = context([source], async (_system, prompt) => {
    const input = JSON.parse(prompt)
    assert.equal(input.question, question)
    assert.deepEqual(input.opening.lines, [line])
    return bounded({ title: '气候和生活', books: [{ title: '观察', bookId: 'b1', role: '主读', sourceIds: ['b1'], scope: 'full' }],
      sections: [{ title: '整体', question: line.question }, { title: '通风', question }] })
  })
  assert.equal((await proposeDeep(ctx, undefined, undefined, opening)).question, question)
  assert.deepEqual(await bookQuestions({ ...adapted.run, ctx: { ...ctx, question: '' } }), [])
  assert.deepEqual(await bookQuestions({ ...adapted.run, ctx: context([file('a', [{ text: quote }])], ctx.complete) }), [])
})

test('单块长稿拟纲可看到开头、中间和结尾，保留完整字符和原问题', async () => {
  const text = '首' + '🌦'.repeat(2500) + '尾'
  const source = file('a', [{ text, label: '序' + '🌱'.repeat(26) }])
  const ctx = context([source], async (_system, prompt) => {
    const rows = JSON.parse(prompt).samples[0].passages as Passage[]
    assert.equal(rows.length, 3)
    assert.ok(rows[0].text.startsWith('首') && rows[2].text.endsWith('尾'))
    for (const row of rows) {
      assert.equal(row.text, text.slice(row.from, row.from + row.text.length))
      assert.doesNotMatch(row.text + row.label, /[\ud800-\udfff]/u)
    }
    return bounded({ title: '雨后', books: [{ bookId: 'b1', role: '核对原理', title: '潮湿观察',
      sourceIds: ['b1'], scope: 'unknown' }], sections: [{ title: '水汽', question: '如何观察？' }] })
  })
  assert.equal((await proposeDeep(ctx)).question, question)
  await assert.rejects(proposeDeep({ ...ctx, question: '' }), InvalidReply)
})

test('multivolume reading accounts for every substantive UTF-16 span and anchors physical sources after reread', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const body = (`🌦️观察雨后的窗面。${quote} 夜间温度降低。${quote}\n\n`).repeat(630)
  const sources = [file('a', [{ text: '目录', label: '目录', href: 'toc' }, { text: '第一卷 …… 1', label: '目录', href: 'toc' },
    { text: body, label: '第一卷', href: 'part-a' }]), file('b', [{ text: quote + '轻风经过窗台。' + quote }]),
    file('gloss', [{ text: `编者观察。${quote}` }]), file('other', [{ text: quote }])]
  const seen: Passage[] = []
  const fetched: Passage[] = []
  const searches: string[] = []
  const { run, calls, updates } = fakeRun(sources, directory, async (spec, attempt, input, tools) => {
    const rows = input.passages as Passage[] | undefined
    if (spec.role === 'researcher' && rows) seen.push(...rows)
    if (spec.id === 'read-pass-a-1-0' && rows) return evidence(rows[0], attempt === 1 ? undefined : rows[0].text.lastIndexOf(quote))
    if (spec.id === 'read-reread-a-1-0' && rows) {
      const search = tools?.find(tool => tool.name === 'search_source')
      assert.ok(search)
      const res = await search.execute('call', { sourceId: 'b', query: '水汽' }, undefined, undefined, undefined as never)
      const hit = res.content[0]
      assert.equal(hit.type, 'text')
      if (hit.type !== 'text') throw new Error('Expected text from search_source')
      fetched.push(...JSON.parse(hit.text))
      const outside = await search.execute('outside', { sourceId: 'other', query: '水汽' }, undefined, undefined, undefined as never)
      assert.deepEqual(outside.content, [{ type: 'text', text: '[]' }])
    }
    return model(spec, attempt, input, tools)
  }, async id => { searches.push(id); return [0] })
  const outline = plan({ bookId: 'a', role: '主读两卷', title: '潮湿观察', sourceIds: ['a', 'b'], auxiliaryIds: ['gloss'], scope: 'full' },
    { bookId: 'other', role: '节选对照', scope: 'excerpt' })
  const result = await readBooks(run, outline)
  assert.deepEqual(result.sources.map(source => [source.id, source.bookId]), [['a', 'a'], ['b', 'a'], ['gloss', 'a'], ['other', 'other']])
  assert.deepEqual(sources.map(source => source.bookId), ['a', 'b', 'gloss', 'other'])
  assert.equal(result.coverage.incomplete, false)
  assert.equal(result.packs.length, 2)
  const pack = result.packs[0]
  const rows = seen.filter(row => row.sourceId === 'a').sort((a, b) => a.from - b.from)
  assert.ok(rows.length > 8)
  assert.equal(rows.map(row => row.text).join(''), body)
  let offset = 0
  for (const row of rows) {
    assert.equal(row.block, 2)
    assert.equal(row.from, offset)
    assert.ok(row.text.length <= 6000)
    assert.doesNotMatch(row.text, /^[\udc00-\udfff]|[\ud800-\udbff]$/u)
    offset = row.to
  }
  assert.equal(pack.coverage.read, pack.coverage.total)
  assert.equal(pack.coverage.total + pack.coverage.excluded,
    sources.slice(0, 3).flatMap(source => source.blocks).reduce((sum, block) => sum + block.text.length, 0))
  assert.equal(pack.coverage.excluded, sources[0].blocks[0].text.length + sources[0].blocks[1].text.length)
  assert.ok(pack.coverage.reread > 0 && pack.coverage.reread < pack.coverage.read)
  assert.equal(result.packs[1].coverage.scope, 'excerpt')
  assert.deepEqual(searches, ['b'])
  assert.equal(fetched[0].sourceId, 'b')
  const anchors = pack.citations.filter(citation => citation.sourceId === 'b')
  assert.ok(anchors.some(citation => citation.offset === sources[1].blocks[0].text.lastIndexOf(quote)))
  for (const citation of pack.citations) {
    const original = sources.find(source => source.id === citation.sourceId)!.blocks[citation.block].text
    assert.equal(original.slice(citation.offset, citation.offset + citation.quote.length), citation.quote)
    assert.ok(citation.quote.length <= 100)
  }
  assert.equal(pack.notes?.length, 6)
  assert.ok(pack.argumentSpine.length >= 3)
  assert.ok(pack.glossary.some(term => term.aliases.includes('dew point')))
  assert.ok(pack.claims.some(claim => claim.voice === 'reported' && claim.speaker === '附属材料作者'))
  assert.deepEqual(calls.filter(call => call.spec.id === 'read-pass-a-1-0').map(call => call.attempt), [1, 2])
  assert.ok(calls.some(call => /^read-merge-a-source-0-1-/u.test(call.spec.id)))
  assert.ok(updates.some(update => update.books[0].reread > 0))
  assert.equal(JSON.parse(await readFile(join(directory, 'read-pack-a.json'), 'utf8')).book.id, 'a')
})

test('exhausted replies split long blocks, preserve other books and replay durable partial results', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sources = [file('bad', [{ text: '无法辨认的文字。'.repeat(240) }]), file('recover', [{ text: quote.repeat(200) }]),
    file('good', [{ text: quote }])]
  const outline = plan(...sources.map(source => ({ bookId: source.id, role: '研读' })))
  const { run, calls } = fakeRun(sources, directory, (spec, attempt, payload, tools) => {
    if (spec.bookId === 'bad' || spec.id === 'read-pass-recover-0-0') return '```json\n{"summary":'
    return model(spec, attempt, payload, tools)
  })
  const first = await readBooks(run, outline)
  assert.deepEqual(first.packs.map(pack => pack.book.id), ['recover', 'good'])
  assert.equal(first.coverage.incomplete, true)
  assert.equal(first.coverage.books[0].read, 0)
  assert.equal(first.coverage.books[1].read, sources[1].blocks[0].text.length)
  assert.equal(first.coverage.books[1].gaps.length, 0)
  assert.ok(first.coverage.gaps.some(gap => gap.includes('原文区间待读')))
  assert.equal(calls.filter(call => /read-pass-recover-.+-slice-/u.test(call.spec.id)).length, 2)
  const replay = fakeRun(sources, directory, () => { throw new Error('Replay must not request a model') })
  assert.deepEqual(await readBooks(replay.run, outline), first)
  assert.equal(replay.calls.length, 0)
})

test('六段导读能读取带依据的步骤和单个未决问题，越界的步骤编号仍需重查', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-guide-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = file('guide', [{ text: quote }])
  const { run, calls } = fakeRun([source], directory, (spec, attempt, payload, tools) => {
    if (!spec.id.startsWith('read-guide-')) return model(spec, attempt, payload, tools)
    const ref = (payload.evidence as { ref: string }[])[0].ref
    return bounded({
      thesis: '窗面凝结受到温度影响。', overview: '从凝结考察温度条件。',
      argumentSpine: [{ step: '观察水汽', refs: [attempt === 1 ? 'r888' : ref] }, { text: '解释条件', refs: ref }, '比较差别'],
      openQuestions: '室内湿度如何测量？',
      notes: Array.from({ length: 6 }, () => ({ text: '核对凝结条件。', refs: ref })),
    })
  })
  const result = await readBooks(run, plan({ bookId: source.id, role: '主读' }))
  assert.equal(calls.filter(call => call.spec.id.startsWith('read-guide-')).length, 2)
  assert.deepEqual(result.coverage.gaps, [])
  assert.deepEqual(result.packs[0].argumentSpine, ['观察水汽', '解释条件', '比较差别'])
  assert.ok(result.packs[0].openQuestions.includes('室内湿度如何测量？'))
  assert.equal(result.packs[0].notes?.[0].citations[0], result.packs[0].citations[0].id)
})

test('service failure waits for a sibling book and a later run replays its completed pack', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sources = ['stalled', 'good'].map(id => file(id, [{ text: quote }]))
  const outline = plan(...sources.map(source => ({ bookId: source.id, role: '研读' })))
  const failure = new Error('Service unavailable')
  let arrive!: () => void
  const arrived = new Promise<void>(resolve => { arrive = resolve })
  const interrupted = fakeRun(sources, directory, async (spec, attempt, payload, tools) => {
    if (spec.bookId === 'stalled') {
      await arrived
      throw failure
    }
    arrive()
    return model(spec, attempt, payload, tools)
  })
  await assert.rejects(readBooks(interrupted.run, outline), error => error === failure)
  assert.ok(await readFile(join(directory, 'read-pack-good.json'), 'utf8'))
  const resumed = fakeRun(sources, directory, model)
  const result = await readBooks(resumed.run, outline)
  assert.equal(result.coverage.incomplete, false)
  assert.deepEqual(result.packs.map(pack => pack.book.id), ['stalled', 'good'])
  assert.ok(resumed.calls.length > 0 && resumed.calls.every(call => call.spec.bookId === 'stalled'))
})

test('a unique short quote overrides a bad UTF-16 hint without discarding good rows or shifting term indices', async () => {
  const text = '🌧️观察记录。' + quote + '通风前后。前一处重句。后一处重句。'
  const source = file('probe', [{ text }])
  const rows = [{ sourceId: source.id, block: 0, from: 0, to: text.length, text }]
  const sources = new Map([[source.id, { manuscript: source, auxiliary: false, flags: [true] }]])
  const first = { proposition: '原句的唯一字面位置可复原。', voice: 'AUTHOR', argument: null, premises: '湿度可观察',
    scope: '', anchors: { sourceId: '', block: '0', quote, offset: String(text.indexOf(quote) - 1), prefix: '错误前缀' } }
  const second = { topic: '歧义', proposition: '无法唯一锁定的候选。', voice: 'author', anchors: [{ block: 0, quote: '重句。' }] }
  const third = { topic: '复查', proposition: '已核实后一处。', voice: 'gloss', anchors: [{ block: 0, quote: '重句。', prefix: '后一处' }] }
  const result = { summary: null, claims: [first, second, third], terms: [
    { title: '未知词', definition: '应丢弃', claim: 2 }, { title: '可用词', definition: '须绑定第三条原编号', claim: '3', aliases: '别名' },
    { title: '空词', definition: null, claim: 1 },
  ], focus: { block: 9000, question: '无效位置' }, gap: '这不是整本书。', questions: [null, '', '后续待核。'] }
  const ctx = context([source], async () => JSON.stringify({ output: { data: result } }))
  const findings = await extract(ctx, 'unit', book(source), {}, rows, sources, new AbortController().signal, 1)
  assert.deepEqual(findings.claims.map(claim => claim.id), ['claim-unit-1', 'claim-unit-3'])
  assert.equal(findings.citations[0].offset, text.indexOf(quote))
  assert.equal(findings.citations[1].offset, text.lastIndexOf('重句。'))
  assert.equal(findings.glossary[0].citations[0], findings.claims[1].citations[0])
  assert.deepEqual(findings.questions, ['后续待核。'])
  assert.equal(findings.withheld?.length, 1)
  assert.equal(findings.focus, undefined)
  assert.equal(findings.gap, undefined)
  assert.equal(findings.claims[0].scope, '')

  const unresolved = context([source], async () => JSON.stringify([{ ...second, anchors: [{ block: 0, quote: '重句。',
    prefix: '后一处', offset: text.indexOf('重句。') }] }]))
  await assert.rejects(extract(unresolved, 'unit', book(source), {}, rows, sources, new AbortController().signal, 1), InvalidReply)
})

test('摘录边界可舍弃补写的句号或右引号，不能改原字、句中标点或猜测重复位置', async () => {
  const first = '师曰：「先给出一条线索。'
  const second = '观察温度，确定条件'
  const repeated = '如果情况发生变化。'
  const text = '𠮷' + first + '再看学生反应。」' + second + '；之后复核。' + repeated.repeat(2)
  const source = file('exact', [{ text }])
  const rows = [{ sourceId: source.id, block: 0, from: 0, to: text.length, text }]
  const sources = new Map([[source.id, { manuscript: source, auxiliary: false, flags: [true] }]])
  const candidates = [first + '」', second + '。', repeated + '」', first.replace('条', '个') + '」',
    second.replace('，', '、') + '。', '如果情况发生变。', '条线索。」']
  const ctx = context([source], async () => bounded({ claims: candidates.map((value, index) => ({
    proposition: '候选' + index, voice: 'author', core: true, anchors: [{ block: 0, quote: value }],
  })) }))
  const result = await extract(ctx, 'test', book(source), {}, rows, sources, new AbortController().signal, 1)
  assert.deepEqual(result.citations.map(c => [c.quote, c.offset]), [[first, 2], [second, text.indexOf(second)]])
  assert.equal(result.withheld?.length, candidates.length - 2)
  assert.ok(result.citations.every(c => text.startsWith(c.quote, c.offset)))
})

test('窄问题与分工不进入首次通读或单书导读，复读时另外查找问题对应的原文', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-survey-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const source = file('survey', Array.from({ length: 4 }, (_, i) => ({
    text: quote + '卷' + i + '。' + '独立的观察记录。'.repeat(240),
  })))
  const narrow = '狭窄问题只在复读出现'
  const role = '按委托核对密封方式'
  const reviewStarts: number[] = []
  let lookups = 0
  const adapted = fakeRun([source], directory, (spec, attempt, input, tools) => {
    if (spec.role === 'researcher' || spec.id.startsWith('read-guide-')) {
      assert.ok(!JSON.stringify(input).includes(narrow))
      assert.ok(!JSON.stringify(input).includes(role))
      if (spec.role === 'researcher') assert.match(String(input.method), /独立通读/u)
    }
    if (spec.role === 'rereader') {
      assert.equal(input.question, narrow)
      assert.equal(input.role, role)
      reviewStarts.push((input.passages as Passage[])[0].block)
    }
    return model(spec, attempt, input, tools)
  }, async (id, term) => {
    assert.equal(id, source.id)
    assert.equal(term, narrow)
    lookups++
    return [99999, 3, 3]
  })
  const outline = { ...plan({ bookId: source.id, role }), question: narrow }
  const result = await readBooks(adapted.run, outline)
  assert.ok(reviewStarts.includes(0) && reviewStarts.includes(2))
  assert.equal(lookups, 1)
  assert.equal(result.coverage.books[0].read, result.coverage.books[0].total)
  assert.deepEqual(await readBooks(adapted.run, outline), result)
  assert.equal(lookups, 1)
})

test('原文检索为空时，统筹只从已核验的本稿主题选取复读段落，拒绝越界并复用选择', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-focus-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const source = file('empty-search', Array.from({ length: 6 }, (_, i) => ({
    text: quote + '卷' + i + '。' + '独立的观察记录。'.repeat(240),
  })))
  const rereads: number[] = []
  const adapted = fakeRun([source], directory, (spec, attempt, input, tools) => {
    if (input.operation === 'choose_rereads') {
      assert.equal(spec.role, 'supervisor')
      assert.equal(input.question, question)
      const choices = input.choices as { block: number; topic: string }[]
      assert.deepEqual(choices.map(row => row.block), [0, 1, 2, 3, 4, 5])
      assert.ok(choices.every(row => row.topic === '冷面凝结'))
      return bounded({ blocks: [999, -1, '4', 5, 5, 2] })
    }
    if (spec.role === 'rereader') rereads.push((input.passages as Passage[])[0].block)
    return model(spec, attempt, input, tools)
  })
  const outline = plan({ bookId: source.id, role: '主读', scope: 'full' })
  const first = await readBooks(adapted.run, outline)
  assert.deepEqual(rereads.sort(), [0, 4])
  assert.ok(!first.coverage.incomplete)
  const requests = adapted.calls.length
  assert.deepEqual(await readBooks(adapted.run, outline), first)
  assert.equal(adapted.calls.length, requests)
})

test('未署名的转述必须补名，重试提示与返回格式保留 speaker', async () => {
  const source = file('speaker', [{ text: '乙说：' + quote }])
  const row: Passage = { sourceId: source.id, block: 0, from: 0, to: source.blocks[0].text.length, text: source.blocks[0].text }
  const files = new Map([[source.id, { manuscript: source, flags: [true], auxiliary: false }]])
  let named = false
  const ctx = context([source], async system => {
    assert.match(system, /voice,speaker,core/)
    if (named) assert.match(system, /reported 必须指明 speaker/)
    return bounded({ claims: [{ topic: '凝结', proposition: '乙观察到凝结。', voice: 'reported',
      speaker: named ? '乙' : undefined, anchors: [{ block: 0, quote }] }] })
  })
  const call = (attempt: number) => extract(ctx, 'speaker', book(source), {}, [row], files, new AbortController().signal, attempt)
  await assert.rejects(call(1), /转述命题缺少说话者/)
  named = true
  assert.equal((await call(3)).claims[0].speaker, '乙')
})

test('a partially valid chunk checkpoints its findings and rereads the adjacent passages to supplement a withheld claim', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = file('portion', [{ text: `第一段。${quote}` }, { text: '第二段补充限制。' }, { text: '第三段是明确反例。' }])
  const fixed = { topic: '限定', proposition: '需要给限定补证。', voice: 'author', core: true, anchors: [{ block: 1, quote: '第二段补充限制。' }] }
  const adapted = fakeRun([source], directory, (spec, attempt, input, tools) => {
    if (spec.role === 'researcher') return bounded({ summary: '记录与限定', claims: [
      { topic: '观察', proposition: '有凝结。', voice: 'author', anchors: [{ block: 0, quote }] },
      { ...fixed, anchors: [{ block: 1, quote: '错误引文' }] },
      { topic: '错误归属', proposition: '被转述者不详。', voice: 'reported', anchors: [{ block: 0, quote }] },
    ] })
    if (spec.role === 'rereader') {
      assert.deepEqual((input.passages as Passage[]).map(row => row.block), [0, 1, 2])
      assert.match(String(input.focus), /需要给限定补证/u)
      return bounded({ claims: [fixed] })
    }
    return model(spec, attempt, input, tools)
  })
  const result = await readBooks(adapted.run, plan({ bookId: source.id, role: '主读', scope: 'excerpt' }))
  assert.equal(adapted.calls.filter(call => call.spec.role === 'researcher').length, 1)
  assert.deepEqual(result.packs[0].claims.map(claim => claim.topic), ['观察', '限定'])
  assert.equal(result.coverage.gaps.length, 1)
  assert.match(result.coverage.gaps[0], /1 条候选命题缺少可核实的引文或归属/u)
})

test('不同通读单元的缺证各自复读，明确改写可闭合原问题，错段和多重标记不能消除缺口', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const blocks = Array.from({ length: 3 }, (_, n) => ({
    text: '记录' + n + '。' + quote + '湿度测量另附。' + '其余是气象记录。'.repeat(237),
  }))
  const source = file('corrections', blocks)
  const adapted = fakeRun([source], directory, (spec, attempt, input, tools) => {
    if (spec.role === 'researcher') {
      const row = (input.passages as Passage[]).find(p => p.text.includes(quote))
      if (!row) return bounded({ summary: '记录续文。', claims: [] })
      return bounded({ claims: [
        { proposition: '观察' + row.block, voice: 'author', core: true, anchors: [{ block: row.block, quote }] },
        { proposition: '待核' + row.block, voice: 'author', anchors: [{ block: row.block, quote: '不实转录' }] },
      ] })
    }
    if (spec.role === 'rereader') {
      assert.match(String(input.method), /correction/u)
      const n = Number(String(input.focus).match(/待核(\d+)/u)![1])
      const block = n === 1 ? 2 : n
      const fixed = { proposition: '改写后补上第' + n + '条条件', voice: 'author', rechecked: true,
        anchors: [{ block, quote: '湿度测量另附。' }] }
      return bounded({ claims: n === 2 ? [fixed, { ...fixed, proposition: '另一种说法。', anchors: [{ block, quote: '无效短引' }] }] : [fixed] })
    }
    return model(spec, attempt, input, tools)
  })
  const result = await readBooks(adapted.run, plan({ bookId: source.id, role: '主读' }))
  assert.equal(adapted.calls.filter(call => call.spec.role === 'rereader').length, 3)
  assert.equal(result.coverage.books[0].read, blocks.reduce((n, row) => n + row.text.length, 0))
  assert.ok(result.packs[0].claims.some(c => c.proposition === '改写后补上第0条条件'))
  assert.ok(result.packs[0].claims.every(c => !/^改写后补上第[12]/u.test(c.proposition)))
  const missing = result.coverage.gaps.filter(message => message.includes('候选命题'))
  assert.equal(missing.length, 2)
  assert.ok(missing.every(message => /第 [23] 段/u.test(message)))
})

test('词义可用本段自己的原句，失配、歧义和越界的显式出处不借用命题证据', async () => {
  const text = quote + '风从窗外吹来。通风能带走水汽。风从窗外吹来。'
  const source = file('term', [{ text }])
  const rows = [{ sourceId: source.id, block: 0, from: 0, to: text.length, text }]
  const files = new Map([[source.id, { manuscript: source, flags: [true], auxiliary: false }]])
  const term = { title: '通风', definition: '在这里指让空气流动。' }
  const result = await extract(context([source], async () => bounded({
    claims: [{ proposition: '水汽凝结', voice: 'author', core: true, anchors: [{ block: 0, quote }] }],
    terms: [
      { ...term, anchor: { block: 0, quote: '通风能带走水汽。' } },
      { ...term, claim: 1, anchor: { block: 0, quote: '风从窗外吹来。' } },
      { ...term, claim: 1, anchor: { block: 0, quote: '并不存在。' } },
      { ...term, claim: 1, anchor: { block: 0, quote, sourceId: 'other' } },
      { title: '凝结', definition: '水汽变为水珠。', claim: 1 },
    ],
  })), 'term', book(source), {}, rows, files, new AbortController().signal, 1)
  assert.equal(result.citations.length, 2)
  assert.deepEqual(result.glossary.map(entry => entry.title), ['通风', '凝结'])
  assert.deepEqual(result.glossary[1].citations, result.claims[0].citations)
  const own = result.citations.find(citation => citation.id === result.glossary[0].citations[0])
  assert.equal(own?.quote, '通风能带走水汽。')
  assert.equal(own.offset, text.indexOf(own.quote))
  assert.ok(!result.claims[0].citations.includes(own.id))
})

test('定向补证可用唯一相同命题或 correction 对应目标，只从本稿明确引语补说话者', async () => {
  const anchored = '入夜降温才出现凝结。'
  const obligation = '凝结的条件是入夜降温。'
  const source = file('dialog', [{ text: `乙说：「${anchored}」` }])
  const text = source.blocks[0].text
  const rows = [{ sourceId: source.id, block: 0, from: 0, to: text.length, text }]
  const files = new Map([[source.id, { manuscript: source, flags: [true], auxiliary: false }]])
  const target = { sourceId: source.id, block: 0, topic: '入夜降温', proposition: obligation, voice: 'reported' as const, speaker: '乙' }
  const right = { proposition: obligation, voice: 'reported', core: true, anchors: [{ block: 0, quote: anchored }] }
  const check = (raw: unknown, expected = target) => extract(context([source], async (_system, _prompt, _legacy, tools) => {
    assert.equal(tools, undefined)
    return bounded(raw)
  }), 'bounded', book(source), {}, rows, files, new AbortController().signal, 1, '核对待查命题', expected)

  const result = await check({ claims: [right, { ...right, proposition: '无关的候选。', anchors: [{ block: 0, quote: '错误短引' }] }],
    questions: ['无关问题'], gap: '无关缺口' })
  assert.equal(result.rechecked, result.claims[0].id)
  assert.equal(result.claims[0].speaker, '乙')
  assert.equal(result.claims.length, 1)
  assert.deepEqual(result.questions, [])
  assert.equal(result.gap, undefined)
  assert.equal(result.withheld, undefined)

  const narrower = { ...right, proposition: '原文只给出了这次降温的条件。' }
  assert.equal((await check({ correction: narrower })).claims[0].speaker, '乙')
  assert.deepEqual((await check({ claims: [narrower] })).claims, [])
  assert.deepEqual((await check({ correction: { ...right, speaker: '丙' } })).claims, [])
  assert.deepEqual((await check({ correction: { ...right, speaker: '丙' } }, { ...target, speaker: '丙' })).claims, [])
  assert.deepEqual((await check({ correction: { ...right, voice: 'author' } })).claims, [])
  assert.deepEqual((await check({ correction: null, claims: [right] })).claims, [])
})

test('无效补证只请求一次并保留通读缺口，不累计补证附带命题', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-bounded-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const source = file('bounded', [{ text: quote }, { text: '原稿没有支持另一项结论的字句。' }])
  const candidate = { proposition: '待核条件。', voice: 'author', anchors: [{ block: 0, quote: '原文未有' }] }
  const { run, calls } = fakeRun([source], directory, (spec, attempt, input, tools) => {
    if (spec.role === 'researcher') return bounded({ claims: [candidate,
      { proposition: '可确定凝结。', voice: 'author', core: true, anchors: [{ block: 0, quote }] },
    ] })
    if (spec.role === 'rereader') {
      assert.equal(spec.toolRounds, 0)
      assert.equal(tools, undefined)
      return bounded({ claims: [{ ...candidate, rechecked: true }, { ...candidate, proposition: '附带命题。' }] })
    }
    return model(spec, attempt, input, tools)
  })
  const outline = plan({ bookId: source.id, role: '主读' })
  const result = await readBooks(run, outline)
  assert.equal(calls.filter(call => call.spec.role === 'rereader').length, 1)
  assert.deepEqual(result.packs[0].claims.map(claim => claim.proposition), ['可确定凝结。'])
  assert.equal(result.coverage.gaps.length, 1)
  assert.match(result.coverage.gaps[0], /有 1 条候选命题/u)
  assert.deepEqual(await readBooks(run, outline), result)
  assert.equal(calls.filter(call => call.spec.role === 'rereader').length, 1)
})

test('verified supporting claims stay non-core and retain a gap for a book with no established core claim', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zhimo-reading-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = file('supporting', [{ text: quote }])
  const { run } = fakeRun([source], directory, (spec, attempt, input, tools) =>
    spec.role === 'researcher' || spec.role === 'rereader' ? bounded({ summary: '这一段是例证。', claims: [
      { proposition: '原文记录了凝结。', voice: 'author', core: false, anchors: [{ block: 0, quote }] },
    ] }) : model(spec, attempt, input, tools))
  const result = await readBooks(run, plan({ bookId: source.id, role: '主读' }))
  assert.equal(result.packs.length, 1)
  assert.ok(result.packs[0].claims.every(claim => !claim.core))
  assert.match(result.coverage.gaps[0], /尚未辨认出主稿的核心命题/u)
})
