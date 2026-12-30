import { z } from 'zod'
import type { Citation, Concept } from '../../shared/types.js'
import { budget, citationIndex } from '../composition/schema.js'
import { ask, batches, batchSize, clip, coversCitation, editorialNotation, evidenceTools, groupBy, ids, ModelIds, recover, settledMap, text, unique, valid, withEvidence } from '../editor/support.js'
import type { BookPack, Claim, ReadingResult, ResearchRun } from '../research/contract.js'

export interface Knowledge {
  archive?: import('../../shared/archive.js').ResearchArchive
  claims: Claim[]
  concepts: Concept[]
  citations: Map<string, Citation>
  gaps: { bookId: string; message: string }[]
  dependencies: string[]
}

const lexicalReply = z.object({
  concepts: z.array(z.unknown()).max(8).optional(),
  removed: z.array(z.unknown()).max(8).optional(),
}).refine(reply => reply.concepts !== undefined || reply.removed !== undefined)
const removal = z.union([text, z.object({ from: text.optional(), id: text.optional(), seedId: text.optional() })
  .transform(item => unique([item.from, item.id, item.seedId].filter((id): id is string => Boolean(id))))
  .refine(ids => ids.length === 1).transform(ids => ids[0])])
const lexicalText = z.string().nullish().transform(value => value?.trim() || undefined)
const lexicalEntry = z.object({
  title: lexicalText, definition: lexicalText, example: lexicalText, distinction: lexicalText,
  // Blank or non-text aliases cannot identify a term. The anchored seed's aliases still survive.
  aliases: z.union([z.string(), z.array(z.unknown())]).nullish().transform(values => {
    const entries = typeof values === 'string' ? [values] : values ?? []
    return entries.slice(0, 12).flatMap(value =>
      typeof value === 'string' && value.trim() && value.trim().length <= 110 ? [value.trim()] : [])
  }),
  refs: z.union([ids, text.transform(ref => [ref])]).nullish().transform(value => value ?? []),
  from: text.nullish(), seedId: text.nullish(),
})

interface Seed {
  id: string
  title: string
  aliases: string[]
  definition: string
  refs: string[]
}

type LexRow = { claim: Claim } | { seed: Seed }
interface LexicalBatch {
  concepts: Concept[]
  failed: boolean
  unitId: string
  /** Older completed units have no withdrawal list. */
  removed?: string[]
}

export function claimCard(claim: Claim, keys: ModelIds, tight = false, compactId = false) {
  return {
    id: keys.show('claim', claim.id, compactId), bookId: keys.show('book', claim.bookId),
    topic: clip(claim.topic, tight ? 56 : 84), proposition: clip(claim.proposition, tight ? 115 : 220),
    premises: claim.premises.slice(0, tight ? 2 : 4).map(value => clip(value, tight ? 42 : 110)),
    argument: claim.argument === claim.proposition ? undefined : clip(claim.argument, tight ? 85 : 220),
    scope: claim.scope && clip(claim.scope, tight ? 52 : 100), counter: claim.counter && clip(claim.counter, tight ? 50 : 100),
    voice: claim.voice, speaker: claim.speaker && clip(claim.speaker, 72),
    refs: keys.showAll('ref', claim.citations.slice(0, tight ? 3 : 6)),
  }
}

function glossarySeeds(pack: BookPack, citations: Knowledge['citations']): Seed[] {
  return pack.glossary.flatMap((entry, index) => {
    const refs = unique(entry.citations.filter(id => citations.get(id)?.bookId === pack.book.id))
    return refs.length && entry.title.trim() && entry.definition.trim()
      ? [{ id: `g${index + 1}`, title: entry.title.trim(), definition: entry.definition.trim(),
          aliases: entry.aliases.map(alias => alias.trim()).filter(Boolean), refs }]
      : []
  })
}

function lexicalCard(row: LexRow, keys: ModelIds, tight: boolean, seedById: Map<string, Seed>) {
  return 'claim' in row ? { claim: claimCard(row.claim, keys, tight, seedById.has(row.claim.id)) } : {
    seed: { ...row.seed, id: keys.show('seed', row.seed.id),
      definition: clip(row.seed.definition, tight ? 135 : 200), aliases: row.seed.aliases.slice(0, tight ? 4 : 8),
      refs: keys.showAll('ref', row.seed.refs.slice(0, tight ? 3 : 6)) },
  }
}

function lexicalAnchors(item: z.infer<typeof lexicalEntry>, keys: ModelIds, seeds: Map<string, Seed>,
  claims: Map<string, Claim>, batchRefs: string[], citations: Knowledge['citations']) {
  // Older replies called the entry selector seedId even when they selected a claim.
  if (item.from && item.seedId && item.from !== item.seedId) return
  const selector = item.from ?? item.seedId
  const seed = selector ? seeds.get(keys.read('seed', selector) ?? '') : undefined
  const claim = selector ? claims.get(keys.read('claim', selector) ?? '') : undefined
  if (selector && !seed && !claim) return

  const refs: string[] = []
  const claimMentions: Claim[] = []
  for (const token of unique(item.refs)) {
    const ref = keys.read('ref', token)
    if (ref) {
      refs.push(ref)
      continue
    }
    const mentioned = claims.get(keys.read('claim', token) ?? '')
    if (!mentioned) return
    claimMentions.push(mentioned)
  }
  // A claim token alongside its explicit anchor was an extra pointer. With no
  // explicit anchor, only a single source passage is unambiguous.
  const explicit = new Set(refs)
  for (const mentioned of claimMentions) {
    if (mentioned.citations.some(ref => explicit.has(ref))) continue
    if (mentioned.citations.length !== 1) return
    refs.push(mentioned.citations[0])
  }
  if (!refs.length && claim?.citations.length === 1) refs.push(claim.citations[0])
  if (claim && !claim.citations.some(ref => refs.includes(ref))) return
  if (refs.some(ref => !batchRefs.includes(ref))) return
  // If an extra marker merely quotes a subset of a selected seed passage,
  // keep that approved passage. Do not extend the seed's scope.
  const scoped = refs.filter(ref => !seed || seed.refs.includes(ref))
  if (refs.some(ref => !scoped.some(id => coversCitation(citations, id, ref)))) return
  return { seed, refs: unique(scoped) }
}

function aliasesFor(title: string, aliases: string[]) {
  const seen = new Set([title.toLowerCase()])
  return aliases.filter(alias => {
    const key = alias.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function requestsRemoval(value: string) {
  // Compatibility with replies predating the removed field. A scope caveat
  // alone does not withdraw a term.
  const missingEvidence = /(?:缺乏|缺少)(?:直接)?(?:原文|文本|证据|出处)|(?:无法|不能|未|尚未|暂未)(?:由[^。！？]{0,45})?(?:直接)?(?:核实|验证|定位)|不构成[^。！？]{0,45}(?:证据|依据)/u
  const withdrawal = /(?<![不无])(?:需要?|须|应(?:当)?|宜|暂|建议)(?:先|予以|时)?撤(?:下|回|去|除|掉)?|(?:不(?:应|宜)|暂不)(?:收录|保留)/u
  const seedNeedsEvidence = /(?:原\s*(?:seed|词卡|词条|定义)|(?:本|该)(?:条|词卡|词条|义项)(?:定义)?)[^。！？]{0,180}(?:无法|不能|尚未|暂未)[^。！？]{0,45}(?:验证|核实|确认)[^。！？]{0,75}(?:待补出处|补(?:录|充)(?:正确)?(?:原句|出处))/iu
  return (missingEvidence.test(value) && withdrawal.test(value)) || seedNeedsEvidence.test(value)
}

const wireReference = '@E\\d+\\b'
const referenceList = `${wireReference}(?:\\s*[,，、;；]\\s*${wireReference})*`
const citationNotation = new RegExp(
  `[（(【\\[]\\s*(?:参见|见|据)?\\s*(${referenceList})\\s*[）)】\\]]|(?:例如|参见|如|见|据)\\s*(${wireReference})\\s*(?=[「『“"《]|所[言说述载嘆叹云])`, 'gu')
const internalId = /@[BCEHGPQRST]\d+\b|\bcite-[a-f0-9]{64}\b|(?:seed|条目|词卡|编号)\s*g\d+\b/giu

function sourceContains(quotes: string[], value: string) {
  return quotes.some(quote => quote.includes(value))
}

function literalRanges(value: string, quotes: string[]) {
  const ranges: Array<[number, number]> = []
  for (const quote of quotes) {
    for (let start = value.indexOf(quote); start !== -1; start = value.indexOf(quote, start + quote.length)) {
      ranges.push([start, start + quote.length])
    }
  }
  for (const match of value.matchAll(/「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)"|《([^》]+)》/gu)) {
    const quoted = match.slice(1).find(part => part !== undefined)!
    if (sourceContains(quotes, quoted)) ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

function cleanLexicalText(value: string | undefined, quotes: string[], inlineRef: (token: string) => boolean, name = false) {
  if (!value || (name && sourceContains(quotes, value))) return value
  const raw = literalRanges(value, quotes)
  const cleaned = value.replace(citationNotation, (match: string, aside: string | undefined,
    inline: string | undefined, start: number) => {
    if (raw.some(([from, to]) => start >= from && start + match.length <= to)) return match
    const tokens = (aside ?? inline ?? '').match(/@E\d+/gu) ?? []
    if (!tokens.length || !tokens.every(inlineRef)) return match
    if (aside) return ''
    return match.slice(0, match.indexOf(inline!)).trimEnd() + '原文'
  }).trim()
  const protectedRanges = literalRanges(cleaned, quotes)
  const editorial = [...cleaned.matchAll(internalId)].some(match => !protectedRanges.some(([start, end]) =>
    match.index >= start && match.index + match[0].length <= end))
  if (editorial || (!protectedRanges.length && editorialNotation(cleaned))) return undefined
  return cleaned || undefined
}

function conceptKey(definition: string, refs: string[]) {
  return JSON.stringify([definition.replace(/\s+/gu, ' ').trim(), [...refs].sort()])
}

function originalQuotes(refs: string[], citations: Knowledge['citations']) {
  return refs.flatMap(ref => {
    const citation = citations.get(ref)
    return citation ? [citation.quote] : []
  })
}

function fallbackConcept(seed: Seed, id: string, bookId: string, citations: Knowledge['citations']): Concept | undefined {
  const quotes = originalQuotes(seed.refs, citations)
  // A localized anchor alone does not verify the old definition. Without a
  // lexical decision, keep only a seed whose definition itself is verbatim.
  if (!sourceContains(quotes, seed.definition)) return
  const title = cleanLexicalText(seed.title, quotes, () => false, true)
  if (!title) return
  return { id, bookId, title, definition: seed.definition, citations: seed.refs, links: [],
    aliases: aliasesFor(title, seed.aliases.flatMap(alias => cleanLexicalText(alias, quotes, () => false, true) ?? [])) }
}

function reusedBatch(batch: LexicalBatch, bookId: string, scope: string[], citations: Knowledge['citations']) {
  if (batch.removed !== undefined) return { ...batch, removed: batch.removed }
  let failed = batch.failed
  const concepts = batch.concepts.flatMap(concept => {
    const quotes = originalQuotes(concept.citations, citations)
    const noLocalAlias = () => false
    const title = cleanLexicalText(concept.title, quotes, noLocalAlias, true)
    const definition = cleanLexicalText(concept.definition, quotes, noLocalAlias)
    if (concept.bookId !== bookId || !concept.citations.length || !concept.citations.every(ref => scope.includes(ref)) ||
        requestsRemoval(concept.distinction ?? '') || !title || !definition ||
        (/-seed-\d+$/u.test(concept.id) && !sourceContains(quotes, concept.definition))) {
      failed = true
      return []
    }
    const example = cleanLexicalText(concept.example, quotes, noLocalAlias)
    const distinction = cleanLexicalText(concept.distinction, quotes, noLocalAlias)
    if ((concept.example && !example) || (concept.distinction && !distinction)) failed = true
    const aliases = concept.aliases.flatMap(alias => cleanLexicalText(alias, quotes, noLocalAlias, true) ?? [])
    return [{ ...concept, title, definition, example, distinction, aliases }]
  })
  return { ...batch, concepts, failed, removed: [] as string[] }
}

export async function extractKnowledge(run: ResearchRun, reading: ReadingResult): Promise<Knowledge> {
  const citations = citationIndex(reading, reading.packs.map(pack => ({ bookId: pack.book.id, citations: pack.citations })))
  const claimCounts = new Map<string, number>()
  for (const claim of reading.packs.flatMap(pack => pack.claims)) {
    claimCounts.set(claim.id, (claimCounts.get(claim.id) ?? 0) + 1)
  }
  const products = await settledMap(reading.books, 2, async book => {
    const pack = reading.packs.find(item => item.book.id === book.id)
    const gaps: Knowledge['gaps'] = []
    const gap = (message: string) => gaps.push({ bookId: book.id, message: `《${book.title}》${message}` })
    if (!pack) {
      gap('缺少可供成书的精读成果。')
      return { claims: [], concepts: [], gaps, dependencies: [] }
    }
    const claims = pack.claims.flatMap((claim, index) => {
      const refs = unique(claim.citations.filter(id => citations.get(id)?.bookId === book.id))
      if (!refs.length && claim.core) gap(`核心命题「${claim.topic}」缺少有效出处。`)
      let id = claim.id
      if (!id || claimCounts.get(id) !== 1) {
        id = `cl-${book.id}-${index + 1}`
        while (claimCounts.has(id)) id += '-'
      }
      return refs.length && claim.bookId === book.id
        ? [{ ...claim, id, citations: refs }] : []
    })
    if (!claims.length) gap('缺少能写入正文的命题。')
    const seeds = glossarySeeds(pack, citations)
    if (seeds.length < pack.glossary.length) gap('部分术语缺少有效出处。')
    const rows: LexRow[] = [...seeds.map(seed => ({ seed })), ...claims.map(claim => ({ claim }))]
    const results = await settledMap(batches(rows, batchSize(run.ctx)), 2, async (batch, index) => {
      const unitId = `edit-lex-${book.id}-${index + 1}`
      const seedById = new Map(batch.flatMap(row => 'seed' in row ? [[row.seed.id, row.seed] as const] : []))
      const claimById = new Map(batch.flatMap(row => 'claim' in row ? [[row.claim.id, row.claim] as const] : []))
      const refs = unique(batch.flatMap(row => 'seed' in row ? row.seed.refs : row.claim.citations))
      const primaryRefs = batch.flatMap(row => ('seed' in row ? row.seed.refs : row.claim.citations).slice(0, 1))
      const fallback = (seeds: Seed[]) => seeds.flatMap((seed, order) =>
        fallbackConcept(seed, `${unitId}-seed-${order + 1}`, book.id, citations) ?? [])
      const result = await recover<LexicalBatch>(run, { id: unitId, role: 'lexicographer', stage: 'link', label: `析词《${book.title}》第 ${index + 1} 批`,
        bookId: book.id, input: { entries: batch.map(row => 'seed' in row ? row.seed.id : row.claim.id), selector: 'from' },
        dependsOn: [`read-pack-${book.id}`, ...(reading.coverage.coreOnly ? ['note-book-' + book.id] : [])] }, async ctx => {
        const keys = new ModelIds()
        const input = { book: { id: keys.show('book', book.id), title: clip(book.title, 85), author: clip(book.author, 55) },
          entries: batch.map(row => lexicalCard(row, keys, budget(ctx) < 6500, seedById)) }
        const reply = await ask(ctx, 'lexicon', `返回 {concepts:[{from,title?,definition?,aliases?,example?,distinction?,refs?}],removed?:[{from,reason?}]}。
核对每张旧词卡。证据不支持这层释义时，只在 removed 列出该 seed 的 id，勿把撤回理由写成词义。确认有效可只补字段。新词用条目 id 作 from，给简短名称和释义，不重复同一用法。
可沿用原句，需选出处才填 refs；正文、例子和边界不写编号。仅保留同义别名，区分原书与设例。不把分析推断当作者命题。先看 evidence，有疑义再调工具。JSON 内引号用「」或转义。`,
        withEvidence(ctx, input, citations, primaryRefs, refs, keys), lexicalReply, evidenceTools(ctx, reading, citations, refs, keys))
        const used = new Set<string>()
        const removed = new Set<string>()
        const concepts: Concept[] = []
        let rejected = 0
        for (const raw of reply.removed ?? []) {
          const entry = removal.safeParse(raw).data
          const id = entry && keys.read('seed', entry)
          if (id && seedById.has(id)) removed.add(id)
          else rejected++
        }
        const entries = (reply.concepts ?? []).map(raw => lexicalEntry.safeParse(raw).data)
        // Old replies put negative decisions in distinction. Resolve the seed
        // before reading refs so a mistaken anchor cannot resurrect that seed.
        const withdrawn = new Set<number>()
        for (const [order, item] of entries.entries()) {
          if (!item || !requestsRemoval(item.distinction ?? '')) continue
          withdrawn.add(order)
          if (item.from && item.seedId && item.from !== item.seedId) continue
          const selector = item.from ?? item.seedId
          const id = selector && keys.read('seed', selector)
          if (id && seedById.has(id)) removed.add(id)
          else rejected++
        }
        for (const [order, item] of entries.entries()) {
          if (withdrawn.has(order)) continue
          const anchors = item && lexicalAnchors(item, keys, seedById, claimById, refs, citations)
          if (anchors?.seed && removed.has(anchors.seed.id)) continue
          if (!item || !anchors || (anchors.seed ? used.has(anchors.seed.id) : !(item.title && item.definition && anchors.refs.length))) {
            rejected++
            continue
          }
          const { seed, refs: chosen } = anchors
          const anchored = chosen.length ? chosen : seed!.refs
          const quotes = originalQuotes(anchored, citations)
          const inlineRef = (token: string) => anchored.includes(keys.read('ref', token) ?? '')
          const title = cleanLexicalText(seed?.title ?? item.title, quotes, inlineRef, true)
          const rawDefinition = seed && !chosen.length ? seed.definition : item.definition ?? seed!.definition
          const definition = cleanLexicalText(rawDefinition, quotes, inlineRef)
          if (!title || !definition) {
            rejected++
            continue
          }
          const example = cleanLexicalText(item.example, quotes, inlineRef)
          const distinction = cleanLexicalText(item.distinction, quotes, inlineRef)
          if ((item.example && !example) || (item.distinction && !distinction)) rejected++
          const aliases = [...(seed?.aliases ?? []), ...item.aliases, ...(item.title ? [item.title] : [])]
            .flatMap(alias => cleanLexicalText(alias, quotes, inlineRef, true) ?? [])
          if (seed) used.add(seed.id)
          concepts.push({ id: `${unitId}-${order + 1}`, bookId: book.id, title, definition, example, distinction,
            aliases: aliasesFor(title, aliases), citations: anchored, links: [] })
        }
        valid(concepts.length || removed.size || !rejected, '这批词义都缺少有效编号或出处。')
        const missing = [...seedById.values()].filter(seed => !used.has(seed.id) && !removed.has(seed.id))
        return { concepts: [...concepts, ...fallback(missing)], removed: [...removed], failed: rejected > 0 || missing.length > 0, unitId }
      }, () => ({
        concepts: fallback([...seedById.values()]), removed: [],
        failed: true, unitId,
      }))
      return reusedBatch(result, book.id, refs, citations)
    })
    if (results.some(result => result.failed)) gap('部分概念的例子和边界有待核实。')
    const removedIds = new Set(results.flatMap(result => result.removed))
    if (removedIds.size) {
      const labels = unique(seeds.filter(seed => removedIds.has(seed.id) && !seed.title.match(internalId) && !editorialNotation(seed.title))
        .map(seed => '「' + clip(seed.title, 28) + '」'))
      const names = labels.slice(0, 4).join('、') + (labels.length > 4 ? '等' : '')
      gap(`${names || '部分词条'}的候选释义缺少足够的原著依据，已撤下。`)
    }
    const removedSenses = new Set(seeds.filter(seed => removedIds.has(seed.id)).map(seed => conceptKey(seed.definition, seed.refs)))
    const merged = new Map<string, Concept>()
    for (const concept of results.flatMap(result => result.concepts)) {
      const key = conceptKey(concept.definition, concept.citations)
      if (removedSenses.has(key)) continue
      const previous = merged.get(key)
      merged.set(key, previous ? {
        ...previous, aliases: aliasesFor(previous.title, [...previous.aliases, concept.title, ...concept.aliases]),
        example: previous.example ?? concept.example, distinction: previous.distinction ?? concept.distinction,
      } : concept)
    }
    return { claims, concepts: [...merged.values()], gaps,
      dependencies: results.map(result => result.unitId) }
  })
  return {
    citations, claims: products.flatMap(product => product.claims), concepts: products.flatMap(product => product.concepts),
    gaps: products.flatMap(product => product.gaps), dependencies: products.flatMap(product => product.dependencies),
  }
}

const relationType = z.enum(['支持', '修正', '冲突', '矛盾', '延伸', '扩展', '不可比', '未决', '因果', '前提', '辨析'])
  .transform(type => type === '矛盾' ? '冲突' as const : type === '扩展' ? '延伸' as const : type)
const relationEntry = z.object({
  left: text,
  right: text,
  leftRef: text.nullish(),
  rightRef: text.nullish(),
  fromConcept: text.nullish(),
  toConcept: text.nullish(),
  type: relationType,
  explanation: text.max(340),
})
const relationReply = z.object({ relations: z.array(z.unknown()).max(3) })

export type Relation = Omit<z.infer<typeof relationEntry>, 'leftRef' | 'rightRef' | 'fromConcept' | 'toConcept'> & {
  id: string; leftRef: string; rightRef: string; fromConcept?: string; toConcept?: string
  leftKind?: 'concept'; rightKind?: 'concept'
}

export function relationCard(row: Relation, keys: ModelIds, limit: number) {
  return { id: keys.show('relation', row.id), type: row.type, explanation: clip(row.explanation, limit),
    left: keys.show(row.leftKind ?? 'claim', row.left), right: keys.show(row.rightKind ?? 'claim', row.right),
    leftRef: keys.show('ref', row.leftRef), rightRef: keys.show('ref', row.rightRef) }
}

export function relevantConcepts(claims: Claim[], concepts: Concept[]) {
  return claims.flatMap(claim => concepts.filter(concept => concept.bookId === claim.bookId &&
    (concept.citations.some(ref => claim.citations.includes(ref)) ||
      [concept.title, ...concept.aliases].some(alias => claim.topic.includes(alias) || claim.proposition.includes(alias))))
    .slice(0, 4)).filter((concept, index, values) => values.findIndex(item => item.id === concept.id) === index)
}

export async function compare(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, sectionId: string,
  mechanism: string, claims: Claim[], dependencies: string[]) {
  const concepts = relevantConcepts(claims, knowledge.concepts)
  if (claims.length < 2 && concepts.length < 2) return { relations: [] as Relation[], failed: false }
  const unitId = `edit-compare-${sectionId}`
  const claimById = new Map(claims.map(claim => [claim.id, claim]))
  const conceptById = new Map(concepts.map(concept => [concept.id, concept]))
  const cross = new Set(claims.map(claim => claim.bookId)).size > 1
  const refs = unique([...claims.flatMap(claim => claim.citations), ...concepts.flatMap(concept => concept.citations)])
  return recover(run, { id: unitId, role: 'comparator', stage: 'link', label: '核对论证关系：' + mechanism,
    sectionId, input: { mechanism, claims: claims.map(claim => claim.id), concepts: concepts.map(concept => concept.id) },
    dependsOn: dependencies }, async ctx => {
    const keys = new ModelIds()
    const tight = budget(ctx) < 6500
    const input = { mechanism: clip(mechanism, tight ? 150 : 280), cross,
      claims: claims.map(claim => claimCard(claim, keys, tight)),
      books: tight ? undefined : reading.books.filter(book => claims.some(c => c.bookId === book.id))
        .map(book => ({ id: keys.show('book', book.id), title: clip(book.title, 85), author: clip(book.author, 48) })),
      concepts: concepts.slice(0, tight ? 6 : 12).map(({ id, bookId, title, definition, citations }) => ({
        id: keys.show('concept', id), bookId: keys.show('book', bookId), title: clip(title, 85),
        definition: clip(definition, tight ? 78 : 115), refs: keys.showAll('ref', citations.slice(0, tight ? 2 : 4)),
      })),
    }
    const reply = await ask(ctx, 'compare', `返回 {relations:[{left,right,type,explanation,leftRef?,rightRef?,fromConcept?,toConcept?}]}。
left/right 填实际比较的条目 id，命题或词义均可。每侧从该条目的 refs 选一句，只有它本身唯一出处时可省该侧 ref。
跨书用 支持、修正、冲突、延伸、不可比、未决，简述双方前提、可比范围或分歧。单书可用 辨析、因果、前提、未决，方向由原因或前提指向结果。
比较命题时，仅确有对应词义才填 fromConcept/toConcept。理由只写书名和具体内容，不写编号，也不把编者推论归给作者。先看 evidence，缺原句或上下文有疑义才回查。优先选最有解释力的一条，最多三条。没有实质联系可留空，勿因字面相似推导因果。`,
    withEvidence(ctx, input, knowledge.citations, claims.flatMap(claim => claim.citations.slice(0, 1)), refs, keys),
    relationReply, evidenceTools(ctx, reading, knowledge.citations, refs, keys))
    let droppedLink = false
    function endpoint(token: string, selected: string | null | undefined) {
      const claim = claimById.get(keys.read('claim', token) ?? '')
      const direct = conceptById.get(keys.read('concept', token) ?? '')
      const stated = selected ? conceptById.get(keys.read('concept', selected) ?? '') : undefined
      if (direct && selected && direct !== stated) return
      const item = claim ?? direct
      if (!item) return
      const term = direct ?? (stated?.bookId === item.bookId ? stated : undefined)
      return { item, term, direct: Boolean(direct), badLink: Boolean(selected && !term) }
    }
    const checked = reply.relations.flatMap((value, index): Relation[] => {
      const row = relationEntry.safeParse(value).data
      if (!row) return []
      const left = endpoint(row.left, row.fromConcept)
      const right = endpoint(row.right, row.toConcept)
      if (!left || !right) return []
      const from = left.term
      const to = right.term
      const linked = from && to && from !== to
      if (left.item === right.item && !linked) return []
      const leftRef = row.leftRef ? keys.read('ref', row.leftRef) : left.item.citations.length === 1 ? left.item.citations[0] : undefined
      const rightRef = row.rightRef ? keys.read('ref', row.rightRef) : right.item.citations.length === 1 ? right.item.citations[0] : undefined
      if (!leftRef || !rightRef || !(left.item.citations.includes(leftRef) || (linked && from.citations.includes(leftRef))) ||
          !(right.item.citations.includes(rightRef) || (linked && to.citations.includes(rightRef)))) return []
      if (left.item.bookId !== right.item.bookId && (['因果', '前提', '辨析'].includes(row.type) || leftRef === rightRef)) {
        return []
      }
      const names = new Map<string, string>()
      for (const [token, namedTerm, side] of [[row.left, row.fromConcept, left], [row.right, row.toConcept, right]] as const) {
        const book = reading.books.find(book => book.id === side.item.bookId)!
        const termName = side.term && `《${book.title}》的「${side.term.title}」`
        const description = side.direct && termName ? termName
          : 'voice' in side.item && side.item.voice === 'gloss' ? `对《${book.title}》的讲解` : `《${book.title}》的相关论述`
        names.set(token, description)
        if (token.startsWith('@')) names.set(token.slice(1), description)
        if (namedTerm && termName) {
          names.set(namedTerm, termName)
          if (namedTerm.startsWith('@')) names.set(namedTerm.slice(1), termName)
        }
      }
      // Here the model-generated explanation refers to its own endpoints.
      // Expand only those labels. Source quotes, paragraphs and term titles are untouched.
      const explanation = row.explanation.replace(/(?<![a-zA-Z0-9_@])@?[CT]\d+(?![a-zA-Z0-9_])/gu,
        token => names.get(token) ?? token)
      if (editorialNotation(explanation) || /@[BCEHGPQRST]\d+\b/u.test(explanation)) return []
      if (left.badLink || right.badLink || (!linked && (row.fromConcept || row.toConcept))) droppedLink = true
      return [{ id: `${unitId}-${index + 1}`, left: left.item.id, right: right.item.id, leftRef, rightRef,
        ...(left.direct ? { leftKind: 'concept' } : {}), ...(right.direct ? { rightKind: 'concept' } : {}),
        type: row.type, explanation, fromConcept: linked ? from.id : undefined, toConcept: linked ? to.id : undefined }]
    })
    valid(!reply.relations.length || checked.length, '比较没有可核验的双边出处。')
    const comparedAcrossBooks = checked.some(row =>
      knowledge.citations.get(row.leftRef)?.bookId !== knowledge.citations.get(row.rightRef)?.bookId)
    const relations = [...groupBy(checked, row => JSON.stringify(
      [row.leftKind, row.left, row.rightKind, row.right, row.type, row.fromConcept, row.toConcept])).values()].map(rows => rows[0])
    return { relations, failed: droppedLink || checked.length < reply.relations.length || (cross && !comparedAcrossBooks) }
  }, () => ({ relations: [], failed: true }))
}

export function attachRelations(concepts: Concept[], relations: Relation[]): Concept[] {
  return concepts.map(concept => {
    const links = new Map<string, Concept['links'][number]>()
    for (const row of relations) {
      const directed = ['因果', '前提', '修正', '延伸'].includes(row.type)
      const target = row.fromConcept === concept.id ? row.toConcept :
        !directed && row.toConcept === concept.id ? row.fromConcept : undefined
      if (!target) continue
      const key = `${row.type}:${target}`
      if (!links.has(key)) links.set(key, { to: target, type: row.type, directed,
        citations: unique([row.leftRef, row.rightRef]), explanation: row.explanation })
    }
    return { ...concept, links: [...links.values()] }
  })
}
