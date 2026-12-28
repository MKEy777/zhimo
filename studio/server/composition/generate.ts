import { z } from 'zod'
import type { CompositionContext, Outline, SourceBlock } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, draftResponse, evidenceRow, fit, modelBooks, modelOutline, requiredBooks, sectionKey, value } from './schema.js'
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
    '为轻量读本拟纲。返回 {title,question,books:[{bookId,role}],sections:[{title,question}]}。',
    '一书一项，照录简短 bookId（如 b1、b2），不要用书名替代。说明每本书怎样帮助回答问题。没有可用材料时注明证据范围，避免臆测作者。',
    '以用户的实际疑问为主线，3–5 节连续推进，节题具体，节问互不重复。安排可读的情境、推理、例子、跨书异同和局限。',
    '已提供的问题原样保留。用户未给问题时提出一个。若有修改意见，结合旧纲处理。',
  ].join('\n'), { ...input, books: suggestions }, outlineResponse)
  const ids = new Map(ctx.books.map((book, index) => [books[index].bookId, book.id]))
  const roles = new Map(result?.books.map(book => [ids.get(book.bookId) ?? book.bookId, book.role]))
  if (!result || result.books.length !== books.length || roles.size !== books.length || ctx.books.some(book => !roles.has(book.id))) {
    throw new Error('拟纲结果无效：需要 3–5 节及每本原著的唯一角色')
  }
  if (new Set(result.sections.map(section => section.title)).size !== result.sections.length ||
      new Set(result.sections.map(section => section.question)).size !== result.sections.length) {
    throw new Error('拟纲结果含重复节题或节问')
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

  const queries = [outline.question, ...outline.sections.map(section => `${section.title} ${section.question}`)]
  const ranked = await Promise.all(queries.map(query => ctx.search(bookId, query, 5)))
  const order = blockOrder(source.blocks, ranked)
  const role = outline.books.find(item => item.bookId === bookId)?.role ?? ''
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
    '从这一本原著中提取可用于读本的证据。返回 {passages:[{candidate,quote}]}，最多 maxPassages 项。',
    'candidate 是候选片段编号。逐字复制其中连续的一小段，保留原标点，通常 12–90 字。重复子串可给相对候选开头的 offset。',
    '优先包含能回应不同节问的核心论点、具体理由、例子、反例和限定。topics 是本地检索得到的问题编号，供参考。',
    '只从给定片段复制。没有合用的原句时留空。',
  ].join('\n'), { ...input, candidates }, extracted)
  if (!result) throw new Error('提取证据的模型回复无法解析')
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
  const earlier = history.flatMap(item => item.concepts
    .filter(node => node.refs.length && node.refs.every(ref => indexed.has(ref)))).slice(-12)
  const input = {
    outline: modelOutline(ctx, outline), section, subject, books: modelBooks(ctx),
    requiredBooks: books.map(id => bookKey(ctx, id)), earlier,
    transition: history.at(-1)?.paragraphs.filter(row => row.kind !== 'quote')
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
  const passages = fit(ordered.map(citation => evidenceRow(ctx, citation, 70)),
    budget(ctx) - JSON.stringify(input).length - 1900)
  const result = await complete(ctx, [
    '围绕 subject 写一节可连读的正文，接上 transition。返回 {paragraphs:[{kind,text,refs}],concepts:[{term,definition,example,distinction,aliases,refs}],links:[{from,to,relation,refs}]}。',
    '写 5–7 段。scene、quote、source、analysis、example 每类至少一段。首段 kind=scene，用具体的人、动作、选择或困境引出问题；用 example 给出可检验推理的例子。接续上一节情境或留下的疑问。除 quote 外，每段至少 12 个实字，尽量在 100 字以内。',
    '写给第一次接触这些材料的人，用白话短句。先讲发生了什么，再解释原因。场景和例子只写日常动作与结果，不替作者发言。段落直接衔接，避免套话、标签和同义重复。除 quote 外避免给词语加引号。',
    'kind=quote 的 text 逐字照录一条 passages.quote，refs 只放该 ref，系统会排引号并标出处。kind=source 用自己的话准确转述一部书，一个或多个同书 refs。',
    'kind=analysis 展开从观点到结论的推理和前提，用 refs 连接使用的原著；比较要体现共识、分歧或适用边界。正文使用纯文本，勿写 Markdown、引号套引文或自行添加作者标签。',
    '每个 requiredBooks 中有材料的书，都至少有一段 quote 或 source 和一个词义。不可把书外常识、虚构例子或综合判断归给作者；证据不足时如实写此处待核实。',
    '每个词语都提供 definition（至少 8 个实字）、example 和区别或适用边界 distinction，term 必须逐字出现在正文中。词卡 refs 只用该词所属原著的证据，分别覆盖词义和本书内的区分。跨书对照写进综合段或图关系。',
    '图关系用具体短语，from/to 使用本节 term 或 earlier 的 id。links.refs 必须复用每个端点至少一条 refs，不能用第三本书的证据。多书节的每一本必写原著至少参与一条跨书关系；前节有异书词语时，还请把本节主概念接到 earlier。',
  ].join('\n'), { ...input, passages }, draftResponse)
  if (!result?.paragraphs.length) throw new Error('写作回复缺少可核验的正文结构')
  const key = sectionKey(section)
  const concepts = result.concepts.map((node, index) => ({ ...node, id: `${key}-c${index + 1}` }))
  function endpoint(value: string) {
    const same = concepts.filter(node => node.term === value)
    return same.length === 1 ? same[0].id : value
  }
  return {
    section, earlier, concepts,
    paragraphs: result.paragraphs.map((row, index) => ({ ...row, id: `p${index + 1}` })),
    links: result.links.map((edge, index) => ({
      ...edge, id: `l${index + 1}`, from: endpoint(edge.from), to: endpoint(edge.to),
    })),
  }
}
