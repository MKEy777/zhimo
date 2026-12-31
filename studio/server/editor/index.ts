import { createHash } from 'node:crypto'
import type { Outline } from '../../shared/commission.js'
import type { ResearchCoverage, TopicLocation } from '../../shared/research.js'
import type { Concept, Paragraph, ReadingBundle } from '../../shared/types.js'
import { attachRelations, compare, extractKnowledge, type Knowledge } from '../knowledge/index.js'
import { validateReferences } from '../library/index.js'
import { archiveForWriting, buildArchive, finalizeArchive, researchRelations } from '../knowledge/archive.js'
import { UnitExhausted, type ReadingResult, type ResearchResult, type ResearchRun } from '../research/contract.js'
import { auditBook, closingInput, finishSection, initialReview, writeSection, type SectionDraft, type SectionInput } from './draft.js'
import { planReader, type SectionPlan } from './plan.js'
import { groupBy, settledMap, unique } from './support.js'

export function termAnnotator(concepts: Concept[]) {
  const meanings = new Map<string, Concept[]>()
  for (const concept of concepts) {
    for (const name of unique([concept.title, ...concept.aliases].map(alias => alias.toLowerCase())).filter(Boolean)) {
      const entries = meanings.get(name)
      if (entries) entries.push(concept)
      else meanings.set(name, [concept])
    }
  }
  const alternatives = [...meanings.keys()].sort((left, right) => right.length - left.length).map(name => {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return (/^[a-z0-9]/i.test(name) ? '(?<![a-z0-9_])' : '') + literal +
      (/[a-z0-9]$/i.test(name) ? '(?![a-z0-9_])' : '')
  })
  const expression = alternatives.length ? new RegExp(alternatives.join('|'), 'giu') : undefined
  return (paragraph: string, books: Set<string>, seen: Set<string>): Paragraph['terms'] => {
    if (!expression) return []
    return Array.from(paragraph.matchAll(expression)).flatMap(match => {
      const candidates = meanings.get(match[0].toLowerCase()) ?? []
      const local = candidates.filter(concept => books.has(concept.bookId))
      const possible = local.length ? local : candidates
      if (!possible.some(concept => !seen.has(concept.id))) return []
      for (const concept of possible) seen.add(concept.id)
      return [{ from: match.index, to: match.index + match[0].length, ids: possible.map(concept => concept.id) }]
    })
  }
}

function coverageOf(reading: ReadingResult, knowledge: Knowledge, covered: Set<string>, editorial: string[],
  finished: boolean): ResearchCoverage {
  const books = reading.books.map(book => {
    const baseline = reading.coverage.books.find(item => item.bookId === book.id)
    const core = knowledge.claims.filter(claim => claim.bookId === book.id && claim.core)
    const count = knowledge.archive && baseline ? baseline.claims :
      reading.packs.find(pack => pack.book.id === book.id)?.claims.filter(claim => claim.core).length ?? 0
    const available = core.filter(claim => covered.has(claim.id)).length
    const gaps = unique([...(baseline?.gaps ?? []), ...knowledge.gaps.filter(gap => gap.bookId === book.id).map(gap => gap.message)])
    if (finished && count > available) gaps.push(`《${book.title}》仍有 ${count - available} 条核心命题未写入已核验正文。`)
    if (finished && count === 0) gaps.push(`《${book.title}》尚无可确认的核心命题。`)
    return { total: 0, read: 0, reread: 0, excluded: 0, scope: 'unknown' as const, ...baseline,
      bookId: book.id, title: book.title, claims: count, covered: available,
      concepts: knowledge.concepts.filter(concept => concept.bookId === book.id).length, gaps }
  })
  const gaps = unique([...reading.coverage.gaps, ...books.flatMap(book => book.gaps), ...editorial])
  return { books, gaps, coreOnly: true, incomplete: reading.coverage.incomplete || gaps.length > 0 }
}

function sectionGaps(draft: SectionDraft, input: SectionInput) {
  const retained = new Set(draft.rows.flatMap(row => row.kind !== 'quote' &&
    ['argument', 'comparison'].includes(row.purpose) ? row.claimIds : []))
  const compared = draft.rows.some(row => row.relationIds.length)
  return unique([
    ...draft.gaps,
    ...(draft.withdrawn.length ? [`有 ${draft.withdrawn.length} 段的依据未通过复核，已撤下。`] : []),
    ...input.claims.filter(claim => draft.plan.claimIds.includes(claim.id) && !retained.has(claim.id))
      .map(claim => `命题「${claim.topic}」缺少已核验正文。`),
    ...(input.relations.length && !compared ? ['本节的论证对照仍待核实。'] : []),
  ]).map(message => `《${draft.title}》${message}`)
}

function topicLocations(outline: Outline, drafts: SectionDraft[], gaps: Map<string, string[]>) {
  // Match the frozen assignments, including repeated titles. Never count
  // quotations, lead-ins or a withdrawn draft as a surviving argument.
  const key = (point: { title: string; question: string }) => JSON.stringify([point.title, point.question])
  const locations = new Map<string, TopicLocation[]>()
  for (const draft of drafts) {
    const { plan } = draft
    for (const point of plan.requested ?? []) {
      const matches = locations.get(key(point)) ?? []
      matches.push({
        question: point.question, section: draft.title, chapterId: plan.chapterId, headingId: plan.id + '-head',
        argumentIds: draft.rows.filter(row => row.kind !== 'quote' && row.refs.length &&
          ['argument', 'comparison'].includes(row.purpose)).map(row => row.id),
        hasGaps: !!gaps.get(plan.id)?.length,
      })
      locations.set(key(point), matches)
    }
  }
  const ordered = outline.sections.map(point => locations.get(key(point))?.shift())
  // Some older frozen plans have no question mapping.
  return ordered.every((item): item is TopicLocation => !!item) ? ordered : undefined
}

function render(draft: SectionDraft, input: SectionInput, knowledge: Knowledge,
  annotate: ReturnType<typeof termAnnotator>): Paragraph[] {
  const notice = (id: string): Paragraph => ({ id, kind: 'p', text: '此处待核实', terms: [], citations: [] })
  const paragraphs: Paragraph[] = [{ id: `${draft.plan.id}-head`, kind: 'h3', text: draft.title, citations: [], terms: [] }]
  const seen = new Set<string>()
  const rows = new Map(draft.rows.map(row => [row.id, row]))
  const ids = unique([...rows.keys(), ...draft.withdrawn.map(item => item.id)])
    .sort((left, right) => Number(left.split('-p').at(-1)) - Number(right.split('-p').at(-1)))
  const ending = draft.rows.findLast(row => row.purpose === 'bridge')
  if (ending && draft.rows.slice(draft.rows.indexOf(ending) + 1).every(row => row.edited)) {
    ids.push(...ids.splice(ids.indexOf(ending.id), 1))
  }
  for (const id of ids) {
    const row = rows.get(id)
    if (!row) {
      if (paragraphs.at(-1)?.text !== '此处待核实') paragraphs.push(notice(id))
      continue
    }
    const provenance = new Set(row.refs.flatMap(ref => knowledge.citations.get(ref)?.bookId ?? []))
    paragraphs.push({ id: row.id, kind: row.kind, text: row.text, citations: row.refs,
      terms: annotate(row.text, provenance, seen), ...(row.edited ? { revised: true } : {}) })
  }
  if (!ids.length || (!draft.withdrawn.length && input.plan.claimIds.some(id =>
    !draft.rows.some(row => row.kind !== 'quote' && ['argument', 'comparison'].includes(row.purpose) && row.claimIds.includes(id))))) {
    paragraphs.push(notice(`${draft.plan.id}-gap`))
  }
  return paragraphs
}

/** Compose the approved edition from logically mapped source files and their anchored reading packs. */
export async function compileReader(run: ResearchRun, outline: Outline, original: ReadingResult,
  archiveVersion?: 1): Promise<ResearchResult> {
  run.signal.throwIfAborted()
  const analysis = archiveVersion ? await import('../research/deep-notes.js').then(m => m.deepenBooks(run, original)) : undefined
  const reading = analysis?.reading ?? original
  const knowledge = await extractKnowledge(run, reading)
  const prepared = analysis && await buildArchive(run, reading, outline, knowledge, analysis)
  knowledge.archive = prepared && archiveForWriting(prepared.archive)
  const covered = new Set<string>()
  const progress = (gaps: string[], finished = false, topics?: TopicLocation[]) => {
    run.signal.throwIfAborted()
    const snapshot = coverageOf(reading, knowledge, covered, [...prepared?.gaps ?? [], ...gaps], finished)
    if (prepared) {
      snapshot.distillation = { ...prepared.archive.coverage,
        written: knowledge.claims.filter(c => c.core && covered.has(c.id)).length }
    }
    if (topics) snapshot.topics = topics
    run.coverage(snapshot)
    return snapshot
  }
  progress([], !knowledge.claims.length)
  if (!knowledge.claims.length) throw new UnitExhausted('没有能回到原著的命题，无法成书。')

  const plan = await planReader(run, outline, reading, knowledge)
  const sections = plan.chapters.flatMap(chapter => chapter.sections)
  const termIds = new Set(plan.termIds)
  knowledge.concepts = knowledge.concepts.filter(concept => termIds.has(concept.id))
  const claimById = new Map(knowledge.claims.map(claim => [claim.id, claim]))
  const produce = async (section: SectionPlan, foundations: SectionDraft[] = []) => {
    const claims = [...section.claimIds, ...section.extraIds].map(id => claimById.get(id)!)
    const local = section.mode === 'body'
      ? await compare(run, reading, knowledge, section.id, section.focus, claims, ['edit-plan-freeze'])
      : { relations: [], failed: false }
    const global = section.mode === 'body' ? researchRelations(knowledge, claims.map(c => c.id)) : []
    const compared = global.length ? { relations: [...global, ...local.relations.filter(r => !global.some(g =>
      (r.leftRef === g.leftRef && r.rightRef === g.rightRef) || (r.leftRef === g.rightRef && r.rightRef === g.leftRef)))].slice(0, 3),
      failed: false } : local
    const input: SectionInput = section.mode === 'conclusion'
      ? closingInput(section, foundations, knowledge)
      : { plan: section, claims, relations: compared.relations }
    const dependsOn = ['edit-plan-freeze', ...(local.relations.length ? [`edit-compare-${section.id}`] : []),
      ...foundations.filter(draft => draft.rows.length).map(draft => `edit-write-${draft.plan.id}`)]
    const written = await writeSection(run, outline, reading, knowledge, input, plan, dependsOn, foundations)
    const draft = compared.failed ? { ...written, gaps: [...written.gaps, '本节仍有论证对照未能核实。'] } : written
    const issues = await initialReview(run, reading, knowledge, input, draft)
    return { input, draft, issues }
  }
  const products = await settledMap(sections.filter(section => section.mode !== 'conclusion'), 4, section => produce(section))
  const audit = await auditBook(run, reading, knowledge, plan, outline.question, products.map(product => product.draft))
  const issueByTarget = groupBy(audit.issues, issue => issue.target)
  const editorial = [...plan.gaps, ...audit.gaps]
  const completedGaps = new Map<string, string[]>()
  const finalize = async ({ input, draft, issues }: (typeof products)[number]) => {
    const relevant = draft.rows.flatMap(row => issueByTarget.get(row.id) ?? [])
    const final = await finishSection(run, reading, knowledge, input, draft, [...issues, ...relevant])
    if (final.plan.mode === 'body') {
      for (const row of final.rows) {
        if (row.kind === 'quote' || !['argument', 'comparison'].includes(row.purpose)) continue
        for (const id of row.claimIds) covered.add(id)
      }
    }
    completedGaps.set(draft.plan.id, sectionGaps(final, input))
    progress([...editorial, ...sections.flatMap(section => completedGaps.get(section.id) ?? [])])
    return { input, draft: final }
  }
  const finalized = await settledMap(products, 4, finalize)
  const foundations = finalized.filter(({ draft }) => draft.plan.mode === 'body').map(({ draft }) => draft)
  const finishCoverage = () => progress([...editorial, ...finalized.flatMap(({ draft, input }) => sectionGaps(draft, input))],
    true, topicLocations(outline, foundations, completedGaps))
  if (!covered.size) {
    finishCoverage()
    throw new UnitExhausted('终稿没有已核验的原著论证，无法发布。')
  }
  // A summary drafted against first-pass text could resurrect an argument
  // withdrawn by the book editor. Finalize the body before opening this unit.
  finalized.push(await finalize(await produce(sections.at(-1)!, foundations)))
  const finalCoverage = finishCoverage()
  const { topics } = finalCoverage
  const published = new Set(finalized.flatMap(({ draft }) => draft.rows.flatMap(row => row.relationIds)))
  const concepts = attachRelations(knowledge.concepts,
    finalized.flatMap(({ input }) => input.relations.filter(relation => published.has(relation.id))))
  const annotate = termAnnotator(concepts)
  const bySection = new Map(finalized.map(product => [product.draft.plan.id, product]))
  const chapters = plan.chapters.map(chapter => ({ id: chapter.id, title: chapter.title,
    blocks: chapter.sections.flatMap(section => {
      const { input, draft } = bySection.get(section.id)!
      return render(draft, input, knowledge, annotate)
    }),
  }))
  const usedRefs = unique([
    ...Object.keys(prepared?.archive.citations ?? {}),
    ...chapters.flatMap(chapter => chapter.blocks.flatMap(block => block.citations)),
    ...concepts.flatMap(concept => [...concept.citations, ...concept.links.flatMap(link => link.citations ?? [])]),
  ])
  const researchArchive = prepared && finalizeArchive(prepared.archive, plan, foundations, finalCoverage, published)
  const group: ReadingBundle['group'] = {
    ...(researchArchive && { hasResearch: true }),
    id: run.ctx.id, title: outline.title, description: outline.question, sample: false, format: 'reader',
    books: reading.books, chapters, concepts, ...(topics && { topics }),
    citations: Object.fromEntries(usedRefs.map(ref => [ref, knowledge.citations.get(ref)!])),
    incomplete: finalCoverage.incomplete, gaps: finalCoverage.gaps,
  }
  const digest = createHash('sha256').update(JSON.stringify(researchArchive ? [group, researchArchive] : group)).digest('hex')
  const final = await run.unit({
    id: 'edit-publish', role: 'editor', stage: 'publish', label: '校验读本终稿与来源',
    input: { digest, coverage: finalCoverage }, dependsOn: ['edit-plan-freeze'],
  }, async () => {
    validateReferences({ group, sources: reading.sources, researchArchive })
    return { group, coverage: finalCoverage }
  })
  const bundle = { group: final.group, sources: reading.sources, ...(researchArchive && { researchArchive }) }
  validateReferences(bundle)
  return { bundle, coverage: final.coverage }
}
