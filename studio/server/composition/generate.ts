import { z } from 'zod'
import type { CompositionContext, Outline, SourceBlock } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, draftResponse, evidenceRow, fit, InvalidReply, modelBooks, modelOutline, requiredBooks, value } from './schema.js'
import type { Evidence, SectionDraft } from './schema.js'

const outlineResponse = z.object({
  title: value.max(150),
  question: value.max(3000),
  books: z.array(z.object({ bookId: value, role: value.max(200) })),
  sections: z.array(z.object({ title: value.max(100), question: value.max(400) })).min(3).max(5),
})

function clip(text: string, length: number) {
  return text.length > length ? text.slice(0, length) + '…' : text
}

export async function propose(ctx: CompositionContext, previous?: Outline, feedback?: string): Promise<Outline> {
  if (!ctx.books.length) throw new Error('至少需要一本准备就绪的原著')
  const books = modelBooks(ctx)
  const input = { question: ctx.question, books, previous: previous ? modelOutline(ctx, previous) : undefined, feedback }
  const perBook = Math.min(2300, Math.floor((budget(ctx) - JSON.stringify(input).length - 1400) / books.length))
  const suggestions = await Promise.all(books.map(async (book, index) => {
    const id = ctx.books[index].id
    const source = ctx.sources.find(source => source.bookId === id)
    if (!source) return { ...book, samples: [] }
    const hits = await ctx.search(id, ctx.question || book.title, 3)
    const blocks = blockOrder(source.blocks, [hits]).slice(0, 3)
    const samples = fit(blocks.map(index => clip(source.blocks[index].text.trim(), 600)), perBook)
    return { ...book, samples }
  }))
  const result = await complete(ctx, [
    '你是研究负责人。先给用户一份简明的研究计划，供其确认主题和要点。返回 {title,question,books:[{bookId,role}],sections:[{title,question}]}。',
    'title 概括研究主题。每个 section 用短标题和一句具体问题说明将要查明什么，避免提前写出结论。每部书的 role 直接说明打算用它核实什么。',
    '一书一项，照录简短 bookId（如 b1、b2），不要用书名替代。在 role 中写出该书要核实的具体问题、检索用词或可能的反例。没有可用材料时注明证据范围，避免臆测作者。',
    '以用户的实际疑问为主线，3–5 节连续推进，节题具体，节问互不重复。从初步回答展开，按分问题安排证据、不同观点和适用边界，最后回到用户的问题。',
    '已提供的问题原样保留。用户未给问题时提出一个。若有修改意见，结合旧纲处理。',
  ].join('\n'), { ...input, books: suggestions }, outlineResponse)
  const ids = new Map(ctx.books.map((book, index) => [books[index].bookId, book.id]))
  const roles = new Map(result?.books.map(book => [ids.get(book.bookId) ?? book.bookId, book.role]))
  if (!result || result.books.length !== books.length || roles.size !== books.length || ctx.books.some(book => !roles.has(book.id))) {
    throw new InvalidReply('拟纲结果无效，需要 3–5 个研究要点和每本原著的唯一分工。')
  }
  if (new Set(result.sections.map(section => section.title)).size !== result.sections.length ||
      new Set(result.sections.map(section => section.question)).size !== result.sections.length) {
    throw new InvalidReply('研究要点包含重复的标题或问题。')
  }
  return {
    ...result,
    question: ctx.question.trim() ? ctx.question : result.question,
    books: ctx.books.map(book => ({ bookId: book.id, role: roles.get(book.id)! })),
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
const extraction = z.object({
  candidate: nonnegativeIndex,
  quote: value.min(6).max(280),
  finding: value.max(200).optional().catch(undefined),
  offset: nonnegativeIndex.optional().catch(undefined),
  bookId: value.optional(),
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

export async function extract(ctx: CompositionContext, outline: Outline, bookId: string): Promise<Evidence> {
  const book = ctx.books.find(book => book.id === bookId)
  const source = ctx.sources.find(source => source.bookId === bookId)
  const evidence: Evidence = { bookId, citations: [] }
  if (!book) throw new Error('无法为未纳入本书组的书稿提取证据')
  if (!source?.blocks.some(block => block.text.trim())) return evidence

  const role = outline.books.find(item => item.bookId === bookId)?.role ?? ''
  const queries = [outline.question, role || book.title, ...outline.sections.map(section => `${section.title} ${section.question}`)]
  const ranked = await Promise.all(queries.map(query => ctx.search(bookId, query, 5)))
  const order = blockOrder(source.blocks, ranked)
  const maxPassages = Math.min(12, Math.max(3, Math.floor((ctx.maxTokens || 2048) / 160)))
  const input = { book: { bookId: bookKey(ctx, bookId), title: book.title, author: book.author }, role, questions: queries, maxPassages }
  const windows = [0, 0.5, 1].flatMap(fraction => order.flatMap(block => {
    const text = source.blocks[block].text
    if (fraction > 0 && text.length <= 680) return []
    // Use a short overlapping window while keeping the real UTF-16 offset locally.
    const start = Math.round(fraction * Math.max(0, text.length - 680))
    return [{ block, start, quote: text.slice(start, start + 680) }]
  }))
  const candidates = fit(windows.map((row, candidate) => ({
    ...row, candidate, topics: ranked.flatMap((hits, index) => hits.includes(row.block) ? [index] : []),
  })), budget(ctx) - JSON.stringify(input).length - 1300)
  if (!candidates.length) throw new Error('原著证据片段无法纳入模型上下文预算')
  const result = await complete(ctx, [
    '你是只负责这部原著的研究员。按 role 调查分问题，提取可核查的证据。返回 {passages:[{candidate,quote,finding}]}，最多 maxPassages 项。',
    'candidate 是候选片段编号。逐字复制其中连续的一小段，保留原标点，通常 12–90 字。重复子串可给相对候选开头的 offset。',
    'finding 用一句话概括这条原文支持或限制了哪个判断，分清作者观点和转述。优先包含不同分问题的论据、反例和限定。topics 是本地检索得到的问题编号，供参考。',
    '只从给定片段复制。没有合用的原句时留空。',
  ].join('\n'), { ...input, candidates }, extracted)
  if (!result) throw new InvalidReply('提取证据的模型回复无法解析')
  const offered = new Map(candidates.map(row => [row.candidate, row]))
  for (const passage of result) {
    if (evidence.citations.length === maxPassages) break
    const candidate = offered.get(passage.candidate)
    if (!candidate || !passage.quote ||
        (passage.bookId && passage.bookId !== bookId && passage.bookId !== bookKey(ctx, bookId))) continue
    const first = candidate.quote.indexOf(passage.quote)
    if (first < 0) continue
    const repeated = candidate.quote.indexOf(passage.quote, first + 1) >= 0
    const relative = repeated ? passage.offset : first
    if (relative === undefined || !candidate.quote.startsWith(passage.quote, relative)) continue
    const offset = candidate.start + relative
    if (evidence.citations.some(citation => citation.block === candidate.block && citation.offset === offset &&
        citation.quote === passage.quote)) continue
    const id = `${bookKey(ctx, bookId)}-e${evidence.citations.length + 1}`
    if (passage.finding) {
      evidence.findings ??= {}
      evidence.findings[id] = passage.finding
    }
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
  const books = requiredBooks(outline, section)
  const history = previous.filter(item => item.section < section)
  const notes = new Map(evidence.flatMap(item => Object.entries(item.findings ?? {})))
  const input = {
    outline: modelOutline(ctx, outline), section, subject, books: modelBooks(ctx),
    requiredBooks: books.map(id => bookKey(ctx, id)),
    transition: history.at(-1)?.paragraphs.filter(row => row.kind !== 'quote' && row.kind !== 'notice')
      .slice(-2).map(row => clip(row.text, 320)),
  }
  const available = [...indexed.values()]
  const preferred = [...books, ...ctx.books.map(book => book.id).filter(id => !books.includes(id))]
  const ranked = await Promise.all(preferred.map(async bookId => {
    const group = available.filter(citation => citation.bookId === bookId)
    if (!group.length) return group
    const hits = await ctx.search(bookId, `${subject.title} ${subject.question}`, 10)
    const rank = (block: number) => hits.includes(block) ? hits.indexOf(block) : hits.length
    return group.sort((a, b) => rank(a.block) - rank(b.block))
  }))
  const ordered = Array.from({ length: Math.max(0, ...ranked.map(group => group.length)) }, (_, rank) =>
    ranked.flatMap(group => group[rank] ? [group[rank]] : [])).flat()
  const passages = fit(ordered.map(citation => ({
    ...evidenceRow(ctx, citation, 70), finding: notes.get(citation.id),
  })),
    budget(ctx) - JSON.stringify(input).length - 1900)
  const result = await complete(ctx, [
    '你是研究报告主笔。汇总研究员提供的 passages，按大纲只写当前分问题 subject 的正文，返回 {paragraphs:[{kind,text,refs}]}。用原文核对每条 finding，发现不符时以原文为准。',
    '整份报告回答同一个问题。第一节开头直接给出核心判断，后续各节接续 transition，最后一节说明结论适用的条件、证据局限和仍待回答的问题。按问题展开，避免逐本复述。',
    '通常写 3–5 段连贯的白话，段落之间推进论证。至少有一段 analysis 说明依据怎样支持判断或不同材料的分歧。每段至少 12 个实字。举例可用 example，虚构情境要点明是假设。',
    'kind=analysis 为有依据的推断，明确哪些是你的分析。kind=source 用自己的话转述一部书，写明作者或书名。必要时 kind=quote 逐字复制一条 passages.quote，refs 只含该 ref。系统会为整段引文加书名和引号。',
    '每个论点、转述和引语都在 refs 中列出实际使用的 ref。每本 requiredBooks 都要有证据用于分析、引述或转述。区分作者观点和转述。其他段落尽量不用引号，行内直接引文必须逐字来自所标的 quote。',
    '只写正文，ref 编号只填入 refs 数组，正文中不得出现 b1-e1 之类的标记。不要输出标题、参考文献列表或 Markdown。',
    '使用简明白话。转述、术语、设问和强调都不用引号。核对原文的否定词和限定条件，避免给原著补上未经说明的前提。',
  ].join('\n'), { ...input, passages }, draftResponse)
  if (!result?.paragraphs.length) throw new InvalidReply('写作回复缺少可核验的正文结构')
  return {
    section, paragraphs: result.paragraphs.map((row, index) => ({ ...row, id: `p${index + 1}` })),
  }
}
