import { createHash } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { int, obj, opt, str, type Static } from '@earendil-works/pi-schema'
import { z } from 'zod'
import type { CompositionContext, Manuscript } from '../../shared/commission.js'
import type { Book, Citation } from '../../shared/types.js'
import { budget, complete, InvalidReply } from '../composition/schema.js'
import type { Claim } from './contract.js'
import { passage, spanOf } from './passages.js'
import type { Passage, Span } from './passages.js'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const brief = (value: unknown, limit: number) => typeof value === 'string'
  ? value.trim().slice(0, limit).replace(/[\ud800-\udbff]$/u, '') : ''
const list = (value: unknown, limit: number) => Array.isArray(value) ? value.slice(0, limit) : value == null ? [] : [value]
const words = (value: unknown, limit = 5, width = 280) => list(value, limit).map(entry => brief(entry, width)).filter(Boolean)
const integer = (value: unknown) => {
  const parsed = typeof value === 'string' && /^\d{1,15}$/u.test(value.trim()) ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}
const anchor = z.object({
  sourceId: z.preprocess(value => brief(value, 160) || undefined, z.string().optional()),
  block: z.preprocess(integer, z.number()), quote: z.string().min(1).max(100),
  offset: z.preprocess(integer, z.number().optional()),
  prefix: z.preprocess(value => typeof value === 'string' && value.length <= 120 ? value || undefined : undefined, z.string().optional()),
})
const claim = z.object({
  proposition: z.preprocess(value => brief(value, 280), z.string().min(1)),
  voice: z.preprocess(value => typeof value === 'string' ? value.trim().toLowerCase() : value, z.enum(['author', 'reported', 'gloss'])),
  anchors: z.preprocess(value => list(value, 6), z.array(z.unknown()).min(1)),
})
function unwrap(value: unknown): unknown {
  for (let depth = 0; depth < 4; depth++) {
    if (Array.isArray(value)) return { claims: value }
    const item = record(value)
    if ('claims' in item || 'correction' in item) return item
    if ('proposition' in item && 'anchors' in item) return { claims: [item] }
    const inner = item.result ?? item.data ?? item.output ?? item.reading
    if (inner === undefined) break
    value = inner
  }
  return value
}
const response = z.preprocess(unwrap, z.object({
  summary: z.unknown().optional(), claims: z.unknown().optional(), correction: z.unknown().optional(), terms: z.unknown().optional(),
  questions: z.unknown().optional(), focus: z.unknown().optional(), gap: z.unknown().optional(),
}).refine(item => Boolean(brief(item.summary, 280)) || list(item.claims, 1).length > 0 || 'correction' in item))

const extraction = `读完 passages，限本次给出的原文。输出 {summary,claims:[{topic,proposition,voice,speaker,core,anchors:[{block,quote}]}]}，通常 1–3 条。过渡段可回空 claims 并说明作用。每条只讲一个可核实的主张，跨段的前提、例证与结论分别列入 anchors，逐字短引保留原标点，每处最多100字，最多6处。删去缺证的细节，不写材料可用性或其他书的检索情况。block 抄原编号。单稿省 sourceId；多稿写物理 sourceId。唯一短引不要算 offset；重复时延长短引或给逐字 prefix。
逐条判定 core。去掉该命题就无法理解已读主稿的主要主张、关键机制、证明步骤或叙事转折时填 true。仅作例证、过渡或补充时填 false，每段可以没有核心命题。voice 取 author（作者明说）、reported（他人、编译者或人物的说法，附 speaker）、gloss（研读者的推理与归纳）。明确归属，类比或推断不得充作作者原话。主稿外的观点不替代原著立场。
可按需加 premises、argument、scope、counter；counter 只写原著给出的反例。可加 terms:[{title,definition,claim?,anchor?,aliases?}]。词义由已列命题的原句直接支撑时，claim 用从 1 起的命题编号。否则给这条词义自己的 anchor:{block,quote}，不能挂靠无关命题。questions 和 focus:{question,block,query?} 可省。只有看到明确缺页或不可辨识标记时才加 gap:{block,marker,reason}。只读到一段或节选本身不算缺口。遵循委托语言，保留原语引文。`
const again = '先查已给出的相邻原文。用 search_source 或 read_passage 按物理稿补查必要处，一次打开足够上下文。核对待查命题的条件、限制和主体，只收原文可支持的结果。'
const retry = ['只列一两条明确命题。reported 必填 speaker，说清是谁转述了谁。选唯一的逐字短引，省略无法核实的可选字段。',
  '只回 {summary,claims:[{proposition,voice,speaker,core,anchors:[{block,quote}]}]}。reported 必须指明 speaker，不得为省略说话者而更换 voice。空段可回 {summary,claims:[]}。']

export function readingBudget(ctx: CompositionContext, metadata: object) {
  const limit = Math.min(6800, budget(ctx) - JSON.stringify({ ...metadata, passages: [], focus: 'x'.repeat(280) }).length -
    extraction.length - again.length - Math.max(...retry.map(text => text.length)) - 420)
  if (limit < 250) throw new Error('模型上下文不足以安排深读，请选用更大的上下文。')
  return limit
}

export interface Findings {
  id: string
  summary: string
  claims: Claim[]
  citations: Citation[]
  glossary: { title: string; definition: string; aliases: string[]; citations: string[] }[]
  questions: string[]
  exposed: Span[]
  focus?: { question: string; block: number; query?: string }
  withheld?: RecheckCandidate[]
  /** The single anchored answer accepted for the supplied reread target. */
  rechecked?: string
  gap?: string
}

export type EvidenceSource = { manuscript: Manuscript; flags: boolean[]; auxiliary: boolean }

export interface RecheckCandidate {
  topic: string
  proposition: string
  sourceId?: string
  block?: number
  voice?: Claim['voice']
  speaker?: string
}

type RecheckTarget = RecheckCandidate & { sourceId: string; block: number }
const recheck = `只核对 target 中的那条候选。返回 {correction:{proposition,voice,speaker,core,anchors:[{block,quote}]}}。答不出就返回 {correction:null}。correction 只放与目标同一事实的证实或据原文收窄后的表述，保留适用条件。不要增加其他命题、术语或疑问。若目标包含数项，删去本段原文无法支持的部分。
至少一条短引须在 target.block 和 target.sourceId。逐字复制一小段，包含确切的原标点；中途换人或遇引号就另列短引，不能拼接、翻译或整段重写。若原文有「某曰」、人物名称或说话人标签，优先连同标签引用。人物或转引的话用 reported，speaker 抄原文可确认的说话人；不能省略或用作者代填。研读者的推断用 gloss，不沿用为作者或人物结论。不要写没有原文依据的补充或反面判断。`

function marked(value: unknown) {
  return value === true || value === 'true'
}

function selection(output: z.infer<typeof response>, target: RecheckTarget) {
  const input = list(output.claims, 8).map(record)
  // Check the markers before validating rows: an invalid second answer is still ambiguous.
  if (Array.isArray(output.claims) && output.claims.length > input.length) return
  const markedRows = input.filter(item => marked(item.rechecked))
  if (markedRows.length > 1) return
  if ('correction' in output) {
    if (input.length || !output.correction) return
    return record(output.correction)
  }
  if (markedRows.length) return markedRows[0]
  const unchanged = input.filter(item => item.rechecked !== false && item.rechecked !== 'false' &&
    brief(item.proposition, 280) === target.proposition)
  if (unchanged.length === 1) return unchanged[0]
}

// Recognize an explicit local attribution where it is adjacent to the anchored words.
// Leave attribution to the supplied speaker when the source has no clear speech label.
function speechLabel(cite: Citation, sources: Map<string, EvidenceSource>) {
  const text = sources.get(cite.sourceId)?.manuscript.blocks[cite.block]?.text ?? ''
  const from = Math.max(0, cite.offset - 100)
  const surrounding = text.slice(from, cite.offset + cite.quote.length)
  const pattern = /(?:^|[。！？；\n」』”])\s*([\p{Script=Han}]{1,8}|[A-Z][a-z]+(?: [A-Z][a-z]+){0,2} )\s*(?:曰|說|说|said|wrote)\s*[：:]\s*([「『“"]?)/gu
  const closeQuote: Record<string, string> = { '「': '」', '『': '』', '“': '”', '"': '"' }
  let speaker: string | undefined
  for (const match of surrounding.matchAll(pattern)) {
    const start = from + match.index
    const end = start + match[0].length
    if (end > cite.offset) {
      if (start <= cite.offset + 1) speaker = match[1].trim()
      continue
    }
    const between = text.slice(end, cite.offset)
    const closing = closeQuote[match[2]]
    if (closing ? !between.includes(closing) : !/[。！？!?\n]/u.test(between)) speaker = match[1].trim()
  }
  return speaker
}

function correctionSpeaker(book: Book, target: RecheckTarget, voice: Claim['voice'], name: string, anchors: Citation[],
  sources: Map<string, EvidenceSource>) {
  const local = anchors.filter(cite => cite.sourceId === target.sourceId && cite.block === target.block)
  if (!local.length) return
  const labels = new Set(anchors.flatMap(cite => speechLabel(cite, sources) ?? []))
  if (target.voice && target.voice !== voice && !(target.voice === 'author' && voice === 'reported' && name && labels.has(name))) return
  if (voice === 'gloss') return '研读者'
  if (voice === 'author') {
    const author = book.author || '原著作者'
    if (name && name !== author || labels.size && ![...labels].every(label => label === author)) return
    return author
  }
  // Recover an omitted name only when the same explicit attribution covers all evidence.
  const attributions = anchors.map(cite => speechLabel(cite, sources))
  const speaker = name || (attributions[0] && attributions.every(label => label === attributions[0]) ? attributions[0] : '')
  if (!speaker || /^(?:作者|原著作者|说话者|被引者|转述者|不详|未知|unknown|author)$/iu.test(speaker) ||
      target.voice === 'reported' && target.speaker && speaker !== target.speaker ||
      labels.size && ![...labels].every(label => label === speaker)) return
  return speaker
}

export function citationFor(book: Book, reference: z.infer<typeof anchor>, exposed: Passage[], sources: Map<string, EvidenceSource>) {
  if (!reference.quote.trim()) return
  if (!reference.sourceId && new Set(exposed.map(row => row.sourceId)).size > 1) return
  const visible = exposed.filter(row => row.block === reference.block &&
    (!reference.sourceId || reference.sourceId === row.sourceId))
  let quote = reference.quote
  // A transcription sometimes adds a closing quote at a cut, or puts a
  // period where the source continues with a semicolon. Keep the verbatim
  // prefix only. Never normalize characters or internal punctuation here.
  if (!visible.some(row => row.text.includes(quote))) {
    const cut = /[。！？!?；][」』”"]$/u.test(quote) ? quote.slice(0, -1)
      : quote.endsWith('。') ? quote.slice(0, -1) : ''
    if (cut.trim().length < 8) return
    quote = cut
  }
  const matches = new Map<string, { citation: Citation; prefix: boolean }>()
  for (const row of visible) {
    const source = sources.get(row.sourceId)?.manuscript
    const original = source?.blocks[row.block]
    if (!source || !original) continue
    for (let at = row.text.indexOf(quote); at >= 0; at = row.text.indexOf(quote, at + 1)) {
      const offset = row.from + at
      if (!original.text.startsWith(quote, offset)) continue
      if (quote !== reference.quote && reference.quote.endsWith('。') &&
          !/[；;]/u.test(row.text[at + quote.length] ?? '')) continue
      const id = 'cite-' + createHash('sha256').update(JSON.stringify([row.sourceId, row.block, offset, quote.length])).digest('hex')
      const label = `${source.title} · ${original.label ?? (original.page ? `第 ${original.page} 页` : `原文第 ${row.block + 1} 段`)}`
      const citation = { id, bookId: book.id, sourceId: row.sourceId, block: row.block, offset, quote, label }
      matches.set(id, { citation, prefix: Boolean(matches.get(id)?.prefix || reference.prefix && row.text.slice(0, at).endsWith(reference.prefix)) })
    }
  }
  const candidates = [...matches.values()]
  if (candidates.length === 1) return candidates[0].citation
  const offsets = candidates.filter(item => reference.offset === item.citation.offset)
  const prefixes = candidates.filter(item => item.prefix)
  if (offsets.length === 1 && prefixes.length === 1 && offsets[0] !== prefixes[0]) return
  return offsets.length === 1 ? offsets[0].citation : prefixes.length === 1 ? prefixes[0].citation : undefined
}

function readingTools(ctx: CompositionContext, sources: Map<string, EvidenceSource>, exposed: Passage[], signal: AbortSignal) {
  const limit = Math.min(2800, Math.floor(budget(ctx) / 6))
  const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: undefined })
  const open = (sourceId: string, block: number, offset: number) => {
    const source = sources.get(sourceId)
    const item = source?.manuscript.blocks[block]
    if (!source?.flags[block] || !item || !Number.isSafeInteger(offset) || offset < 0 || offset >= item.text.length) return
    const code = item.text.charCodeAt(offset)
    const from = code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
    const to = Math.min(item.text.length, from + limit)
    const end = item.text.charCodeAt(to)
    const row = passage(source.manuscript, block, from, end >= 0xdc00 && end <= 0xdfff ? to - 1 : to)
    exposed.push(row)
    return row
  }
  const sourceId = str({ minLength: 1 })
  const readParameters = obj({ sourceId, block: int({ minimum: 0 }), offset: opt(int({ minimum: 0 })) })
  const searchParameters = obj({ sourceId, query: str({ minLength: 1, maxLength: 120 }) })
  return [defineTool({
    name: 'read_passage', label: '复读原文区间',
    description: '从本书的物理 sourceId、零起 block 和可选的 UTF-16 offset 打开一段原文，返回实际区间。',
    parameters: readParameters,
    async execute(_id, input: Static<typeof readParameters>, toolSignal) {
      signal.throwIfAborted()
      toolSignal?.throwIfAborted()
      return reply(open(input.sourceId, input.block, input.offset ?? 0) ?? { error: '区间不在本书可读材料内。' })
    },
  }), defineTool({
    name: 'search_source', label: '定位本书证据',
    description: '在本书一个物理 sourceId 中查关键词，最多返回两处原文区间。',
    parameters: searchParameters,
    async execute(_id, input: Static<typeof searchParameters>, toolSignal) {
      signal.throwIfAborted()
      toolSignal?.throwIfAborted()
      const source = sources.get(input.sourceId)
      const query = input.query.trim()
      if (!source || !query) return reply([])
      const blocks = await ctx.search(input.sourceId, query, 5)
      signal.throwIfAborted()
      toolSignal?.throwIfAborted()
      const passages: Passage[] = []
      for (const block of new Set(blocks)) {
        const text = source.manuscript.blocks[block]?.text ?? ''
        const literal = text.indexOf(query)
        const row = open(input.sourceId, block, Math.max(0, literal - Math.floor(limit / 3)))
        if (row) passages.push(row)
        if (passages.length === 2) break
      }
      return reply(passages)
    },
  })]
}

export async function extract(ctx: CompositionContext, id: string, book: Book, metadata: object, rows: Passage[],
  sources: Map<string, EvidenceSource>, signal: AbortSignal, attempt: number, focus?: string, target?: RecheckTarget): Promise<Findings> {
  signal.throwIfAborted()
  const exposed = [...rows]
  const system = target ? recheck : [extraction, focus && again, attempt > 1 && retry[Math.min(attempt - 2, retry.length - 1)]].filter(Boolean).join('\n')
  const unresolved: Findings = { id, summary: '定向复核未能为候选命题取得确切出处和归属。',
    claims: [], citations: [], glossary: [], questions: [], exposed: rows.map(spanOf) }
  const output = await complete(ctx, system, { ...metadata, focus, target, passages: rows }, response,
    focus && !target ? readingTools(ctx, sources, exposed, signal) : undefined).catch(error => {
      signal.throwIfAborted()
      if (!target || !(error instanceof InvalidReply)) throw error
      return undefined
    })
  signal.throwIfAborted()
  if (!output) {
    if (target) return unresolved
    throw new InvalidReply('研读结果格式不完整。')
  }
  const citations = new Map<string, Citation>()
  const byNumber = new Map<number, Claim>()
  const rechecked: string[] = []
  const withheld: NonNullable<Findings['withheld']> = []
  const inputClaims = target ? list(selection(output, target), 1) : list(output.claims, 8)
  for (const [i, item] of inputClaims.entries()) {
    const fields = record(item)
    const parsed = claim.safeParse(fields)
    const topic = brief(fields.topic, 100) || brief(fields.proposition, 100)
    const proposition = brief(fields.proposition, 280)
    const claimedSpeaker = brief(fields.speaker, 280)
    const resolved = parsed.success ? parsed.data.anchors.map(raw => {
      const reference = anchor.safeParse(raw)
      return reference.success ? citationFor(book, reference.data, exposed, sources) : undefined
    }) : []
    if (!parsed.success || resolved.some(cite => !cite) || (!target && parsed.data.voice === 'reported' && !claimedSpeaker)) {
      const missing = Math.max(0, resolved.findIndex(cite => !cite))
      const failedAnchor = record(list(fields.anchors, 6)[missing])
      withheld.push({ topic, proposition, sourceId: brief(failedAnchor.sourceId, 160) || undefined, block: integer(failedAnchor.block),
        voice: parsed.success ? parsed.data.voice : undefined, speaker: claimedSpeaker || undefined })
      continue
    }
    const verified = resolved.filter((cite): cite is Citation => cite !== undefined)
    const auxiliary = verified.every(cite => sources.get(cite.sourceId)?.auxiliary)
    const voice = auxiliary && parsed.data.voice === 'author' ? 'reported' : parsed.data.voice
    const speaker = target ? correctionSpeaker(book, target, voice, claimedSpeaker, verified, sources)
      : claimedSpeaker || (auxiliary && voice === 'reported' ? '附属材料作者' : voice === 'author' ? book.author || '原著作者' : '研读者')
    if (!speaker) continue
    for (const cite of verified) citations.set(cite.id, cite)
    byNumber.set(i + 1, { topic, proposition, premises: words(fields.premises), argument: brief(fields.argument, 280),
      scope: brief(fields.scope, 280), counter: brief(fields.counter, 280) || undefined, voice, speaker,
      core: !auxiliary && (fields.core === true || fields.core === 'true'), id: `claim-${id}-${i + 1}`, bookId: book.id,
      citations: [...new Set(verified.map(cite => cite.id))], sourceUnitIds: [id] })
    if (target || focus && fields.rechecked === true) rechecked.push(byNumber.get(i + 1)!.id)
  }
  if (target) {
    const correction = byNumber.get(1)
    if (!correction) return unresolved
    return { ...unresolved, summary: correction.proposition, claims: [correction], citations: [...citations.values()], rechecked: correction.id }
  }
  if (inputClaims.length && !byNumber.size) {
    if (withheld.some(item => item.voice === 'reported' && !item.speaker)) throw new InvalidReply('转述命题缺少说话者。')
    throw new InvalidReply('研读命题没有可核实的原文短引。')
  }
  const glossary = list(output.terms, 8).flatMap(item => {
    const term = record(item)
    const title = brief(term.title, 100), definition = brief(term.definition, 280)
    if (!title || !definition) return []
    let refs = byNumber.get(integer(term.claim) ?? 0)?.citations
    if (term.anchor != null) {
      const own = anchor.safeParse(term.anchor)
      const cite = own.success && citationFor(book, own.data, exposed, sources)
      // A broken explicit source cannot fall back to a different assertion.
      if (!cite) return []
      citations.set(cite.id, cite)
      refs = [cite.id]
    }
    return refs ? [{ title, definition, aliases: words(term.aliases, 5, 100), citations: refs }] : []
  })
  const proposed = record(output.focus)
  const block = integer(proposed.block), question = brief(proposed.question, 280)
  const focusResult = question && block !== undefined && rows.some(row => row.block === block)
    ? { question, block, query: brief(proposed.query, 120) || undefined } : undefined
  const diagnostic = record(output.gap)
  const marker = typeof diagnostic.marker === 'string' && diagnostic.marker.length <= 100 ? diagnostic.marker : ''
  const sourceDamage = /缺页|缺頁|字迹不清|文字缺失|无法辨认|無法辨認|识别失败|識別失敗|missing page|illegible|unreadable|page manquante|判読不能|\ufffd/iu
  const gap = sourceDamage.test(marker) && rows.some(row => row.block === integer(diagnostic.block) && row.text.includes(marker))
    ? brief(diagnostic.reason, 280) || undefined : undefined
  const claims = [...byNumber.values()]
  return { id, summary: brief(output.summary, 280) || claims[0].proposition, claims, citations: [...citations.values()],
    glossary, questions: words(output.questions), exposed: exposed.map(spanOf), focus: focusResult,
    withheld: withheld.length ? withheld : undefined, rechecked: rechecked.length === 1 ? rechecked[0] : undefined, gap }
}
