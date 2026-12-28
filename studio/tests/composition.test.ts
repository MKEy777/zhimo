import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CompositionContext, Outline } from '../shared/commission.js'
import { checkDraft, compose, extract, propose, publish, redact, repair, reportDraft, researchBatch, review } from '../server/composition/index.js'
import type { Evidence, SectionDraft } from '../server/composition/index.js'

const books = [
  { id: '1059ba54-5658-4c4d-846e-1122bdbd08f4', title: '坡上的水', author: '甲' },
  { id: 'da904301-8a01-47de-91cb-986cc5a96553', title: '壶里的水', author: '乙' },
]
const quoteA = '先画水线，再等渗水停止，才能比较两次的深度。'
const quoteB = '如果容器的口径不同，就不能用水位来比较体积。'
const outline: Outline = {
  title: '放学后，怎样比较两盆水？', question: '怎样让两次测量可以比较？',
  books: books.map((book, index) => ({ bookId: book.id, role: index ? '校验容器' : '校验时间' })),
  sections: [
    { title: '画一道水线', question: '什么时候划线？' },
    { title: '换一只容器', question: '为什么先量口径？' },
    { title: '一起复查', question: '两条规则怎么合用？' },
  ],
}
const sources = books.map((book, index) => ({
  id: `source-${index}`, bookId: book.id, title: book.title,
  blocks: [
    { text: index ? '先挑没有裂缝的容器。' : '先找一块发暗的地面。', page: 1 },
    { text: '🧪 记录：' + (index ? quoteB : quoteA), page: 8 },
  ],
}))
const evidence: Evidence[] = sources.map((source, index) => ({
  bookId: source.bookId,
  citations: [{
    id: `b${index + 1}-e1`, sourceId: source.id, bookId: source.bookId, block: 1,
    offset: '🧪 记录：'.length, label: `${source.title} · 第 8 页`, quote: index ? quoteB : quoteA,
  }],
}))

function mock(reply: (prompt: any, system: string) => unknown = () => ({ issues: [] })) {
  const calls = { complete: 0, search: [] as string[] }
  const ctx: CompositionContext = {
    id: 'commission-test', question: outline.question, books, sources, maxInputChars: 24_000, maxTokens: 2048,
    async search(id) {
      calls.search.push(id)
      assert.ok(books.some(book => book.id === id))
      return [1, 1, 800, -1]
    },
    async complete(system, prompt) {
      calls.complete++
      assert.ok(system.length + prompt.length <= ctx.maxInputChars)
      const response = reply(JSON.parse(prompt), system)
      return typeof response === 'string' ? response : JSON.stringify(response)
    },
  }
  return { ctx, calls }
}

function chapter(index: number, earlier: SectionDraft[] = []) {
  const refs = index === 0 ? ['b1-e1'] : index === 1 ? ['b2-e1'] : ['b1-e1', 'b2-e1']
  const term = (ref: string) => ref === 'b1-e1' ? '水线' : '口径'
  const quote = refs[0] === 'b1-e1' ? quoteA : quoteB
  const paragraphs = [
    { kind: 'scene', text: `放学后小林拿出两盆水，想用${term(refs[0])}决定哪盆更多。`, refs: [] },
    { kind: 'quote', text: quote, refs: [refs[0]] },
    ...refs.map(ref => ({
      kind: 'source', text: `这次测量需要事先记下${term(ref)}，让结果可以重现。`, refs: [ref],
    })),
    { kind: 'example', text: '把宽盆中的水倒进细筒以后，水面能升到更高处。', refs: [] },
    { kind: 'analysis', text: '若两次读数需要解释同一变化，先规定测量条件再对照。', refs },
  ]
  void earlier
  return { paragraphs }
}

test('拟纲保留真实书号，兼容内嵌双引号、围栏以及简短和完整书号', async () => {
  const { ctx, calls } = mock((input, system) => {
    assert.match(system, /中文弯引号/)
    assert.deepEqual(input.books.map((book: { bookId: string }) => book.bookId), ['b1', 'b2'])
    assert.equal(input.previous.books[1].bookId, 'b2')
    assert.equal(input.feedback, '写清测量时点')
    return '```json\n' + JSON.stringify({
      ...outline, question: '模型改写的问题',
      books: [{ bookId: 'b1', role: '比较"时间""地点"的影响' }, outline.books[1]],
    }).replaceAll('\\"', '"') + '\n```'
  })
  const next = await propose(ctx, outline, '写清测量时点')
  assert.equal(next.books[0].role, '比较"时间""地点"的影响')
  assert.equal(next.question, outline.question)
  assert.deepEqual(next.books.map(book => book.bookId), books.map(book => book.id))
  assert.equal(calls.complete, 1)
  const truncated = mock(() => JSON.stringify(outline).slice(0, -1))
  await assert.rejects(() => propose(truncated.ctx), /拟纲结果无效/)
  const duplicate = mock(() => ({ ...outline, books: [{ bookId: 'b1', role: '一' }, outline.books[0]] }))
  await assert.rejects(() => propose(duplicate.ctx), /唯一分工/)
})

test('提取过滤伪造、重复、错误偏移及未展示的证据，保留真正的 UTF-16 页内位置', async () => {
  const { ctx, calls } = mock(input => {
    assert.equal(input.book.bookId, 'b1')
    assert.equal(input.candidates[0].block, 1)
    return {
      passages: [
        { candidate: 80, quote: quoteA },
        { candidate: 0, quote: quoteB },
        { candidate: 0, bookId: 'b2', quote: quoteA.trimEnd().slice(0, -1) },
        { candidate: 0, quote: quoteA, offset: 0 },
        { candidate: null, quote: '一条语法错误的证据' },
        { candidate: 0, quote: quoteA },
        { candidate: 0, quote: quoteA },
      ],
    }
  })
  const result = await extract(ctx, outline, books[0].id)
  assert.equal(calls.complete, 1)
  assert.equal(result.citations.length, 1)
  assert.equal(result.citations[0].offset, '🧪 记录：'.length)
  assert.match(result.citations[0].label, /第 8 页/)
})

test('候选中的重复引文必须附正确的偏移，唯一引文使用本地定位', async () => {
  const { ctx } = mock(() => ({ passages: [
    { candidate: 0, quote: quoteA },
    { candidate: 0, quote: quoteA, offset: 0 },
    { candidate: 0, quote: quoteA, offset: '🧪 记录：'.length + quoteA.length + 1 },
  ] }))
  ctx.sources = [{ ...sources[0], blocks: [sources[0].blocks[0], { text: '🧪 记录：' + quoteA + '\n' + quoteA }] }]
  const extracted = await extract(ctx, outline, books[0].id)
  assert.deepEqual(extracted.citations.map(citation => citation.offset), ['🧪 记录：'.length + quoteA.length + 1])
})

test('模拟多书研究报告，检验结构、出处附录及原文跳转', async () => {
  const drafts: SectionDraft[] = []
  const { ctx, calls } = mock(input => {
    if ('passages' in input && 'requiredBooks' in input) {
      assert.ok(input.passages.every((row: { bookId: string }) => /^b[12]$/.test(row.bookId)))
      assert.ok(input.requiredBooks.every((id: string) => /^b[12]$/.test(id)))
      return chapter(input.section, drafts)
    }
    return { issues: [] }
  })
  for (let index = 0; index < outline.sections.length; index++) {
    const draft = await compose(ctx, outline, evidence, index, drafts)
    drafts.push(JSON.parse(JSON.stringify(draft)))
    assert.deepEqual(await review(ctx, outline, evidence, index, drafts[index]), [])
  }
  const analysis = drafts[2].paragraphs.find(row => row.kind === 'analysis')!
  const original = analysis.text
  analysis.text += '（b1-e1, b2-e1）'
  const result = publish(ctx, outline, evidence, drafts)
  const rendered = result.group.chapters[2].blocks.at(-1)!
  assert.equal(rendered.text, original)
  assert.deepEqual(rendered.citations, analysis.refs)
  assert.equal(calls.complete, 6)
  assert.equal(result.group.format, 'report')
  assert.deepEqual(result.group.concepts, [])
  assert.equal(result.group.chapters.length, 4)
  assert.match(result.group.chapters[0].blocks[1].text, /甲 .*原话/)
  const appendix = result.group.chapters.at(-1)!
  assert.equal(appendix.title, '出处')
  assert.deepEqual(appendix.blocks.map(block => block.citations[0]).sort(), ['b1-e1', 'b2-e1'])
  assert.ok(appendix.blocks.every(block => block.text.includes('：“')))
  const anchored = result.group.citations['b1-e1']
  assert.equal(sources[0].blocks[anchored.block].text.slice(anchored.offset), anchored.quote)
  const tampered = structuredClone(evidence)
  tampered[0].citations[0].bookId = books[1].id
  assert.ok(checkDraft(ctx, outline, tampered, 0, drafts[0]).some(problem => problem.includes(':refs]')))
  assert.throws(() => publish(ctx, outline, tampered, drafts), /仍有待核验/)
})

test('修订只按段落提交，直接核对新正文与原著，假引文、无效编号和越界段落不能过关', async () => {
  const initial = mock(() => chapter(0))
  const draft = await compose(initial.ctx, outline, evidence, 0, [])
  const row = draft.paragraphs[2]
  const disputed = '事先记下水线'
  const reviewer = mock(() => ({ issues: [{
    target: row.id, code: 'support', excerpt: disputed, reason: '原文要求等渗水停止之后才比较，请写清这一前提。',
  }] }))
  const gaps = await review(reviewer.ctx, outline, evidence, 0, draft)
  assert.equal(gaps.length, 1)
  const validText = '等渗水停止以后，再比较两次水深，所得差异才容易解释。'
  function patchReply(text: string, refs = ['b1-e1'], id = row.id) {
    return { patches: [{ id, paragraph: { kind: 'source', text, refs } }] }
  }
  const fake = mock(() => patchReply(validText, ['b1-e99']))
  const failure = await repair(fake.ctx, outline, evidence, 0, draft, gaps)
  const persisted = JSON.parse(JSON.stringify(failure))
  assert.deepEqual(checkDraft(fake.ctx, outline, evidence, 0, persisted), gaps)
  const falseRepair = mock(() => patchReply('应当等“渗水结束”才比较两次水深。'))
  const unresolved = await repair(falseRepair.ctx, outline, evidence, 0, persisted, gaps)
  assert.deepEqual(checkDraft(falseRepair.ctx, outline, evidence, 0, unresolved), gaps)
  assert.deepEqual(unresolved.paragraphs, draft.paragraphs)
  const outside = mock(() => patchReply(validText, ['b1-e1'], 'p4'))
  const outResult = await repair(outside.ctx, outline, evidence, 0, unresolved, gaps)
  assert.deepEqual(outResult.paragraphs, draft.paragraphs)
  const fix = mock((_, system) => {
    assert.doesNotMatch(system, /proof|excerpt|basis|resolves/)
    return patchReply(validText)
  })
  const repaired = await repair(fix.ctx, outline, evidence, 0, outResult, gaps)
  assert.equal(repaired.paragraphs[2].text, validText)
  assert.deepEqual(checkDraft(fix.ctx, outline, evidence, 0, repaired), [])
  assert.equal(fix.calls.complete, 1)
  assert.equal(fake.calls.complete, 1)
  const quoted = patchReply('等“渗水停止”以后，再比较两次水深，所得差异才容易解释。')
  Object.assign(quoted.patches[0], { proof: { excerpt: '旧版模型误写的说明' } })
  const marked = await repair(mock(() => quoted).ctx, outline, evidence, 0, draft, gaps)
  assert.deepEqual(checkDraft(initial.ctx, outline, evidence, 0, marked), [])
  assert.equal(marked.paragraphs[2].text, quoted.patches[0].paragraph.text)
  const keep = mock(() => ({ patches: [{ id: row.id, action: 'keep' }] }))
  const kept = await repair(keep.ctx, outline, evidence, 0, persisted, gaps)
  assert.deepEqual(kept.paragraphs, draft.paragraphs)
  assert.deepEqual(checkDraft(keep.ctx, outline, evidence, 0, kept), [])
  const badQuote = structuredClone(draft)
  badQuote.paragraphs[1].text = quoteA.replace('渗水停止', '“渗水停止”')
  const badGaps = checkDraft(keep.ctx, outline, evidence, 0, badQuote)
  const insist = mock(() => ({ patches: [{ id: 'p2', action: 'keep' }] }))
  const stillBad = await repair(insist.ctx, outline, evidence, 0, badQuote, badGaps)
  assert(checkDraft(insist.ctx, outline, evidence, 0, stillBad).some(item => item.includes('[p2:quote]')))
  const mixed = mock(() => ({ patches: [
    { id: row.id }, { id: 'unknown', resolves: null },
    { ...patchReply(validText).patches[0], resolves: '0' },
  ] }))
  const valid = await repair(mixed.ctx, outline, evidence, 0, outResult, gaps)
  assert.equal(valid.paragraphs[2].text, validText)
  assert.deepEqual(checkDraft(mixed.ctx, outline, evidence, 0, valid), [])
  const small = mock()
  small.ctx.maxInputChars = 100
  await assert.rejects(() => repair(small.ctx, outline, evidence, 0, outResult, gaps), /待修补.*预算/)
})

test('无法核验时明示缺口，撤下存疑断言和引用，保留可读正文', async () => {
  const drafts: SectionDraft[] = []
  const { ctx } = mock(input => chapter(input.section, drafts))
  for (let index = 0; index < 3; index++) drafts.push(await compose(ctx, outline, evidence, index, drafts))
  const latest = drafts[2]
  const badAudit = mock(() => '{"issues":[')
  await assert.rejects(review(badAudit.ctx, outline, evidence, 2, latest), /未发起修补/)
  const badPosition = mock(() => ({ issues: [{ target: 'unknown', code: 'support', reason: '位置不存在' }] }))
  await assert.rejects(review(badPosition.ctx, outline, evidence, 2, latest), /位置不在本节/)
  const fixable = mock(() => '{"issues":[{"target":"p2","code":"attribution","reason""引用"比较"一词仍需明确归属。"}]}')
  const corrected = await review(fixable.ctx, outline, evidence, 2, latest)
  assert.deepEqual(corrected, ['[p2:attribution] 引用"比较"一词仍需明确归属。'])
  const flagged = mock(() => ({ issues: [
    { target: 'p2', code: 'attribution', reason: '核对原话是否确实为作者观点。' },
  ] }))
  const gaps = await review(flagged.ctx, outline, evidence, 2, latest)
  const clean = redact(latest, gaps)
  assert.equal(clean.paragraphs[1], '此处待核实')
  assert.equal(latest.paragraphs[1].text, quoteA)
  assert.deepEqual(clean.draft.paragraphs[1].refs, [])
  assert.equal(clean.draft.paragraphs[0].text, latest.paragraphs[0].text)
  assert.deepEqual(checkDraft(ctx, outline, evidence, 2, clean.draft), [])
  const publication = publish(ctx, outline, evidence, [drafts[0], drafts[1], clean.draft])
  const removed = publication.group.chapters[2].blocks[1]
  assert.match(removed.text, /^此处待核实（待查原著：坡上的水/)
  assert.ok(!removed.text.includes(quoteA))
  assert.deepEqual(removed.citations, [])
  const unavailable = drafts.map(draft => redact(draft, ['[s:audit] 核验不可用']).draft)
  assert.throws(() => publish(ctx, outline, evidence, unavailable), /没有可核实的正文出处/)
})

test('研究员按书并行取证，成功的书先保存，失败的书单独报错', async () => {
  const seen: (string | undefined)[] = []
  let running = 0
  let peak = 0
  const { ctx } = mock(input => ({ passages: input.book.bookId === 'b1' ? [{ candidate: 0, quote: quoteA }] : [] }))
  const base = ctx.complete
  ctx.complete = async (system, prompt, bookId) => {
    seen.push(bookId)
    running++
    peak = Math.max(peak, running)
    await new Promise(resolve => setTimeout(resolve, 10))
    running--
    return base(system, prompt)
  }
  const saved: Evidence[] = []
  await assert.rejects(researchBatch(ctx, outline, [], item => saved.push(item)), /《壶里的水》没有可逐字定位的证据/)
  assert.equal(peak, 2)
  assert.deepEqual(seen.sort(), books.map(book => book.id).sort())
  assert.deepEqual(saved.map(item => item.bookId), [books[0].id])
  seen.length = 0
  await assert.rejects(researchBatch(ctx, outline, saved, item => saved.push(item)), /壶里的水/)
  assert.deepEqual(seen, [books[1].id])
})

test('旧版草稿迁移为报告段落，丢弃词卡与关系图的意见', () => {
  const legacy = {
    section: 0, paragraphs: [{ id: 'p1', kind: 'analysis', text: '先规定条件再比较两次读数的意义。', refs: ['b1-e1'] }],
    concepts: [{ id: 's1-c1' }], links: [{ id: 'l1' }], earlier: [],
    repairNotes: { '[s1-c1:refs] 词卡出处': '旧说明', '[p1:support] 依据不足': '仍需改写' },
  } as unknown as SectionDraft
  const gaps = ['[p1:support] 依据不足', '[s1-c1:refs] 词卡出处', '[l1:link] 关系', '[s:graph] 跨书', '[b2:coverage] 缺书']
  const { draft, gaps: kept } = reportDraft(legacy, gaps)
  assert.deepEqual(kept, ['[p1:support] 依据不足', '[b2:coverage] 缺书'])
  assert.ok(!('concepts' in draft) && !('links' in draft) && !('earlier' in draft))
  assert.deepEqual(draft.repairNotes, { '[p1:support] 依据不足': '仍需改写' })
})
