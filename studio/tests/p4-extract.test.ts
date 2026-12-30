import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CompositionContext, Outline } from '../shared/commission.js'
import { compose, extract } from '../server/composition/generate.js'

const primary = { id: 'primary', title: 'Field measurements', author: 'I. Vale' }
const companion = { id: 'comparison', title: 'Calibration log', author: 'R. Mar' }
const outline: Outline = {
  title: 'Reliable measurements', question: 'How should a field reading be checked?',
  books: [{ bookId: primary.id, role: 'Check sampling and its exceptions.' }, { bookId: companion.id, role: 'Check instruments.' }],
  sections: [
    { title: 'Sampling interval', question: 'When should the 「settling interval」 end?', bookIds: [primary.id] },
    { title: 'Detached calibration', question: 'How is the laboratory standard prepared?', bookIds: [companion.id] },
    { title: 'Reading limits', question: 'Does the "shielding exception" alter the rule?' },
  ],
}

type Candidate = { candidate: number; block: number; start: number; quote: string; topics: number[] }
type Payload = {
  candidates: Candidate[]
  completeSource: boolean
  sections: { number: number; title: string; question: string }[]
}
const direct = 'Allow cold water to settle before recording the height.'
const boundary = 'In a shielding exception, wait for the display to stabilise instead.'

function context(texts: string[], complete: CompositionContext['complete'], search: CompositionContext['search'] = async () => []) {
  const ctx: CompositionContext = { id: 'reading-test', question: outline.question, books: [primary, companion], sources: [
    { id: primary.id, bookId: primary.id, title: primary.title, blocks: texts.map(text => ({ text })) },
  ], maxInputChars: 24_000, maxTokens: 2048, search, complete }
  return ctx
}

test('单段短稿直接取证，同段多条引文按要点排序，均无需启动外部检索', async () => {
  const text = direct + ' ' + boundary
  const ctx = context([text], async (_system, raw) => {
    const input = JSON.parse(raw)
    if (input.candidates) {
      assert.equal(input.completeSource, true)
      assert.equal(input.candidates[0].quote, text)
      assert.ok(input.candidates[0].topics.includes(3))
      return JSON.stringify({ passages: [
        { candidate: 0, quote: direct, sections: [1] },
        { candidate: 0, quote: boundary, sections: [3] },
      ] })
    }
    assert.deepEqual(input.passages.map((row: { ref: string }) => row.ref), ['b1-e2', 'b1-e1'])
    return JSON.stringify({ paragraphs: [{ kind: 'analysis', text: 'Wait for the display.', refs: ['b1-e2'] }] })
  }, async () => assert.fail('单段短稿不需要检索排序'))
  const evidence = await extract(ctx, outline, primary.id)
  assert.deepEqual(evidence.citations.map(cite => cite.offset), [0, text.indexOf(boundary)])
  await compose(ctx, outline, [evidence], 2, [])
})

test('短稿整块交给研究员，保留原文、上下文与旧版一条证据格式', async () => {
  const first = 'A header records the date and weather.'
  const observation = '🧪 ' + 'Many notes precede the passage. '.repeat(35) + direct + '\nIt applies only during a cold start.'
  const last = 'The technician signed the record the next morning.'
  let requests = 0
  const ctx = context([first, observation, last], async (system, raw, _legacy, tools) => {
    requests++
    const input = JSON.parse(raw) as Payload
    assert.ok(system.length + raw.length <= 24_000)
    assert.equal(input.completeSource, true)
    assert.equal(tools, undefined)
    assert.deepEqual(input.candidates.map(row => ({ block: row.block, quote: row.quote, start: row.start }))
      .sort((a, b) => a.block - b.block), [first, observation, last].map((quote, block) => ({ block, quote, start: 0 })))
    const id = input.candidates.find(row => row.block === 1)!.candidate
    return JSON.stringify({ evidence: [{ candidate: id, quote: direct, finding: 'Applies during a cold start.' }] })
  }, async () => [1])
  const result = await extract(ctx, outline, primary.id)
  assert.equal(requests, 1)
  assert.equal(result.read, first.length + observation.length + last.length)
  assert.equal(result.citations[0].offset, observation.indexOf(direct))
  assert.deepEqual(result.findings, { 'b1-e1': 'Applies during a cold start.' })
  assert.equal(result.readingNotes, undefined)
})

test('长稿按实际分配的要点轮流选段，找到同一长块中相隔很远的线索及正反例', async () => {
  const filler = 'Unknown drift was noted; the team kept equipment unchanged. '.repeat(88)
  const override = 'Only the manual override lets the technician end the test.'
  const long = filler + '🧪 settling interval. ' + direct + filler + ' Witness B: ' + boundary + filler + override + filler
  const adjacent = 'A dry-run calibration is a different operation and has no settling interval.'
  const contrast = { ...outline, sections: outline.sections.map((section, i) => i === 2 ?
    { ...section, question: section.question + ' Compare the "manual override".' } : section) }
  const queries: string[] = []
  let requests = 0
  const ctx = context([filler, long, adjacent, filler], async (system, raw, _legacy, tools) => {
    requests++
    const input = JSON.parse(raw) as Payload
    assert.ok(system.length + raw.length <= ctx.maxInputChars)
    assert.deepEqual(input.sections.map(row => row.number), [1, 3])
    assert.equal(input.completeSource, false)
    assert.ok(tools?.some(tool => tool.name === 'read_context'))
    const first = input.candidates.find(row => row.quote.includes(direct))!
    const second = input.candidates.find(row => row.quote.includes(boundary))!
    assert.deepEqual(first.topics, [1])
    assert.deepEqual(second.topics, [3])
    assert.ok(first.start > 0 && second.start > first.start + first.quote.length)
    assert.ok(input.candidates.some(row => row.topics.includes(3) && row.quote.includes(override)))
    for (const row of input.candidates) {
      assert.ok(ctx.sources[0].blocks[row.block].text.startsWith(row.quote, row.start))
    }
    assert.match(system, /先看相邻 block 谁在问、谁在说/u)
    return JSON.stringify({ passages: [
      { candidate: first.candidate, quote: direct, sections: [1, 2, 103], use: 'direct', voice: 'author' },
      { candidate: second.candidate, quote: boundary, sections: [3], use: 'boundary', voice: 'reported', speaker: 'Witness B',
        finding: 'Witness B describes an alternative for shielded readings.', limit: 'No comparison outside shielded readings.' },
    ] })
  }, async (id, query) => {
    assert.equal(id, primary.id)
    queries.push(query)
    return /settling interval|shielding exception|manual override/iu.test(query) ? [1, 1, -1, 900] : [0]
  })
  ctx.maxInputChars = 4600
  const result = await extract(ctx, contrast, primary.id)
  assert.equal(requests, 1)
  assert.ok(queries.includes('settling interval') && queries.includes('shielding exception'))
  assert.ok(queries.every(query => !/laboratory|detached/iu.test(query)))
  assert.deepEqual(result.citations.map(cite => cite.offset), [long.indexOf(direct), long.indexOf(boundary)])
  assert.deepEqual(result.readingNotes?.['b1-e1'].sections, [1])
  assert.deepEqual(result.readingNotes?.['b1-e2'].sections, [3])
  assert.equal(result.readingNotes?.['b1-e2'].speaker, 'Witness B')
})

test('回读长候选时从实际边缘补上下文，保留原文偏移', async () => {
  const filler = 'The recorder noted minor fluctuations. '.repeat(150)
  let position = -1
  const ctx = context([filler + '🧪 settling interval. ' + direct + filler], async (_system, raw, _legacy, tools) => {
    const input = JSON.parse(raw) as Payload
    const row = input.candidates.find(value => value.quote.includes(direct))!
    const reread = tools?.find(tool => tool.name === 'read_context')
    assert.ok(reread)
    const response = await reread.execute('read-after', { candidate: row.candidate }, undefined, undefined, undefined as never)
    const value = response.content[0]
    if (value.type !== 'text') throw new Error('Expected original passage text')
    const nearby = JSON.parse(value.text) as Candidate[]
    const edge = row.start + row.quote.length
    const after = nearby.find(candidate => candidate.start >= row.start && candidate.start + candidate.quote.length > edge)!
    assert.ok(after.start < edge)
    assert.ok(ctx.sources[0].blocks[0].text.startsWith(after.quote, after.start))
    const probe = edge - after.start + 10
    const quote = after.quote.slice(probe, probe + 49).trim()
    const from = after.quote.indexOf(quote, probe)
    assert.ok(from >= probe && quote.length > 40)
    position = after.start + from
    return JSON.stringify({ passages: [{ candidate: after.candidate, quote, offset: from }] })
  }, async (_id, query) => query.includes('settling interval') ? [0] : [])
  ctx.maxInputChars = 5200
  const outcome = await extract(ctx, outline, primary.id)
  assert.equal(outcome.citations[0]?.offset, position)
})

test('交给主笔的线索有要点、反例和归属，旧取证记录仍可使用', async () => {
  let requests = 0
  const ctx = context(['A general observation. ' + direct, 'Witness B said: ' + boundary], async (system, raw) => {
    requests++
    const input = JSON.parse(raw)
    if (input.candidates) {
      const rows = input.candidates as Candidate[]
      return JSON.stringify([{ candidate: rows.find(row => row.block === 1)!.candidate, quote: boundary,
        sections: [3], use: 'counterexample', voice: 'reported', speaker: 'Witness B', limit: 'Only under shielding.' }])
    }
    assert.deepEqual(input.passages.map((row: { ref: string }) => row.ref), ['b1-e1', 'legacy-e2'])
    assert.equal(input.passages[0].readingNote.voice, 'reported')
    assert.equal(input.passages[0].readingNote.use, 'counterexample')
    assert.equal(input.passages[0].prefix, 'Witness B said: ')
    assert.equal(input.passages[1].finding, 'The previous record had no structured metadata.')
    assert.match(system, /单个场景不足以推出人物长期动机或普遍规则/u)
    return JSON.stringify({ paragraphs: [{ kind: 'analysis', text: 'The witness describes one shielded reading.', refs: ['b1-e1'] }] })
  }, async () => [0, 1])
  const current = await extract(ctx, outline, primary.id)
  const restored = JSON.parse(JSON.stringify(current))
  const legacy = { bookId: primary.id,
    citations: [{ id: 'legacy-e2', sourceId: primary.id, bookId: primary.id, block: 0,
      offset: 'A general observation. '.length, quote: direct, label: 'Earlier reading' }],
    findings: { 'legacy-e2': 'The previous record had no structured metadata.' } }
  const report = await compose(ctx, outline, [legacy, restored], 2, [])
  assert.deepEqual(report.paragraphs[0].refs, ['b1-e1'])
  assert.equal(requests, 2)
})
