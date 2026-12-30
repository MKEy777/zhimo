import { defineTool } from '@earendil-works/pi-coding-agent'
import { int, obj } from '@earendil-works/pi-schema'
import { z } from 'zod'
import type { Outline } from '../../shared/commission.js'
import type { Book } from '../../shared/types.js'
import { budget } from '../composition/schema.js'
import { relevantConcepts, type Knowledge } from '../knowledge/index.js'
import type { Claim, ReadingResult, ResearchRun } from '../research/contract.js'
import { ask, batches, batchSize, clip, editorialNotation, groupBy, ModelIds, optionalText, recover, settledMap, text, toolsReply, unique, valid } from './support.js'

const layoutReply = z.object({
  introduction: optionalText(200), conclusion: optionalText(200),
  chapters: z.array(z.object({ title: text.max(72), question: text.max(160), mechanism: optionalText(190),
    checkpoints: z.array(z.unknown()).nullish().transform(values => (values ?? []).filter(
      (value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)),
  })).min(2).max(9),
})
type ChapterBrief = { id: string; title: string; question: string; mechanism: string; checkpoints: number[] }
type Arrangement = { introduction: string; conclusion: string; chapters: Omit<ChapterBrief, 'id'>[] }
type Checkpoint = NonNullable<SectionPlan['requested']>[number] & { number: number; bookIds?: string[]; chapterId: string }
interface BodyChapter {
  brief: ChapterBrief
  title: string
  focus: string
  slices: Claim[][]
}
const maxSectionsPerChapter = 6
const assignment = z.object({ claim: text, chapter: text })
const assignments = z.union([
  z.object({ chapters: z.array(text).max(9) }),
  z.object({ assignments: z.array(z.unknown()).max(9) }),
])
const introduction = '交代问题、阅读路线及书目范围。'
const conclusion = '归纳机制、适用范围和仍待核实之处。'

export interface SectionPlan {
  id: string
  chapterId: string
  mode: 'intro' | 'body' | 'conclusion'
  title: string
  focus: string
  bridge: string
  claimIds: string[]
  extraIds: string[]
  requested?: { title: string; question: string }[]
}

export interface ReaderPlan {
  chapters: { id: string; title: string; sections: SectionPlan[] }[]
  termIds: string[]
  gaps: string[]
}

function fallbackArrangement(outline: Outline): Arrangement {
  const chapters = outline.sections.slice(0, 9).map((section, index) => ({
    title: section.title, question: section.question, mechanism: section.question, checkpoints: [index + 1],
  }))
  if (chapters.length < 2) chapters.push({ title: '条件与限度',
    question: '这些论证在什么条件下成立？', mechanism: '从核心论证的前提辨认适用边界和仍待回答的问题。', checkpoints: [] })
  if (chapters.length < 2) chapters.unshift({ title: '从问题出发', question: outline.question,
    mechanism: '从原著的主张及其前提入手，说明核心论证如何展开。', checkpoints: [] })
  return { introduction, conclusion, chapters }
}

function comparisonQuestion(point: Checkpoint, currentBook: string, books: Book[]) {
  const question = point.title + ' ' + point.question
  const named = books.filter(book => question.includes(`《${book.title}》`))
  const ids = point.bookIds?.length ? point.bookIds :
    /对读|对照|比较|异同|差异|分别/u.test(question) && named.some(book => book.id === currentBook)
      ? named.map(book => book.id) : []
  if (!ids.some(id => id !== currentBook)) return
  // Book names and generic question wording alone do not establish a match.
  const content = books.reduce((value, book) => value.replaceAll(book.title, ''), question)
  const quoted = [...content.matchAll(/[「『“"]([^」』”"]{2,55})[」』”"]/gu)].map(match => match[1])
  const terms = topicTerms(content.replace(/怎样|如何|什么|两书|两篇|各书|对读|对照|比较|异同|差异|分别|条件|原文|原著|不同|相同/gu, ' '))
  return { ids, terms, quoted }
}

function companionAffinity(claim: Claim, question: NonNullable<ReturnType<typeof comparisonQuestion>>, knowledge: Knowledge,
  localTerms: Set<string>) {
  if (!question.ids.includes(claim.bookId)) return 0
  const quotes = claim.citations.flatMap(ref => {
    const citation = knowledge.citations.get(ref)
    return citation?.bookId === claim.bookId ? [citation.quote] : []
  })
  const topic = topicTerms(claim.topic)
  const anchored = topicTerms([claim.topic, claim.proposition, ...quotes].join(' '))
  const overlaps = (words: Set<string>, wanted: Set<string>) => [...words].filter(term => wanted.has(term)).length
  if (question.quoted.some(phrase => [claim.topic, claim.proposition, ...quotes].some(value => value.includes(phrase)))) return 10
  const shared = overlaps(question.terms, anchored)
  const topicMatch = overlaps(question.terms, topic)
  const withLocal = overlaps(localTerms, topic)
  return topicMatch >= 2 || (shared >= 3 && (topicMatch > 0 || withLocal >= 2)) ||
    (shared >= 4 && quotes.length > 0) || withLocal >= 3 ? 5 + Math.min(4, shared + withLocal) : 0
}

function selectCompanion(claims: Claim[], knowledge: Knowledge, used: Set<string>, requireAffinity: boolean,
  points: Checkpoint[], books: Book[]) {
  const book = claims[0].bookId
  const terms = relevantConcepts(claims, knowledge.concepts)
  const names = new Set(terms.flatMap(concept => [concept.title, ...concept.aliases].map(name => name.toLowerCase())))
  const questions = points.flatMap(point => comparisonQuestion(point, book, books) ?? [])
  const others = knowledge.claims.filter(claim => claim.bookId !== book)
  if (!others.length) {
    return claims.length === 1 && !questions.length ? knowledge.claims.find(claim => claim.id !== claims[0].id && !used.has(claim.id) &&
      (!requireAffinity || claim.topic === claims[0].topic || claim.citations.some(ref => claims[0].citations.includes(ref))))?.id : undefined
  }
  const localTerms = topicTerms(claims.map(claim => claim.topic).join(' '))
  const candidates = others.filter(claim => !used.has(claim.id) &&
    (!questions.length || questions.some(question => question.ids.includes(claim.bookId))))
  const ranked = candidates.map(claim => {
    const sameTopic = claims.some(row => row.topic === claim.topic)
    const sameName = relevantConcepts([claim], knowledge.concepts).some(concept =>
      [concept.title, ...concept.aliases].some(name => names.has(name.toLowerCase())))
    const requested = Math.max(0, ...questions.map(question => companionAffinity(claim, question, knowledge, localTerms)))
    const score = Number(sameTopic) * 4 + Number(sameName) * 6 + Number(claim.core) + requested
    return { id: claim.id, score }
  }).sort((left, right) => right.score - left.score)
  return ranked[0]?.score > 1 ? ranked[0].id : undefined
}

function interleave(claims: Claim[]) {
  const byBook = groupBy(claims, claim => claim.bookId)
  const books = [...byBook.values()]
  const rows: Claim[] = []
  const longest = Math.max(0, ...books.map(book => book.length))
  for (let index = 0; index < longest; index++) {
    for (const book of books) if (book[index]) rows.push(book[index])
  }
  return rows
}

function topicKey(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '')
}

function topicTerms(value: string) {
  const words = value.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[a-z0-9]{3,}/gu) ?? []
  return new Set(words.flatMap(word => /\p{Script=Han}/u.test(word)
    ? Array.from({ length: Math.max(0, word.length - 1) }, (_, index) => word.slice(index, index + 2))
    : [word]))
}

function chapterParts(claims: Claim[], capacity: number) {
  // Keep repeated themes together. Prefer nearby related topics to merely
  // filling the chapter. Source order breaks ties between unrelated topics.
  const themes = groupBy(claims, claim => topicKey(claim.topic) || claim.id)
  const remaining = [...themes.values()].flatMap(theme => batches(interleave(theme), capacity)
    .map(rows => ({ rows, terms: topicTerms(theme[0].topic) })))
  const parts: Claim[][] = []
  while (remaining.length) {
    const seed = remaining.shift()!
    const part = [...seed.rows]
    const terms = new Set(seed.terms)
    while (part.length < capacity && remaining.length) {
      const available = capacity - part.length
      let closest = -1
      let affinity = 0
      for (const [index, candidate] of remaining.slice(0, capacity).entries()) {
        if (candidate.rows.length > available) continue
        const shared = [...candidate.terms].filter(term => terms.has(term)).length
        if (shared > affinity) {
          closest = index
          affinity = shared
        }
      }
      if (closest < 0) {
        if (part.length >= capacity / 2 || remaining[0].rows.length > available) break
        closest = 0
      }
      const [next] = remaining.splice(closest, 1)
      part.push(...next.rows)
      for (const term of next.terms) terms.add(term)
    }
    parts.push(part)
  }
  return parts
}

function partTitle(claims: Claim[], fallback: string) {
  const themes = groupBy(claims, claim => topicKey(claim.topic))
  const names = [...themes.values()].sort((left, right) => right.length - left.length)
    .map(theme => theme[0].topic.trim()).filter(title => title && !editorialNotation(title))
  return names.length ? names.slice(0, 2).map(title => clip(title, 34)).join('与') : fallback
}

function makeBodyChapters(briefs: ChapterBrief[], placements: Map<string, string>, claims: Claim[], sectionSize: number) {
  const byChapter = groupBy(claims, claim => placements.get(claim.id) ?? '')
  const capacity = maxSectionsPerChapter * sectionSize
  const restructure = claims.length > capacity &&
    briefs.some(brief => {
      const size = byChapter.get(brief.id)?.length ?? 0
      return size === 0 || size > capacity
    })
  const chapters: BodyChapter[] = []
  const titles = new Set<string>()
  for (const brief of briefs) {
    const local = byChapter.get(brief.id) ?? []
    if (restructure && !local.length) continue
    if (!restructure || local.length <= capacity) {
      chapters.push({ brief, title: brief.title, focus: brief.question + ' ' + brief.mechanism,
        slices: batches(interleave(local), sectionSize) })
      titles.add(brief.title)
      continue
    }
    for (const part of chapterParts(local, capacity)) {
      const subject = partTitle(part, brief.title)
      let title = subject
      for (let number = 2; titles.has(title) || briefs.some(other => other.id !== brief.id && other.title === title); number++) {
        title = `${subject}（${number}）`
      }
      chapters.push({ brief, title, focus: `围绕「${subject}」解释各条原著命题的推理与适用范围。只比较有依据的关联。`,
        slices: batches(part, sectionSize) })
      titles.add(title)
    }
  }
  return { chapters, restructure }
}

function placeCheckpoints(chapters: BodyChapter[], confirmed: Map<string, Checkpoint[]>) {
  const destinations = chapters.flatMap((chapter, chapterIndex) => chapter.slices.map((claims, sectionIndex) => ({
    chapterIndex, sectionIndex, brief: chapter.brief, claims,
    terms: topicTerms(chapter.title + ' ' + claims.map(claim => claim.topic + ' ' + clip(claim.proposition, 150)).join(' ')),
    books: new Set(claims.map(claim => claim.bookId)),
  })))
  const placements = new Map<string, Checkpoint[]>()
  for (const point of [...confirmed.values()].flat().sort((left, right) => left.number - right.number)) {
    const local = destinations.filter(candidate => candidate.brief.id === point.chapterId)
    const sources = point.bookIds ?? []
    const offered = local.length && (!sources.length || local.some(candidate => sources.some(book => candidate.books.has(book))))
      ? local : destinations
    if (!offered.length) continue
    const terms = [...topicTerms(point.title + ' ' + point.question)]
    let best = offered[0]
    let bestScore = -1
    const load = (chapterIndex: number, sectionIndex: number) => placements.get(`${chapterIndex}:${sectionIndex}`)?.length ?? 0
    for (const candidate of offered) {
      const matchedBooks = sources.filter(bookId => candidate.books.has(bookId)).length
      const matchedTerms = terms.filter(term => candidate.terms.has(term)).length
      // Redirect questions, not their unsupported placeholder claims. Keep
      // the approved chapter where it still exists, then prefer relevant
      // topics within the requested books.
      const score = matchedBooks * (terms.length + 1) + matchedTerms
      if (score > bestScore || (score === bestScore &&
          load(candidate.chapterIndex, candidate.sectionIndex) < load(best.chapterIndex, best.sectionIndex))) {
        best = candidate
        bestScore = score
      }
    }
    const key = `${best.chapterIndex}:${best.sectionIndex}`
    placements.set(key, [...(placements.get(key) ?? []), point])
  }
  return placements
}

export async function planReader(run: ResearchRun, outline: Outline, reading: ReadingResult, knowledge: Knowledge): Promise<ReaderPlan> {
  const bookSet = new Set(reading.books.map(book => book.id))
  const catalog = reading.books.map(book => {
    const pack = reading.packs.find(item => item.book.id === book.id)
    const claims = knowledge.claims.filter(claim => claim.bookId === book.id)
    return { bookId: book.id, title: book.title, scope: pack?.coverage.scope, thesis: clip(pack?.thesis ?? '', 150),
      spine: pack?.argumentSpine.map(item => clip(item, 130)) ?? [],
      topics: unique(claims.map(claim => clip(claim.topic, 72))), core: claims.filter(claim => claim.core).length }
  })
  const contextTight = budget(run.ctx) < 9000
  const contextSmall = budget(run.ctx) < 4500
  const checkpoints = outline.sections.map((row, index) => ({ number: index + 1, title: row.title,
    question: row.question, bookIds: row.bookIds?.filter(id => bookSet.has(id)) }))
  const layoutInput = {
    ...(knowledge.archive && { research: knowledge.archive.entries.filter(entry => entry.kind === 'topic').slice(0, contextTight ? 3 : 12)
      .map(entry => ({ title: clip(entry.title, 60), finding: clip(entry.sections[0].lines[0]?.text ?? '', contextTight ? 48 : 135) })) }),
    question: clip(outline.question, 350),
    requested: checkpoints.map(row => ({ ...row, title: clip(row.title, contextSmall ? 35 : 70),
      question: clip(row.question, contextSmall ? 68 : 140), bookIds: contextSmall ? row.bookIds?.slice(0, 4) : row.bookIds })),
    books: catalog.map(({ topics, spine, ...book }) => ({
      ...book, title: clip(book.title, contextTight ? 42 : 100), thesis: clip(book.thesis, contextSmall ? 65 : 150),
      topics: contextTight ? undefined : topics.slice(0, 4),
      spine: contextTight ? spine.slice(0, 1).map(value => clip(value, contextSmall ? 48 : 65)) : spine.slice(0, 10),
    })),
  }
  const layoutId = 'edit-plan-layout'
  const layout = await recover(run, { id: layoutId, role: 'planner', stage: 'write', label: '确定读本的机制与阅读路线',
    input: layoutInput, dependsOn: [...reading.packs.map(pack => `read-pack-${pack.book.id}`),
      ...(knowledge.archive ? ['archive-index'] : [])] }, async ctx => {
    const keys = new ModelIds()
    const roomPerBook = Math.max(0, budget(ctx) - JSON.stringify(layoutInput).length - 1100) / Math.max(1, catalog.length)
    const payload = { ...layoutInput, books: layoutInput.books.map((book, index) => {
      // Sample the whole route, including later topics in a long work. Only
      // showing its opening topics can strand the rest in the first chapter.
      const topics = catalog[index].topics
      const n = Math.min(topics.length, 40, 4 + Math.floor(roomPerBook / 80))
      const spread = !book.topics ? undefined : Array.from({ length: n }, (_, i) =>
        topics[Math.round(i * (topics.length - 1) / Math.max(1, n - 1))])
      return { ...book, topics: spread, bookId: keys.show('book', book.bookId) }
    }),
      requested: layoutInput.requested.map(row => ({ ...row, bookIds: row.bookIds && keys.showAll('book', row.bookIds) })) }
    const reply = await ask(ctx, 'layout', `按机制组织2至9章。先照顾每部主读书的全书主张与推理主线，再安排用户的确认要点。主题较窄时把它当作贯穿问题，仍讲清各书的关键主张、前提和范围。
按各书核心命题的数量和主题分布分章。大部头的几条主线分别展开，避免把全书内容挤在背景章。短篇可合并相近要点。每章处理不同的实质问题，依据不足不强求跨书类比。
返回 {chapters:[{title,question,mechanism?,checkpoints?}],introduction?,conclusion?}。每个文字字段尽量在40字内。checkpoints 填落实到本章的 requested.number，确认要点各安排一次。若书的骨架还不全，可用 edit_read_book_map。`,
    payload, layoutReply, [defineTool({
      name: 'edit_read_book_map', label: '查阅主读书论证地图',
      description: '按书目顺序查阅一本书的主张、一页论证骨架及主题。',
      parameters: obj({ book: int({ minimum: 1, maximum: catalog.length }), start: int({ minimum: 0 }) }),
      async execute(_call, { book, start }, signal) {
        signal?.throwIfAborted()
        const entry = catalog[book - 1]
        return toolsReply(entry ? { ...entry, bookId: keys.show('book', entry.bookId), spine: entry.spine.slice(start, start + 10),
          spineTotal: entry.spine.length, topics: entry.topics.slice(start, start + 10), total: entry.topics.length } : {})
      },
    })])
    valid(new Set(reply.chapters.map(chapter => chapter.title)).size === reply.chapters.length, '读本章名重复。')
    valid(!reply.chapters.some(chapter => editorialNotation(chapter.title)), '读本章名含内部编审编号。')
    return { plan: { introduction: reply.introduction ?? introduction, conclusion: reply.conclusion ?? conclusion,
      chapters: reply.chapters.map(chapter => ({ ...chapter, mechanism: chapter.mechanism ?? chapter.question })) }, failed: false }
  }, () => ({ plan: fallbackArrangement(outline), failed: true }))
  const briefs: ChapterBrief[] = layout.plan.chapters.map((chapter, index) => ({
    ...chapter, id: `ch${String(index + 1).padStart(2, '0')}`,
  }))
  const confirmed = groupBy(checkpoints.map((point, index) => {
    const destinations = briefs.filter(chapter => chapter.checkpoints.includes(point.number))
    const chapter = destinations.length === 1 ? destinations[0] :
      briefs.find(chapter => chapter.title === point.title || chapter.question === point.question) ?? briefs[index % briefs.length]
    return { ...point, chapterId: chapter.id }
  }), point => point.chapterId)
  const byBook = groupBy(knowledge.claims, claim => claim.bookId)
  const sectionSize = batchSize(run.ctx)
  const large = knowledge.claims.length > maxSectionsPerChapter * sectionSize
  const remainingId = 'remaining-claims'
  const mappingBatches = [...byBook].flatMap(([bookId, claims]) =>
    batches(claims, sectionSize).map((batch, index) => ({ bookId, batch, index })))
  const allocated = await settledMap(mappingBatches, 4, ({ bookId, batch, index }) => {
    const id = `edit-plan-map-${bookId}-${index + 1}`
    const offered = batch.map(claim => ({ id: claim.id, topic: clip(claim.topic, 90),
      proposition: clip(claim.proposition, 160), core: claim.core }))
    const book = catalog.find(item => item.bookId === bookId)!
    const input = { question: clip(outline.question, 170),
      book: { title: clip(book.title, 70), thesis: clip(book.thesis, 95), scope: book.scope },
      chapters: briefs.map(chapter => ({
      id: chapter.id, title: clip(chapter.title, contextSmall ? 45 : 72), mechanism: clip(chapter.mechanism, contextSmall ? 70 : 170),
      requested: confirmed.get(chapter.id)?.filter(point => !point.bookIds?.length || point.bookIds.includes(bookId))
        .slice(0, contextSmall ? 1 : 2).map(point => clip(point.question, contextSmall ? 43 : 105)),
    })), claims: offered }
    const fallback = (claim: Claim, offset: number) => {
      const name = topicKey(claim.topic)
      const match = large && name.length >= 2 ? briefs.filter(chapter =>
        topicKey(chapter.title).includes(name) || topicKey(chapter.question).includes(name)) : []
      if (large) return match.length === 1 ? match[0].id : remainingId
      return (briefs.find(chapter => chapter.title.includes(claim.topic)) ?? briefs[(index + offset) % briefs.length]).id
    }
    return recover(run, { id, role: 'planner', stage: 'write', label: '安排命题的主章节',
      bookId, input, dependsOn: [layoutId, `read-pack-${bookId}`] }, async ctx => {
      const keys = new ModelIds()
      const payload = { ...input, chapters: input.chapters.map(chapter => ({ ...chapter, id: keys.show('chapter', chapter.id) })),
        claims: offered.map(claim => ({ ...claim, id: keys.show('claim', claim.id) })) }
      const reply = await ask(ctx, 'allocate', '依据本书主线、章节机制与确认要点，按 claims 顺序返回 {chapters:[章节编号,...]}。' +
        '每条命题分配一次，包括超出窄问题但属于全书主线的命题。也可返回 {assignments:[{claim,chapter}]}。', payload, assignments)
      const choices = 'assignments' in reply ? reply.assignments.flatMap(value => assignment.safeParse(value).data ?? [])
        : reply.chapters.length === batch.length ? reply.chapters.map((chapter, offset) =>
          ({ claim: payload.claims[offset].id, chapter })) : []
      const placed = new Map<string, Set<string>>()
      for (const row of choices) {
        const claim = keys.read('claim', row.claim)
        const chapter = keys.read('chapter', row.chapter)
        if (claim && chapter) {
          const candidates = placed.get(claim) ?? new Set<string>()
          candidates.add(chapter)
          placed.set(claim, candidates)
        }
      }
      const resolved = new Map([...placed].flatMap(([claim, chapters]) =>
        chapters.size === 1 ? [[claim, [...chapters][0]] as const] : []))
      valid(resolved.size, '命题章节对照没有可用编号。')
      return { id, bookTitle: book.title, placements: batch.map((claim, offset) => ({ claim: claim.id,
        chapter: resolved.get(claim.id) ?? fallback(claim, offset) })), failed: resolved.size < batch.length }
    }, () => ({
      id, bookTitle: book.title, placements: batch.map((claim, offset) => ({ claim: claim.id,
        chapter: fallback(claim, offset) })),
      failed: true,
    }))
  })
  const placement = new Map(allocated.flatMap(item => item.placements.map(row => [row.claim, row.chapter] as const)))
  const summaryClaims = reading.books.flatMap(book => {
    const pool = byBook.get(book.id) ?? []
    return (pool.find(claim => claim.core) ?? pool[0])?.id ?? []
  })
  const gaps = [
    ...(layout.failed ? ['全书的机制布局需要复核，已按确认大纲安排章节。'] : []),
    ...unique(allocated.filter(item => item.failed).map(item => `《${item.bookTitle}》部分命题的章节分配需要复核。`)),
  ]
  const termIds = knowledge.concepts.map(concept => concept.id)
  return run.unit({ id: 'edit-plan-freeze', role: 'planner', stage: 'write', label: '冻结章节命题与书别术语',
    dependsOn: [...(layout.failed ? [] : [layoutId]), ...knowledge.dependencies,
      ...allocated.filter(item => !item.failed).map(item => item.id)],
    input: { assignments: [...placement], layout: layout.plan, confirmed: [...confirmed], termIds } }, async () => {
    // The persisted freeze keeps its original replay key. Only a newly
    // executed freeze applies these local layout refinements.
    const hasUnplaced = [...placement.values()].includes(remainingId)
    let remainingTitle = '原著其余论点'
    while (briefs.some(brief => brief.title === remainingTitle)) remainingTitle += '补编'
    const route = hasUnplaced ? [...briefs, { id: remainingId, title: remainingTitle, checkpoints: [],
      question: '这些原著论点各自要说明什么？', mechanism: '按实际主题解释论证与范围。' }] : briefs
    const { chapters, restructure } = makeBodyChapters(route, placement, knowledge.claims, sectionSize)
    const located = restructure ? placeCheckpoints(chapters, confirmed) : undefined
    const usedByChapter = new Map(route.map(brief => [brief.id,
      new Set(knowledge.claims.filter(claim => placement.get(claim.id) === brief.id).map(claim => claim.id))]))
    const body = chapters.map(({ brief, title, focus, slices }, index) => {
      const id = `ch${String(index + 1).padStart(2, '0')}`
      const used = usedByChapter.get(brief.id)!
      const placeholder = !slices.length
      const introClaim = placeholder ? knowledge.claims.find(row => row.core) ?? knowledge.claims[0] : undefined
      const offered = introClaim ? [[introClaim]] : slices
      const sections = offered.map((claims, offset): SectionPlan => {
        const claimIds = claims.map(claim => claim.id)
        const requested = located ? located.get(`${index}:${offset}`) ?? [] :
          (confirmed.get(brief.id) ?? []).filter((_, index) => index % offered.length === offset)
        const comparison = knowledge.archive?.findings.find(f => f.type !== '未决' &&
          claimIds.includes(f.left) !== claimIds.includes(f.right))
        const partner = comparison && (claimIds.includes(comparison.left) ? comparison.right : comparison.left)
        const companion = partner ?? (new Set(claims.map(claim => claim.bookId)).size === 1
          ? selectCompanion(claims, knowledge, used, large, requested, reading.books) : undefined)
        if (companion) used.add(companion)
        const following = offered[offset + 1]?.[0].topic ??
          (restructure ? chapters[index + 1]?.title : chapters[index + 1]?.brief.question) ?? '卷末综合'
        return {
          id: `${id}-s${offset + 1}`, chapterId: id, mode: 'body',
          title: placeholder ? title : clip(claims[0].topic, 72),
          focus, bridge: following, claimIds: placeholder ? [] : claimIds,
          extraIds: unique([...(placeholder ? claimIds : []), ...(companion && !claimIds.includes(companion) ? [companion] : [])]),
          ...(requested.length ? { requested: requested.map(({ title, question }) => ({ title, question })) } : {}),
        }
      })
      return { id, title, sections }
    })
    const front: SectionPlan = { id: 'ch00-s1', chapterId: 'ch00', mode: 'intro', title: '导读',
      focus: layout.plan.introduction, bridge: chapters[0]?.title ?? briefs[0].title, claimIds: [], extraIds: summaryClaims.slice(0, 3) }
    const closingId = `ch${String(body.length + 1).padStart(2, '0')}`
    const closing: SectionPlan = { id: `${closingId}-s1`, chapterId: closingId, mode: 'conclusion', title: '综合与余论',
      focus: layout.plan.conclusion, bridge: outline.question, claimIds: [], extraIds: summaryClaims.slice(-3) }
    return {
      chapters: [{ id: 'ch00', title: front.title, sections: [front] }, ...body,
        { id: closingId, title: closing.title, sections: [closing] }], termIds, gaps,
    }
  })
}
