import { defineTool } from '@earendil-works/pi-coding-agent'
import { int, obj, oneOf, str } from '@earendil-works/pi-schema'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Outline } from '../../shared/commission.js'
import { printedQuotation, quotedText } from '../composition/inline.js'
import { budget, fit, InvalidReply } from '../composition/schema.js'
import { claimCard, relationCard, relevantConcepts, type Knowledge, type Relation } from '../knowledge/index.js'
import type { Claim, ReadingResult, ResearchRun } from '../research/contract.js'
import type { ReaderPlan, SectionPlan } from './plan.js'
import { ask, batches, clip, coversCitation, editorialNotation, evidenceTools, ids, ModelIds, optionalText, recover, settledMap, text, toolsReply, unique, valid, withEvidence } from './support.js'

const rowFields = z.object({
  kind: z.enum(['p', 'quote', 'list']),
  purpose: z.enum(['lead', 'argument', 'example', 'comparison', 'bridge']),
  text: text.max(560).optional(),
  refs: ids,
  claimIds: ids,
  relationIds: ids,
})
const optionalIds = z.union([ids, text.transform(value => [value])]).nullish().transform(value => value ?? undefined)
const rowSchema = rowFields.partial().extend({
  text: z.string().max(560).nullish().transform(value => value?.trim() || undefined),
  refs: optionalIds,
  claimIds: optionalIds,
  relationIds: optionalIds,
})
const maxDraftRows = 8
const draftSchema = z.object({ title: optionalText(80), rows: z.array(z.unknown()).min(1).max(maxDraftRows) })
const reviewSchema = z.object({ issues: z.array(z.object({ target: text, reason: optionalText(240) })).max(24) })
const patchEntry = z.union([
  z.object({ target: text, action: z.enum(['keep', 'withdraw']) }),
  z.object({ target: text, action: z.literal('replace'), row: rowSchema }),
])
const patchSchema = z.object({ patches: z.array(z.unknown()).max(16) })

type Issue = { target: string; reason: string }
type ModelRow = z.infer<typeof rowFields>
type WireRow = z.infer<typeof rowSchema>
export type Row = ModelRow & { id: string; text: string; edited?: boolean; paraphrases?: string[] }
export interface SectionDraft {
  plan: SectionPlan
  title: string
  rows: Row[]
  gaps: string[]
  withdrawn: { id: string; reason: string }[]
}

export interface SectionInput {
  plan: SectionPlan
  claims: Claim[]
  relations: Relation[]
  contextRefs?: string[]
  conclusions?: { text: string; refs: string[] }[]
}

const rowFormat = '段落字段 {purpose,text?,kind?,refs?,claimIds?,relationIds?}。purpose: lead、argument、example、comparison、bridge。' +
  'kind 默认 p，可为 list 或 quote。quote 只给一个 refs 中的编号，原文由程序回填。术语引号不算直接引语。' +
  '主讲命题填 claimIds，可省 refs 沿用命题的全部原句。对照填 relationIds，程序补双边出处。空字段可省。'

function allowedRefs(input: SectionInput, knowledge: Knowledge) {
  if (input.plan.mode === 'conclusion') return input.contextRefs ?? []
  return unique([...(input.contextRefs ?? []), ...input.claims.flatMap(claim => claim.citations),
    ...input.relations.flatMap(row => [row.leftRef, row.rightRef]),
    ...relevantConcepts(input.claims, knowledge.concepts).flatMap(concept => concept.citations)])
}

/** Limit the closing chapter to arguments actually left in the reader. A
 * retracted argument may still exist in a book pack, quote, term or example.
 * Its original formulation must not leak back in through any of those paths. */
export function closingInput(section: SectionPlan, foundations: SectionDraft[], knowledge: Knowledge): SectionInput {
  const rows = foundations.flatMap(draft => draft.rows.filter(row =>
    row.kind !== 'quote' && ['argument', 'comparison'].includes(row.purpose) && row.refs.length))
  const original = new Map(knowledge.claims.map(claim => [claim.id, claim]))
  const examples = new Map<string, Claim>()
  for (const row of rows) {
    for (const id of row.claimIds) {
      const claim = original.get(id)
      if (!claim || examples.has(claim.bookId)) continue
      const citations = row.refs.filter(ref => knowledge.citations.get(ref)?.bookId === claim.bookId)
      if (!citations.length) continue
      examples.set(claim.bookId, {
        id, bookId: claim.bookId, topic: claim.topic, proposition: row.text, argument: row.text, premises: [],
        voice: 'gloss', scope: '', citations, core: claim.core, sourceUnitIds: [],
      })
    }
  }
  const claims = [...examples.values()].slice(0, 3)
  // Give every chapter a chance to be seen before taking more from a
  // long one. Where possible start with an actual two-sided discussion.
  const byChapter = new Map<string, Row[]>()
  const survived = new Set(rows)
  for (const draft of foundations) {
    const local = draft.rows.filter(row => survived.has(row))
    const all = byChapter.get(draft.plan.chapterId) ?? []
    all.push(...local)
    byChapter.set(draft.plan.chapterId, all)
  }
  const cross = (row: Row) => new Set(row.refs.map(ref => knowledge.citations.get(ref)?.bookId)).size > 1
  const groups = [...byChapter.values()].map(group => group.sort((a, b) => Number(cross(b)) - Number(cross(a))))
  const conclusions: { text: string; refs: string[] }[] = []
  for (let i = 0; i < 24 && conclusions.length < 24; i++) {
    for (const group of groups) {
      if (group[i] && conclusions.length < 24) conclusions.push({ text: clip(group[i].text, 145), refs: group[i].refs })
    }
  }
  return { plan: { ...section, extraIds: claims.map(claim => claim.id) }, claims, relations: [],
    contextRefs: unique(rows.flatMap(row => row.refs)), conclusions }
}

function finalReadings(input: SectionInput, keys: ModelIds, room: number) {
  if (!input.conclusions?.length || room < 250) return
  const rows = fit(input.conclusions.map(row => ({ text: row.text, refs: row.refs, overhead: 'x'.repeat(20) })), room)
  return rows.map(row => ({ text: row.text, refs: keys.showAll('ref', row.refs) }))
}

function digestSections(drafts: SectionDraft[]) {
  return drafts.map(draft => ({ sectionId: draft.plan.id, chapterId: draft.plan.chapterId, title: draft.title,
    unfinished: Boolean(draft.gaps.length || draft.withdrawn.length),
    readings: draft.rows.filter(row => row.kind !== 'quote' && ['argument', 'comparison'].includes(row.purpose))
      .map(row => ({ id: row.id, text: clip(row.text, 145), refs: row.refs })),
  }))
}

function digestTool(rows: ReturnType<typeof digestSections>, keys: ModelIds) {
  return defineTool({
    name: 'edit_read_digest', label: '查阅已写小节的论证摘要',
    description: '按章节顺序分页查看各小节的实际论证、比较、引用和未完成标记。',
    parameters: obj({ start: int({ minimum: 0 }) }),
    async execute(_call, { start }, signal) {
      signal?.throwIfAborted()
      const sections = rows.slice(start, start + 2).map(section => ({ ...section,
        sectionId: keys.show('section', section.sectionId), chapterId: keys.show('chapter', section.chapterId),
        readings: section.readings.map(row => ({ ...row, id: keys.show('paragraph', row.id), refs: keys.showAll('ref', row.refs) })),
      }))
      return toolsReply({ total: rows.length, sections })
    },
  })
}

function rowForModel(row: Row, keys: ModelIds, limit: number) {
  return { ...row, id: keys.show('paragraph', row.id), text: clip(row.text, limit),
    paraphrases: row.paraphrases?.slice(0, 3).map(phrase => clip(phrase, limit < 100 ? 18 : 60)),
    refs: keys.showAll('ref', row.refs), claimIds: keys.showAll('claim', row.claimIds),
    relationIds: keys.showAll('relation', row.relationIds) }
}

function fromModel(row: WireRow, keys: ModelIds, purpose: ModelRow['purpose'], original?: ModelRow): ModelRow {
  const refs = row.refs ? keys.resolveAll('ref', row.refs) : original?.refs ?? []
  const claimIds = row.claimIds ? keys.resolveAll('claim', row.claimIds) : original?.claimIds ?? []
  const relationIds = row.relationIds ? keys.resolveAll('relation', row.relationIds) : original?.relationIds ?? []
  // A duplicate parenthetical marker can be dropped only when it repeats
  // an actual structured field of this paragraph, in this call's namespace.
  const labels = new Set([...keys.showAll('ref', refs), ...keys.showAll('claim', claimIds), ...keys.showAll('relation', relationIds)])
  const plain = row.text?.replace(/[\[（(【]\s*(@[CER]\d+(?:\s*[,、，;；]\s*@[CER]\d+)*)\s*[\]）)】]/gu,
    (mark, items: string) => items.split(/\s*[,、，;；]\s*/u).every(label => labels.has(label)) ? '' : mark).trim()
  return {
    kind: row.kind ?? original?.kind ?? 'p', purpose: row.purpose ?? original?.purpose ?? purpose,
    text: plain ?? original?.text, refs, claimIds, relationIds,
  }
}

function normalize(model: ModelRow, id: string, input: SectionInput, knowledge: Knowledge, allowed: Set<string>,
  ctx: ResearchRun['ctx']): Row {
  // For explicitly typed paragraphs, a unique match to exact anchors can
  // recover a missing association. Shared anchors cannot distinguish claims.
  const argumentMatches = model.kind !== 'quote' && model.purpose === 'argument' && !model.claimIds.length
    ? input.claims.filter(claim => claim.citations.some(ref => model.refs.some(id => coversCitation(knowledge.citations, id, ref)))) : []
  const comparisonMatches = model.kind !== 'quote' && model.purpose === 'comparison' && !model.relationIds.length
    ? input.relations.filter(relation => model.refs.includes(relation.leftRef) && model.refs.includes(relation.rightRef)) : []
  const claimIds = unique(argumentMatches.length === 1 ? [argumentMatches[0].id] : model.claimIds)
  const relationIds = unique(comparisonMatches.length === 1 ? [comparisonMatches[0].id] : model.relationIds)
  const refs = unique(model.refs)
  if (model.kind !== 'quote') {
    // The relation already fixes its two anchors. Additional refs are
    // supplementary evidence, never substitutes for either endpoint.
    for (const relation of input.relations.filter(item => relationIds.includes(item.id))) {
      for (const ref of [relation.leftRef, relation.rightRef]) if (!refs.includes(ref)) refs.push(ref)
    }
    // Inherit a whole source set if the writer did not select excerpts.
    // Never choose one of several anchors on the writer's behalf, or
    // replace an explicit conflicting choice with a different claim.
    for (const claim of input.claims.filter(item => claimIds.includes(item.id))) {
      if (!model.refs.length || (claim.citations.length === 1 && relationIds.length)) {
        for (const ref of claim.citations) if (!refs.includes(ref)) refs.push(ref)
      }
    }
  }
  valid(refs.every(ref => allowed.has(ref) && knowledge.citations.has(ref)), '段落使用了任务范围以外的证据编号。')
  for (const claimId of claimIds) {
    const claim = input.claims.find(item => item.id === claimId)
    valid(claim && claim.citations.some(ref => refs.some(id => coversCitation(knowledge.citations, id, ref))),
      '命题必须与本段的原著出处对应。')
  }
  for (const relationId of relationIds) {
    const relation = input.relations.find(value => value.id === relationId)
    valid(relation && refs.includes(relation.leftRef) && refs.includes(relation.rightRef),
      '比较段必须保留双边出处。')
  }
  if (model.purpose === 'argument' && model.kind !== 'quote') {
    valid(refs.length && (claimIds.length || input.plan.mode !== 'body'), '论证段需要命题及原著依据。')
  }
  if (model.purpose === 'comparison' && !relationIds.length) {
    // Introductions and conclusions can summarize two anchored positions.
    // They do not commission or publish new graph edges.
    const sources = new Set(refs.map(ref => knowledge.citations.get(ref)?.bookId))
    valid(input.plan.mode !== 'body' && sources.size >= 2, '对照段需要已经核对的双方依据。')
  }
  if (model.kind === 'quote') valid(refs.length === 1 && !relationIds.length, '直引只允许一个原文编号。')
  const rendered = model.kind === 'quote' ? knowledge.citations.get(refs[0])?.quote : model.text
  valid(rendered, '段落正文或直接引文缺失。')
  valid(model.kind === 'quote' || !editorialNotation(rendered), '正文含内部编审编号。')
  const phrases: string[] = []
  const content = model.kind === 'quote' || !refs.length ? rendered : rendered.replace(quotedText(),
    (whole, a, b, c, d, offset: number) => {
      const phrase: string = a ?? b ?? c ?? d
      if (phrase.length < 4) return whole
      const printed = printedQuotation(ctx, knowledge.citations, refs, phrase)
      if (printed && refs.some(ref => knowledge.citations.get(ref)?.quote.includes(printed))) {
        return whole[0] + printed + whole.at(-1)
      }
      phrases.push(phrase)
      return (offset && /[”」』"]/.test(rendered[offset - 1]) ? '、' : '') + phrase
    })
  return { ...model, id, text: content, refs, claimIds, relationIds, ...(phrases.length ? { paraphrases: unique(phrases) } : {}) }
}

function routeTool(plan: ReaderPlan, reading: ReadingResult, keys: ModelIds) {
  const route = plan.chapters.map(({ id, title, sections }) => ({ id, title, sections: sections.length }))
  const books = reading.books.map(book => {
    const coverage = reading.coverage.books.find(item => item.bookId === book.id)
    const pack = reading.packs.find(item => item.book.id === book.id)
    return { ...book, scope: coverage?.scope, hasPack: Boolean(pack), thesis: clip(pack?.thesis ?? '', 140),
      spine: pack?.argumentSpine.slice(0, 3).map(point => clip(point, 72)),
      gaps: coverage?.gaps.length ?? 0 }
  })
  return defineTool({
    name: 'edit_read_route', label: '查阅冻结的读本路线',
    description: '分页查看已分配的章节路线或原著覆盖范围。start 从 0 开始。',
    parameters: obj({ start: int({ minimum: 0 }), kind: oneOf(['chapters', 'books']) }),
    async execute(_call, { start, kind }, signal) {
      signal?.throwIfAborted()
      return kind === 'books'
        ? toolsReply({ rows: books.slice(start, start + 5).map(book => ({ ...book, id: keys.show('book', book.id) })), total: books.length })
        : toolsReply({ rows: route.slice(start, start + 5).map(chapter => ({ ...chapter, id: keys.show('chapter', chapter.id) })),
          total: route.length })
    },
  })
}

export async function writeSection(run: ResearchRun, outline: Outline, reading: ReadingResult, knowledge: Knowledge,
  input: SectionInput, plan: ReaderPlan, dependencies: string[], foundations: SectionDraft[] = []): Promise<SectionDraft> {
  const section = input.plan
  const refs = allowedRefs(input, knowledge)
  const digest = digestSections(foundations)
  return recover<SectionDraft>(run, {
    id: `edit-write-${section.id}`, role: 'writer', stage: 'write', label: section.title, sectionId: section.id,
    input: { section, relations: input.relations, claimIds: input.claims.map(claim => claim.id),
      digest: digest.length ? createHash('sha256').update(JSON.stringify(digest)).digest('hex') : undefined },
    dependsOn: dependencies,
  }, async ctx => {
    const keys = new ModelIds()
    const tight = budget(ctx) < 6500
    const mode = {
      intro: '按需用 edit_read_route 查书目和范围。说明问题、阅读路线和各书主线，避免承诺缺口已补完。跨书判断要有两书 refs。',
      body: '以困惑或具体情境开篇。每个 section.claimIds 均在 argument 或 comparison 段解释并列入该段 claimIds，合讲可以列多个。选有依据的关系对读，标 relationIds，交代双方前提与推论边界。回应 requested。材料没有谈及读者问题时，讲透原书，不必引申。可举明示假设的具体例子，以 bridge 承接下一问。',
      conclusion: '直接回答读者问题。finalReadings 是修订后的实际论证摘要，claims 是其中的书别例子。以 evidence 原句为准，按需用 edit_read_digest 查其余小节。逐侧讲清主体和条件，再说明怎样并用或为何不可比。有两书依据时，至少一段用 comparison 和双方原句 refs 回应同一争点。不得从某段未提及推测整部作品没有讨论过某事。',
    }[section.mode]
    const cards = input.claims.map(claim => claimCard(claim, keys, tight))
    const payload = { section: { ...section, id: keys.show('section', section.id), chapterId: keys.show('chapter', section.chapterId),
      claimIds: keys.showAll('claim', section.claimIds), extraIds: keys.showAll('claim', section.extraIds),
      focus: clip(section.focus, tight ? 130 : 280), bridge: clip(section.bridge, 125),
      requested: section.requested?.map(point => ({ title: clip(point.title, 52), question: clip(point.question, tight ? 80 : 130) })) },
    question: clip(outline.question, tight ? 150 : 240), claims: cards,
    relations: input.relations.map(relation => relationCard(relation, keys, tight ? 85 : 200)),
    terms: section.mode === 'conclusion' ? undefined : relevantConcepts(input.claims, knowledge.concepts).slice(0, tight ? 4 : 8).map(({ bookId, title, aliases }) => ({
      bookId: keys.show('book', bookId), title: clip(title, tight ? 45 : 75),
      aliases: aliases.slice(0, tight ? 2 : 3).map(alias => clip(alias, tight ? 25 : 65)),
    })),
    books: section.mode === 'conclusion' && !tight ? booksForRefs(reading, knowledge, refs, keys) :
      reading.books.filter(book => input.claims.some(claim => claim.bookId === book.id)).map(book => {
      const pack = reading.packs.find(item => item.book.id === book.id)
      return { id: keys.show('book', book.id), title: clip(book.title, 85), author: clip(book.author, 55),
        scope: pack?.coverage.scope, thesis: pack && section.mode !== 'conclusion' ? clip(pack.thesis, tight ? 70 : 135) : undefined }
    }),
    digestSections: digest.length,
    route: !tight && section.mode !== 'body' ? plan.chapters.map(chapter => clip(chapter.title, 54)) : undefined }
    const tools = evidenceTools(ctx, reading, knowledge.citations, refs, keys)
    if (section.mode === 'intro') tools.push(routeTool(plan, reading, keys))
    if (section.mode === 'conclusion') tools.push(digestTool(digest, keys))
    const summary = finalReadings(input, keys, Math.max(0, (budget(ctx) - JSON.stringify(payload).length - 1200) * 0.55))
    const inline = withEvidence(ctx, { ...payload, finalReadings: summary }, knowledge.citations,
      [...input.relations.flatMap(row => [row.leftRef, row.rightRef]), ...input.claims.flatMap(claim => claim.citations.slice(0, 1)),
        ...(input.conclusions?.flatMap(row => row.refs) ?? [])],
      refs, keys)
    const scope = knowledge.archive && section.mode === 'body'
      ? '优先逐条写清主命题，按各自原句解释，跨段论证要保留所有相关出处。主命题尽量单独成段，另段再对读。有切题的跨书关系时优先用 comparison 讲清双方依据与边界，relationIds 填实际采用的那一条，不能用书内关系代替。仅据本段引用写事实，避免未经证明的排他性断言。本节只分到部分证据。过渡段承接本节论点，不能据此推断整组缺少原文或无法完成读者的委托。' : ''
    const reply = await ask(ctx, 'write', `给初学者写相连的短段落，通常4–7段，每段约60–150字。返回 {rows,title?}。${rowFormat}
${mode}${scope} 题目、分工和命题是查证线索，解释与它们冲突时依原句改正。先看 evidence，需补上下文才用工具。原话用 quote。正文用白话转述，只在结构字段写编号。分开写作者所说和编者的应用。不要替人物补动机或把例子推成规定。`, inline, draftSchema, tools)
    const allowed = new Set(refs)
    const rows: Row[] = []
    const withdrawn: SectionDraft['withdrawn'] = []
    for (const [index, value] of reply.rows.entries()) {
      const id = `${section.id}-p${index + 1}`
      const row = rowSchema.safeParse(value).data
      if (!row) {
        withdrawn.push({ id, reason: '段落结构无法核实。' })
        continue
      }
      const purpose = row.relationIds?.length ? 'comparison' : row.claimIds?.length ? 'argument'
        : index === 0 ? 'lead' : index === reply.rows.length - 1 ? 'bridge' : 'example'
      try {
        rows.push(normalize(fromModel(row, keys, purpose), id, input, knowledge, allowed, ctx))
      } catch (error) {
        if (!(error instanceof InvalidReply)) throw error
        withdrawn.push({ id, reason: error.message })
      }
    }
    const gaps: string[] = []
    if (section.mode === 'body') {
      valid(!section.claimIds.length || rows.some(row => row.kind !== 'quote' &&
        ['argument', 'comparison'].includes(row.purpose) && row.claimIds.some(id => section.claimIds.includes(id))),
      '本节没有主分配命题的可核验解释。')
    } else {
      valid(rows.some(row => row.kind !== 'quote' && row.refs.length), '导读或收束缺少与原著相接的论述。')
    }
    valid(rows.length, '本节没有可核验的段落。')
    const title = reply.title && !editorialNotation(reply.title) ? reply.title : section.title
    return { plan: section, title, rows, gaps, withdrawn }
  }, () => ({ plan: section, title: section.title, rows: [], withdrawn: [],
    gaps: ['起草多次未能形成有充分出处的正文。'] }))
}

function checkRowsTool(drafts: SectionDraft[], knowledge: Knowledge, keys: ModelIds, pageSize: number) {
  return defineTool({
    name: 'edit_read_section', label: '展开本次编审的正文',
    description: '按当前任务内的小节 id 回查对应段落、待核实位置和段落引用。start 从 0 开始。',
    parameters: obj({ sectionId: str({ minLength: 1, maxLength: 80 }), start: int({ minimum: 0 }) }),
    async execute(_call, { sectionId, start }, signal) {
      signal?.throwIfAborted()
      const original = keys.read('section', sectionId)
      const draft = original === undefined ? undefined : drafts.find(item => item.plan.id === original)
      if (!draft) return toolsReply({})
      return toolsReply({ title: draft.title, total: draft.rows.length, rows: draft.rows.slice(start, start + pageSize).map(row => ({
        ...rowForModel(row, keys, Infinity),
        sources: row.refs.flatMap(ref => {
          const citation = knowledge.citations.get(ref)
          return citation ? [keys.show('book', citation.bookId)] : []
        }),
      })), unavailable: keys.showAll('paragraph', draft.withdrawn.map(item => item.id)) })
    },
  })
}

function mergeIssues(issues: Issue[]) {
  const merged = new Map<string, string[]>()
  for (const issue of issues) merged.set(issue.target, [...(merged.get(issue.target) ?? []), issue.reason])
  return [...merged].map(([target, reasons]) => ({ target, reason: clip(unique(reasons).join('；'), 240) }))
}

function readIssues(reply: z.infer<typeof reviewSchema>, keys: ModelIds, targets: string[], knowledge: Knowledge) {
  const allowed = new Set(targets)
  return mergeIssues(reply.issues.map(issue => {
    const target = keys.resolve('paragraph', issue.target)
    valid(allowed.has(target), '审校标记了可修改范围以外的段落。')
    // A short alias in free-form feedback can point to another book in the
    // next call. Ground it while this review's alias table is still available.
    const reason = issue.reason?.replace(/@E\d+\b/gu, label => {
      const ref = keys.read('ref', label)
      const quote = ref && knowledge.citations.get(ref)?.quote
      return quote ? `原句「${clip(quote, 32)}」` : '所引材料'
    })
    return { target, reason: reason ?? '本段需要进一步核对。' }
  }))
}

function booksForRefs(reading: ReadingResult, knowledge: Knowledge, refs: string[], keys: ModelIds) {
  const used = new Set(refs.map(id => knowledge.citations.get(id)?.bookId))
  return reading.books.filter(book => used.has(book.id)).map(book => ({
    id: keys.show('book', book.id), title: clip(book.title, 64), author: clip(book.author, 38),
  }))
}

// Match standalone claims about the source set, not a limitation explicitly
// qualified by "本节" or a description of one particular excerpt.
const missingSourceClaim = /(?:^|[。！？\n])\s*(?:现有|所给|提供的|给定的?|当前)(?:材料|资料|书稿)(?:中|里)?(?:并)?(?:没有|未能?|不曾)(?:提供|给出|收录|包含|见到)[^。！？\n]{0,100}(?:原文|原句|引文)/u

async function reviewSection(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, input: SectionInput,
  draft: SectionDraft, revision: number, dependsOn: string, previous: Issue[] = []): Promise<Issue[]> {
  // The first pass covers the complete section. A follow-up checks just the
  // disputed rows still present, with the full section available as context.
  const rows = revision ? draft.rows.filter(row => previous.some(p => p.target === row.id)) : draft.rows
  if (!rows.length) return []
  const sectionId = draft.plan.id
  const issues = await recover(run, { id: `edit-review-${sectionId}-${revision}`, role: 'reviewer', stage: 'verify', sectionId,
    label: (revision ? '复核修改：' : '审校：') + draft.title, input: { rows: draft.rows, previous },
    toolRounds: revision ? 1 : 2, dependsOn: [dependsOn] }, async ctx => {
    const keys = new ModelIds()
    const tight = budget(ctx) < 6500
    const checkedRefs = rows.flatMap(row => row.refs)
    const payload = { sectionId: keys.show('section', sectionId), title: draft.title,
      books: tight ? undefined : booksForRefs(reading, knowledge, allowedRefs(input, knowledge), keys),
      focus: clip(draft.plan.focus, tight ? 130 : 240), bridge: clip(draft.plan.bridge, 95),
      requested: revision ? undefined : draft.plan.requested?.map(point => clip(point.question, tight ? 80 : 125)),
      rows: rows.map(row => rowForModel(row, keys, tight ? 85 : 340)),
      previous: previous.map(issue => ({ target: keys.show('paragraph', issue.target), reason: clip(issue.reason, tight ? 55 : 130) })),
      terminology: input.conclusions ? undefined : relevantConcepts(input.claims, knowledge.concepts).slice(0, tight ? 3 : 6).map(concept => ({
        title: clip(concept.title, 75), bookId: keys.show('book', concept.bookId), definition: clip(concept.definition, 90),
      })) }
    const summary = finalReadings(input, keys, (budget(ctx) - JSON.stringify(payload).length - 1200) * 0.45)
    const reply = await ask(ctx, 'review', `核验会误导读者的问题，返回 {issues:[{target,reason}]}，target 填 rows 中的段落 id，无问题列空数组。
按书名和原句逐个核对每段中的事实、推断和建议。核对说话人、行为主体、批评对象、否定、前提、因果方向。想一个原文容许而该段排除的反例，再决定是否把充分、必要、先后次序或推测写得太死。理由用原句关键词说明修法。先看 evidence，需要上下文才调工具。
${input.conclusions ? '对照定稿摘要 finalReadings，检查综合结论和前文有无矛盾。引用一书不能证明另一书缺少论述。跨书判断要逐侧核对原句，在同段列双方出处。' : ''}
${revision ? '仅复核 rows 中原问题及修订是否引入错误。按需回看邻段理解上下文，不得标记邻段。问题已解决就返回空数组。' : '有 requested 时检查有无据文回答或交代材料限度。结合实际文字判断开头、例子、承接能否让初学者读懂，确实影响理解时指出可补写的段落。'}
quote 已由原著回填。paraphrases 是改作转述的词句，检查转述是否忠实，若仍冒充原话请指出。术语引号、强调和摘要省略号本身无误。不要重抄正文或引文。`,
    withEvidence(ctx, { ...payload, finalReadings: summary }, knowledge.citations, checkedRefs, input.contextRefs ?? [], keys), reviewSchema, [checkRowsTool([draft], knowledge, keys, tight ? 2 : 4),
      ...evidenceTools(ctx, reading, knowledge.citations, allowedRefs(input, knowledge), keys)])
    return readIssues(reply, keys, rows.map(row => row.id), knowledge)
  }, () => rows.map(row => ({ target: row.id, reason: '本段的独立审校未能完成。' })))
  if (!knowledge.archive || input.plan.mode !== 'body') return issues
  // A section sees only its assigned evidence. Recheck scope after a keep or
  // replacement too, even if the model accepted its own limited evidence set.
  const scopeIssues = rows.filter(row => row.kind !== 'quote' && !row.refs.length &&
    (row.purpose === 'lead' || row.purpose === 'bridge') && missingSourceClaim.test(row.text))
  return mergeIssues([...issues, ...scopeIssues.map(row => ({ target: row.id,
    reason: '本节仅能查阅分配到的证据，不能据此断言全部材料缺少原句。请据本节论点重新衔接，无法核实时撤下。' }))])
}

export async function initialReview(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge,
  input: SectionInput, draft: SectionDraft) {
  return reviewSection(run, reading, knowledge, input, draft, 0, `edit-write-${draft.plan.id}`)
}

export async function auditBook(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, plan: ReaderPlan,
  question: string, drafts: SectionDraft[]) {
  const pages = batches(drafts, budget(run.ctx) < 6500 ? 3 : 7)
  const digest = digestSections(drafts)
  const digestHash = createHash('sha256').update(JSON.stringify(digest)).digest('hex')
  const reports = await settledMap(pages, 3, (page, index) => {
    const window = [...(pages[index - 1]?.slice(-1) ?? []), ...page, ...(pages[index + 1]?.slice(0, 1) ?? [])]
    const targetRows = page.flatMap(draft => draft.rows)
    const payload = { question: clip(question, 240), sections: window.map(draft => ({
      sectionId: draft.plan.id, chapterId: draft.plan.chapterId, title: draft.title, focus: clip(draft.plan.focus, 95),
      targets: page.includes(draft) ? draft.rows.map(row => row.id) : [],
      opening: clip(draft.rows[0]?.text ?? '此处待核实', 100),
      closing: clip(draft.rows.at(-1)?.text ?? '此处待核实', 100),
    })) }
    if (!targetRows.length) return Promise.resolve({ issues: [] as Issue[], gap: '' })
    return recover(run, { id: `edit-audit-book-${index + 1}`, role: 'editor', stage: 'verify',
      label: `全书通审第 ${index + 1} 批`, input: { ...payload, digestHash },
      dependsOn: window.filter(draft => draft.rows.length).map(draft => `edit-write-${draft.plan.id}`) }, async ctx => {
      const keys = new ModelIds()
      const tight = budget(ctx) < 6500
      const windowRefs = window.flatMap(draft => draft.rows.flatMap(row => row.refs))
      const offered = { ...payload, books: tight ? undefined : booksForRefs(reading, knowledge, windowRefs, keys),
        sections: payload.sections.map(section => ({ ...section,
        sectionId: keys.show('section', section.sectionId, true), chapterId: keys.show('chapter', section.chapterId),
        targets: keys.showAll('paragraph', section.targets),
        opening: clip(section.opening, tight ? 60 : 100), closing: clip(section.closing, tight ? 60 : 100),
      })) }
      // Give the editor the actual targets, including middle paragraphs.
      // A section identifier or an outline's suggested answer is not a row.
      const room = budget(ctx) - JSON.stringify(offered).length - 1100
      const limit = Math.max(40, Math.min(230, Math.floor(room * 0.65 / targetRows.length) - 80))
      const paragraphs = tight ? undefined : fit(targetRows.map(row => ({
        target: keys.show('paragraph', row.id), text: clip(row.text, limit), refs: keys.showAll('ref', row.refs),
      })), room * 0.7)
      const reply = await ask(ctx, 'audit', `通审章节间的递进、前后矛盾、术语和推论归属。返回 {issues:[{target,reason}]}，无实质问题时为空数组。
每项 target 必须照填 targets 中的一个段落编号，禁止写小节号。只核查实际发表文字。focus 是写作方向，不能据此判断正文有误。段号可不连续，不能据序号或工具分页判断缺段。
先核对 paragraphs 和原句，需要补上下文时再调工具。理由简述修法，不重抄段落和引文。`,
      withEvidence(ctx, { ...offered, paragraphs }, knowledge.citations, targetRows.flatMap(row => row.refs), windowRefs, keys), reviewSchema,
      [routeTool(plan, reading, keys), digestTool(digest, keys), checkRowsTool(window, knowledge, keys, tight ? 2 : 4),
        ...evidenceTools(ctx, reading, knowledge.citations, windowRefs, keys)])
      return { issues: readIssues(reply, keys, targetRows.map(row => row.id), knowledge), gap: '' }
    }, () => ({ issues: [], gap: `全书第 ${index + 1} 批小节的通审未能完成。` }))
  })
  return { issues: reports.flatMap(report => report.issues), gaps: reports.map(report => report.gap).filter(Boolean) }
}

export async function finishSection(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, input: SectionInput,
  draft: SectionDraft, findings: Issue[]) {
  let current = draft
  const sectionId = draft.plan.id
  const refs = allowedRefs(input, knowledge)
  const allowed = new Set(refs)
  // A usable first draft can still omit a scheduled core argument. Ask the
  // repairer for it under the same section allowance. Blanks never enter the
  // manuscript or count as reviewed, not even if the model says "keep".
  const additions: Row[] = []
  function missingArguments() {
    if (draft.plan.mode !== 'body' || (!draft.rows.length && !knowledge.archive)) return []
    const explained = new Set(current.rows.flatMap(row =>
      row.kind !== 'quote' && ['argument', 'comparison'].includes(row.purpose) ? row.claimIds : []))
    const issues: Issue[] = []
    for (const claim of input.claims) {
      if (!claim.core || !draft.plan.claimIds.includes(claim.id) || explained.has(claim.id) ||
        additions.some(row => row.claimIds.includes(claim.id))) continue
      const id = `${sectionId}-p${maxDraftRows + additions.length + 1}`
      additions.push({ id, kind: 'p', purpose: 'argument', text: '', claimIds: [claim.id], relationIds: [], refs: claim.citations })
      issues.push({ target: id, reason: '本节还没讲到这条主张。请据原句补写一个短段，交代论证和条件。无法核实时撤下。' })
    }
    return issues
  }
  let issues = mergeIssues([...findings, ...missingArguments()])
  for (let round = 1; round <= 2 && issues.length; round++) {
    const id = `edit-repair-${sectionId}-${round}`
    const targets = new Map(issues.map(issue => [issue.target, issue.reason]))
    const blanks = additions.filter(row => targets.has(row.id) && !current.rows.some(written => written.id === row.id))
    const scoped = [...current.rows.filter(row => targets.has(row.id)), ...blanks]
    const patches = await recover(run, { id, role: 'repairer', stage: 'verify', label: `修订 ${draft.title}（${round}）`, sectionId,
      input: { rows: current.rows, issues, ...(blanks.length ? { blanks } : {}) } }, async ctx => {
      const keys = new ModelIds()
      const tight = budget(ctx) < 6500
      const payload = { sectionId: keys.show('section', sectionId), title: current.title,
        books: tight ? undefined : booksForRefs(reading, knowledge, refs, keys),
        rows: scoped.map(row => ({ ...rowForModel(row, keys, tight ? 80 : 245), reason: clip(targets.get(row.id)!, tight ? 68 : 180) })),
        claims: input.claims.map(claim => ({ id: keys.show('claim', claim.id), proposition: clip(claim.proposition, tight ? 95 : 145),
          refs: keys.showAll('ref', claim.citations.slice(0, tight ? 3 : 6)) })),
        relations: input.relations.map(relation => relationCard(relation, keys, tight ? 90 : 140)) }
      const reply = await ask(ctx, 'repair', `返回 {patches:[{target,action,row?}]}。只处理标记段落，action 为 replace、withdraw 或 keep。
replace 的 row 只填变化字段，例如 {text:"改后的完整段落"}，省略的字段沿用原稿；删除原有编号时填空数组。quote 改引文只改 refs。
空段须 replace 补写或 withdraw。原段经核对无误才 keep，无可用依据则 withdraw。能据所给 evidence 修正就直接回答，只有必须查上下文才用工具。不重抄原稿、不写改动理由。
保留原句能证明的核心判断，删去缺证的细节或例子。若问题是少引了某句，补全 refs 并逐项核对。不能用 claims 本身代替所引原句。`,
      withEvidence(ctx, payload, knowledge.citations, scoped.flatMap(row => row.refs), refs, keys), patchSchema,
      [checkRowsTool([current], knowledge, keys, tight ? 2 : 4),
        ...evidenceTools(ctx, reading, knowledge.citations, refs, keys)])
      const candidates = new Map<string, z.infer<typeof patchEntry>[]>()
      for (const value of reply.patches) {
        const patch = patchEntry.safeParse(value).data
        const target = patch && keys.read('paragraph', patch.target)
        if (patch && target && targets.has(target)) candidates.set(target, [...(candidates.get(target) ?? []), patch])
      }
      type Patch = { id: string; row?: Row; reason?: string }
      const accepted = scoped.flatMap((original): Patch[] => {
        const entries = candidates.get(original.id)
        if (entries?.length !== 1) return []
        const patch = entries[0]
        if (!original.text && patch.action === 'keep') return []
        if (patch.action !== 'replace') return patch.action === 'keep' ? [{ id: original.id, row: original }]
          : [{ id: original.id, reason: targets.get(original.id)! }]
        try {
          const row = normalize(fromModel(patch.row, keys, original.purpose, original), original.id, input, knowledge, allowed, ctx)
          valid(original.text || (row.kind !== 'quote' && row.text && row.claimIds.includes(original.claimIds[0])),
            '补写必须解释指定的核心命题。')
          valid(row.purpose === original.purpose && row.claimIds.every(id => original.claimIds.includes(id)) &&
            row.relationIds.every(id => original.relationIds.includes(id)), '修订引入未要求改写的命题或对照。')
          const edited = row.kind !== original.kind || row.text !== original.text ||
            JSON.stringify([row.refs, row.claimIds, row.relationIds]) !== JSON.stringify([original.refs, original.claimIds, original.relationIds])
          return [{ id: row.id, row: edited ? { ...row, edited: true } : original }]
        } catch (error) {
          if (!(error instanceof InvalidReply)) throw error
          return []
        }
      })
      valid(accepted.length, '没有一项修订能对应指定段落和有效出处。')
      return accepted
    }, () => null)
    if (!patches) break
    const byId = new Map(patches.map(patch => [patch.id, patch]))
    const rows = [...current.rows, ...blanks].flatMap(row => {
      const patch = byId.get(row.id)
      if (!patch) return row.text ? [row] : []
      return patch.row ? [patch.row] : []
    })
    current = {
      ...current,
      rows,
      withdrawn: [...current.withdrawn, ...patches.flatMap(patch => patch.reason ? [{ id: patch.id, reason: patch.reason }] : [])],
    }
    const outstanding = issues.filter(issue => !byId.has(issue.target))
    const rechecked = issues.filter(issue => byId.get(issue.target)?.row)
    issues = mergeIssues([...outstanding, ...await reviewSection(run, reading, knowledge, input, current, round, id, rechecked)])
    // A withdrawal or narrower replacement can remove the only explanation.
    // Use the remaining repair round for a new, independently reviewed paragraph.
    if (knowledge.archive && round === 1) issues.push(...missingArguments())
  }
  const unverified = new Set(issues.map(issue => issue.target))
  return { ...current, rows: current.rows.filter(row => !unverified.has(row.id)),
    withdrawn: [...current.withdrawn, ...issues.map(issue => ({ id: issue.target, reason: issue.reason }))] }
}
