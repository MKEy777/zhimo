import { z } from 'zod'
import type { CompositionContext, Outline, SourceBlock } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, draftResponse, evidenceRow, fit, InvalidReply, modelBooks, modelOutline, resolveQuotation, sectionBooks, value } from './schema.js'
import { evidenceTools, coveredCharacters, excerpt, previewTools } from './sources.js'
import type { Evidence, SectionDraft } from './schema.js'

const outlineResponse = z.object({
  title: value.max(150),
  question: z.string().trim().max(3000).optional(),
  books: z.array(z.object({ bookId: value, role: value.max(200) })),
  sections: z.array(z.object({
    title: value.max(100), question: value.max(400), bookIds: z.array(value).optional(),
  })).min(3).max(5),
})

function clip(text: string, length: number) {
  return text.length > length ? excerpt(text, 0, length).quote + '…' : text
}

export async function propose(ctx: CompositionContext, previous?: Outline, feedback?: string): Promise<Outline> {
  if (!ctx.books.length) throw new Error('至少需要一本准备就绪的原著')
  const books = modelBooks(ctx)
  const input = { question: ctx.question, books, previous: previous ? modelOutline(ctx, previous) : undefined, feedback }
  const perBook = Math.min(2300, Math.floor((budget(ctx) - JSON.stringify(input).length - 1600) / books.length) - 100)
  const previews = new Map<string, CompositionContext['sources'][number]>()
  const suggestions = await Promise.all(books.map(async (book, index) => {
    const id = ctx.books[index].id
    const source = ctx.sources.find(source => source.bookId === id)
    if (!source) return { ...book, samples: [] }
    const totalBlocks = source.blocks.length
    const totalCharacters = source.blocks.reduce((sum, row) => sum + row.text.length, 0)
    if (totalCharacters + totalBlocks * 3 <= perBook) {
      const samples = source.blocks.map(row => row.text)
      if (JSON.stringify(samples).length <= perBook) return { ...book, totalBlocks, totalCharacters, samples, sampled: false }
    }
    previews.set(book.bookId, source)
    const hits = await ctx.search(id, ctx.question || book.title, 8)
    const blocks = blockOrder(source.blocks, [hits]).slice(0, 14)
    const width = Math.min(600, Math.max(100, Math.floor(perBook / Math.min(6, Math.max(1, blocks.length))) - 10))
    const samples = fit(blocks.map(index => clip(source.blocks[index].text.trim(), width)), perBook)
    return { ...book, totalBlocks, totalCharacters, samples, sampled: true }
  }))
  const result = await complete(ctx, [
    '拟定待确认的研究计划，返回 {title,question,books:[{bookId,role}],sections:[{title,question,bookIds}]}。',
    '一书一项，照录 bookId（如 b1、b2），role 指定核查任务。3–5 节，标题、问题各不重复，bookIds 列出本节优先查阅的书目编号。',
    'sampled 为 true 时 samples 只是从全部原稿中临时抽出的线索。确认后能检索全部原稿。不要把抽样范围当成研究范围。可用 preview_book 按书稿的字形补查关键词。',
    '用户给定的问题由系统直接保留，可省略顶层 question。未给问题时请提出一个。有 feedback 时按其修改旧纲。',
  ].join('\n'), { ...input, books: suggestions }, outlineResponse, previews.size ? previewTools(ctx, previews) : undefined)
  const ids = new Map(ctx.books.map((book, index) => [books[index].bookId, book.id]))
  const roles = new Map(result?.books.map(book => [ids.get(book.bookId) ?? book.bookId, book.role]))
  const question = ctx.question.trim() ? ctx.question : result?.question
  if (!result || !question || result.books.length !== books.length || roles.size !== books.length || ctx.books.some(book => !roles.has(book.id))) {
    throw new InvalidReply('拟纲结果无效，需要 3–5 个研究要点和每本原著的唯一分工。')
  }
  if (new Set(result.sections.map(section => section.title)).size !== result.sections.length ||
      new Set(result.sections.map(section => section.question)).size !== result.sections.length) {
    throw new InvalidReply('研究要点包含重复的标题或问题。')
  }
  return {
    ...result,
    question,
    books: ctx.books.map(book => ({ bookId: book.id, role: roles.get(book.id)! })),
    sections: result.sections.map(({ bookIds, ...section }) => {
      if (!bookIds) return section
      const assigned = bookIds.map(id => ids.get(id) ?? id)
      if (assigned.some(id => !roles.has(id))) throw new InvalidReply('研究要点中有不存在的书目编号。')
      return { ...section, bookIds: [...new Set(assigned)] }
    }),
  }
}

/** Alternate between queries so a long book's central or later material is not displaced by early hits. */
function blockOrder(blocks: SourceBlock[], ranked: number[][]): number[] {
  const order = new Set<number>()
  for (let rank = 0; rank < Math.max(0, ...ranked.map(hits => hits.length)); rank++) {
    for (const hits of ranked) {
      const index = hits[rank]
      if (Number.isSafeInteger(index) && blocks[index]?.text.trim()) order.add(index)
    }
  }
  for (const fraction of [0, 0.5, 1, 0.25, 0.75]) {
    const index = Math.round(fraction * (blocks.length - 1))
    if (blocks[index]?.text.trim()) order.add(index)
  }
  if (!order.size) {
    const index = blocks.findIndex(block => block.text.trim())
    if (index >= 0) order.add(index)
  }
  return [...order]
}

const nonnegativeIndex = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().nonnegative())
const evidenceUse = z.enum(['direct', 'counterexample', 'boundary', 'context'])
const evidenceVoice = z.enum(['author', 'reported', 'editor', 'inference'])
const extraction = z.object({
  candidate: nonnegativeIndex,
  quote: value.min(6).max(280),
  finding: value.max(200).optional().catch(undefined),
  offset: nonnegativeIndex.optional().catch(undefined),
  bookId: value.optional(),
  sections: z.array(nonnegativeIndex).max(5).optional().catch(undefined),
  use: evidenceUse.optional().catch(undefined),
  voice: evidenceVoice.optional().catch(undefined),
  speaker: value.max(80).optional().catch(undefined),
  limit: value.max(160).optional().catch(undefined),
})
const extracted = z.union([
  z.array(extraction.catch({ candidate: -1, quote: '' })),
  z.object({ passages: z.array(extraction.catch({ candidate: -1, quote: '' })) }).transform(response => response.passages),
  z.object({ evidence: z.array(extraction.catch({ candidate: -1, quote: '' })) }).transform(response => response.evidence),
])

function location(block: SourceBlock, index: number) {
  if (block.label) return block.label
  if (block.page !== undefined) return `第 ${block.page} 页`
  if (block.line !== undefined) return `第 ${block.line} 行`
  return `第 ${index + 1} 段`
}

type ReadingNote = Pick<z.infer<typeof extraction>, 'sections' | 'use' | 'voice' | 'speaker' | 'limit'>
type ResearchedEvidence = Evidence & { readingNotes?: Record<string, ReadingNote> }

function quotedTerms(text: string) {
  const quoted = /「([^」\n]+)」|『([^』\n]+)』|“([^”\n]+)”|"([^"\n]+)"/gu
  return [...text.matchAll(quoted)].flatMap(match => match.slice(1).filter(term => term && term.trim().length >= 2))
}

function interleave<T>(groups: T[][]) {
  const rows: T[] = []
  const width = Math.max(0, ...groups.map(group => group.length))
  for (let index = 0; index < width; index++) {
    for (const group of groups) if (index < group.length) rows.push(group[index])
  }
  return rows
}

const wordBoundaries = new Intl.Segmenter(undefined, { granularity: 'word' })

/** The search index returns blocks, which can be whole chapters. Centre the
 * first window on a literal query clue when one exists in the actual text. */
function position(text: string, queries: string[]) {
  for (const query of queries) {
    const index = text.indexOf(query)
    if (index >= 0) return index
  }
  const terms = new Set(queries.flatMap(query => [...wordBoundaries.segment(query)]
    .flatMap(part => part.isWordLike && part.segment.length > 1 ? [part.segment] : [])))
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const index = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(text)?.index
    if (index !== undefined) return index
  }
  return undefined
}

type Lane = { section?: number; queries: string[]; phrases?: string[]; hits: number[] }

function evidenceCandidates(blocks: SourceBlock[], lanes: Lane[], room: number, attempt: number) {
  const ranked = [...new Set(interleave(lanes.map(lane => lane.hits)))]
  const nonblank = blocks.flatMap((block, i) => block.text.trim() ? [i] : [])
  const total = nonblank.reduce((size, block) => size + blocks[block].text.length, 0)
  if (total + nonblank.length * 40 <= room) {
    const complete = [...new Set([...ranked, ...nonblank])].map((block, candidate) => ({ candidate, block, start: 0,
      quote: blocks[block].text, topics: lanes.flatMap(lane => lane.section && lane.hits.includes(block) ? [lane.section] : []) }))
    if (JSON.stringify(complete).length <= room) return { candidates: complete, total }
  }

  const width = Math.min(1400, Math.max(180, Math.floor(room / Math.max(3, 2 * lanes.length)) - 100))
  const candidates = new Map<string, { candidate: number; block: number; start: number; quote: string; topics: number[] }>()
  let spare = room - 2
  function offer(block: number, at: number, section?: number) {
    const text = blocks[block]?.text
    if (!text?.trim() || spare < 80) return
    const { start, quote } = excerpt(text, Math.min(at, Math.max(0, text.length - width)), width)
    const key = `${block}:${start}`
    const old = candidates.get(key)
    if (old) {
      if (section !== undefined && !old.topics.includes(section) && spare >= 3) {
        old.topics.push(section)
        spare -= 3
      }
      return
    }
    const row = { block, start, quote, candidate: candidates.size, topics: section === undefined ? [] : [section] }
    const size = JSON.stringify(row).length + 1
    if (size > spare) return
    candidates.set(key, row)
    spare -= size
  }
  const rowFor = (lane: Lane, block: number) => ({ lane, block })
  const leading = lanes.map(lane => lane.hits.slice(0, 2).map(block => rowFor(lane, block)))
  const top = interleave(leading)
  const nearby = interleave(leading.map(rows => rows.slice(0, 1).flatMap(({ lane, block }) =>
    [{ lane, block: block - 1, tail: true }, { lane, block: block + 1, tail: false }])))
  const later = interleave(lanes.map(lane => lane.hits.slice(2).map(block => rowFor(lane, block))))
  for (const { lane, block } of top) {
    const at = position(blocks[block].text, lane.queries) ?? 0
    offer(block, Math.max(0, at - Math.floor(width / 3)), lane.section)
  }
  // A section may ask to contrast two quoted clues that the index maps to the same long block.
  for (const { lane, block } of top) for (const phrase of lane.phrases ?? []) {
    const at = blocks[block].text.indexOf(phrase)
    if (at < 0) continue
    const aligned = [...candidates.values()].find(row => row.block === block && row.start <= at && row.start + row.quote.length >= at + phrase.length)
    offer(block, aligned?.start ?? Math.max(0, at - Math.floor(width / 3)), lane.section)
  }
  for (const { lane, block, tail } of nearby) {
    if (blocks[block]) offer(block, tail ? Math.max(0, blocks[block].text.length - width) : 0, lane.section)
  }
  for (const { lane, block } of later) {
    if (spare < 80) break
    const at = position(blocks[block].text, lane.queries) ?? 0
    offer(block, Math.max(0, at - Math.floor(width / 3)), lane.section)
  }
  // If the index offers few clues, open book-wide samples and other parts of long hits.
  const blocksToOpen = [...new Set([...ranked, ...blockOrder(blocks, [])])]
  for (const fraction of (attempt > 1 ? [1, 0.5, 0, 0.75, 0.25] : [0, 0.5, 1, 0.25, 0.75])) {
    for (const block of blocksToOpen) {
      if (spare < 80) break
      offer(block, Math.round(fraction * Math.max(0, blocks[block].text.length - width)))
    }
  }
  return { candidates: [...candidates.values()], total }
}

export async function extract(ctx: CompositionContext, outline: Outline, bookId: string, attempt = 1): Promise<ResearchedEvidence> {
  const book = ctx.books.find(book => book.id === bookId)
  const source = ctx.sources.find(source => source.bookId === bookId)
  const evidence: ResearchedEvidence = { bookId, citations: [] }
  if (!book) throw new Error('无法为未纳入本书组的书稿提取证据')
  if (!source?.blocks.some(block => block.text.trim())) return evidence

  const role = outline.books.find(item => item.bookId === bookId)?.role ?? ''
  const sections = outline.sections.flatMap(({ title, question, bookIds }, i) =>
    !bookIds?.length || bookIds.includes(bookId) ? [{ number: i + 1, title, question }] : [])
  const maxPassages = Math.min(12, Math.max(3, Math.floor((ctx.maxTokens || 2048) / 160)))
  const input = { book: { bookId: bookKey(ctx, bookId), title: book.title, author: book.author }, role,
    question: outline.question, sections, maxPassages }
  const room = Math.min(24_000, budget(ctx) - JSON.stringify(input).length - 1500)
  // A single complete passage needs topic clues, but has no competing blocks to rank.
  const onlyBlock = source.blocks.length === 1 ? source.blocks[0].text : undefined
  const fitsWhole = onlyBlock && onlyBlock.length <= room && JSON.stringify(onlyBlock).length + 100 <= room
  const lanes: Omit<Lane, 'hits'>[] = sections.map(({ number, title, question }) => {
    const phrases = quotedTerms(`${title} ${question}`).slice(0, 3)
    return { section: number, phrases, queries: [...phrases, question, title] }
  })
  lanes.push({ queries: [outline.question, role || book.title] })
  const searched = new Map<string, Promise<number[]>>()
  const ranked = await Promise.all(lanes.map(async lane => {
    const queries = [...new Set(lane.queries.map(query => query.trim()).filter(Boolean))]
    if (fitsWhole) {
      const hits = position(onlyBlock, queries) === undefined ? [] : [0]
      return { ...lane, queries, hits }
    }
    const hits = await Promise.all(queries.map(query => {
      let search = searched.get(query)
      if (!search) {
        search = ctx.search(bookId, query, Math.min(15, 5 * attempt))
        searched.set(query, search)
      }
      return search
    }))
    return { ...lane, queries, hits: [...new Set(interleave(hits))].filter(index =>
      Number.isSafeInteger(index) && Boolean(source.blocks[index]?.text.trim())) }
  }))
  const { candidates, total } = evidenceCandidates(source.blocks, ranked, room, attempt)
  if (!candidates.length) throw new Error('原著证据片段无法纳入模型上下文预算')
  const offered = new Map(candidates.map(row => [row.candidate, row]))
  const completeSource = coveredCharacters(candidates) === total
  const tools = !completeSource
    ? evidenceTools(ctx, source, offered) : undefined
  const result = await complete(ctx, [
    '按 sections 的分配逐项查本书。先找直接回答问题的原句或可检验的实例，再找会改变答案的反例、例外或条件。均衡分配 maxPassages，别让同一段包办所有要点。',
    '返回 {passages:[{candidate,quote,sections,use,voice,speaker?,finding,limit?}]}。sections 填实际相关的要点编号；use 取 direct、counterexample、boundary、context；voice 取 author、reported、editor、inference。人物、引述或编者发言填可核实的 speaker。',
    'candidate 是候选片段编号。逐字复制其中连续的一小段，保留原标点，通常 12–90 字。重复子串可给相对候选开头的 offset。',
    '先看相邻 block 谁在问、谁在说、在什么条件下成立。finding 只写引文实际支持的判断；limit 可写不能从本例推出的结论。作者原意、书中个案和跨情境推论要分清。topics 是检索线索。找不到依据就留空，抽样未找到不能证明原书没有。',
    tools ? '证据不够时可用 search_book 查本书其他片段，用 read_context 回读候选附近的原文。' : '',
  ].join('\n'), { ...input, completeSource, candidates }, extracted, tools)
  if (!result) throw new InvalidReply('提取证据的模型回复无法解析')
  evidence.read = coveredCharacters([...offered.values()])
  const assigned = new Set(sections.map(section => section.number))
  for (const passage of result) {
    const candidate = offered.get(passage.candidate)
    if (!candidate || !passage.quote ||
        (passage.bookId && passage.bookId !== bookId && passage.bookId !== bookKey(ctx, bookId))) continue
    const first = candidate.quote.indexOf(passage.quote)
    if (first < 0) continue
    const repeated = candidate.quote.indexOf(passage.quote, first + 1) >= 0
    const relative = repeated ? passage.offset : first
    if (relative === undefined || !candidate.quote.startsWith(passage.quote, relative)) continue
    const offset = candidate.start + relative
    const duplicate = evidence.citations.find(citation => citation.block === candidate.block && citation.offset === offset &&
      citation.quote === passage.quote)
    if (!duplicate && evidence.citations.length === maxPassages) continue
    const id = duplicate?.id ?? `${bookKey(ctx, bookId)}-e${evidence.citations.length + 1}`
    if (passage.finding && !evidence.findings?.[id]) {
      evidence.findings ??= {}
      evidence.findings[id] = passage.finding
    }
    const old = evidence.readingNotes?.[id]
    const matched = [...new Set([...(old?.sections ?? []), ...(passage.sections?.filter(number => assigned.has(number)) ?? [])])]
    const { use, voice, speaker, limit } = passage
    if (matched.length || use || voice || speaker || limit) {
      evidence.readingNotes ??= {}
      evidence.readingNotes[id] = { sections: matched.length ? matched : undefined,
        use: old?.use ?? use, voice: old?.voice ?? voice, speaker: old?.speaker ?? speaker, limit: old?.limit ?? limit }
    }
    if (duplicate) continue
    evidence.citations.push({
      id, bookId, sourceId: source.id, block: candidate.block, offset,
      quote: passage.quote, label: `《${source.title}》 · ${location(source.blocks[candidate.block], candidate.block)}`,
    })
  }
  return evidence
}

export async function compose(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, previous: SectionDraft[]): Promise<SectionDraft> {
  const subject = outline.sections[section]
  if (!subject) throw new Error('指定的读本节不存在')
  const indexed = citationIndex(ctx, evidence)
  const books = sectionBooks(outline, section)
  const history = previous.filter(item => item.section < section)
  const notes = new Map(evidence.flatMap(item => Object.entries(item.findings ?? {})))
  const research: ResearchedEvidence[] = evidence
  const readings = new Map(research.flatMap(item => Object.entries(item.readingNotes ?? {})))
  const input = {
    outline: modelOutline(ctx, outline), section, subject: modelOutline(ctx, outline).sections[section], books: modelBooks(ctx),
    requiredBooks: books.map(id => bookKey(ctx, id)),
    transition: history.at(-1)?.paragraphs.filter(row => row.kind !== 'quote' && row.kind !== 'notice')
      .slice(-2).map(row => clip(row.text, 320)),
  }
  const available = [...indexed.values()]
  const preferred = [...books, ...ctx.books.map(book => book.id).filter(id => !books.includes(id))]
  const ranked = await Promise.all(preferred.map(async bookId => {
    const group = available.filter(citation => citation.bookId === bookId)
    if (group.length < 2) return group
    const hits = group.some(citation => citation.block !== group[0].block)
      ? await ctx.search(bookId, `${subject.title} ${subject.question}`, 10) : []
    const rank = (block: number) => hits.includes(block) ? hits.indexOf(block) : hits.length
    const pertinent = (citation: typeof group[number]) => Number(readings.get(citation.id)?.sections?.includes(section + 1) ?? false)
    return group.sort((a, b) => pertinent(b) - pertinent(a) || rank(a.block) - rank(b.block))
  }))
  const ordered = interleave(ranked)
  const passages = fit(ordered.map(citation => ({
    ...evidenceRow(ctx, citation, 125), finding: notes.get(citation.id), readingNote: readings.get(citation.id),
  })),
    budget(ctx) - JSON.stringify(input).length - 1900)
  const result = await complete(ctx, [
    '接续 transition，只写 subject 正文，返回 {paragraphs:[{kind,text,refs}]}。以 passages 原文和相邻文句复核 finding 与 readingNote；它们只是取证备注。',
    '用 3–5 段。kind 只能取 scene、source、analysis、example、quote。source 只转述一部书，写明作者或书名。example 用于举例。独立引文填 {"kind":"quote","refs":["原句编号"]}，系统插入原句及归属。',
    '至少一段 analysis 说明证据怎样支持结论。问题中的类比、分工和研究员的 finding 都可能有误。书中未明确讨论的应用必须写成本文的推论，交代新增的前提和限度，不能写成作者给出的定义、例子或结论。',
    '对照直接依据与能改变结论的反例、条件。保留谁在说话和原文的适用范围，单个场景不足以推出人物长期动机或普遍规则。比较时两边都要有可核对依据。',
    'requiredBooks 是计划优先调查的材料，按实际依据选择。refs 是本段使用的证据编号数组。正文不含编号、标题、参考文献列表或 Markdown。',
  ].join('\n'), { ...input, passages }, draftResponse)
  if (!result?.paragraphs.length) throw new InvalidReply('写作回复缺少可核验的正文结构')
  return {
    section, paragraphs: result.paragraphs.map((row, index) => resolveQuotation({ ...row, id: `p${index + 1}` }, indexed)),
  }
}
