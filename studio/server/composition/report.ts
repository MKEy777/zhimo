import type { Outline } from '../../shared/commission.js'
import type { ResearchCoverage } from '../../shared/research.js'
import { UnitExhausted, type ResearchRun, type ResearchResult } from '../research/contract.js'
import { compose, extract } from './generate.js'
import { InvalidReply, sectionKey, type Evidence, type SectionDraft } from './schema.js'
import { researchBatch } from './research.js'
import { checkDraft, prepareReview, redact, repair, review, reviewAlternatives, revisionTargets } from './verify.js'
import { publish } from './publish.js'

async function verifySection(run: ResearchRun, outline: Outline, evidence: Evidence[], initial: SectionDraft) {
  const section = initial.section
  const sectionId = sectionKey(section)
  const stage = 'verify'
  let draft = prepareReview(run.ctx, evidence, initial)
  let gaps: string[]
  try {
    gaps = await run.unit({
      id: 'review-' + sectionId, role: 'reviewer', stage, sectionId, label: `核验第 ${section + 1} 节`,
      dependsOn: ['write-' + sectionId], input: draft, toolRounds: 2,
    }, ctx => review(ctx, outline, evidence, section, draft))
  } catch (error) {
    if (!(error instanceof UnitExhausted)) throw error
    return redact(draft, ['[s:audit] 本节未能完成核验。']).draft
  }
  // The runtime charges each outgoing repair request, including tool follow-ups, before sending it.
  let lastEdit = ''
  for (let n = 1; gaps.length && n <= 2; n++) {
    const before = draft
    const previous = gaps
    try {
      const id = `repair-${sectionId}-${n}`
      draft = await run.unit({
        id, role: 'repairer', stage, sectionId, label: `对照原著修订第 ${section + 1} 节`,
        dependsOn: ['review-' + sectionId], input: [draft, gaps],
      }, ctx => repair(ctx, outline, evidence, section, draft, gaps))
      lastEdit = id
      gaps = checkDraft(run.ctx, outline, evidence, section, draft)
    } catch (error) {
      if (!(error instanceof UnitExhausted)) throw error
      break
    }
    const targets = revisionTargets(before, draft, previous, gaps)
    if (targets.length) {
      let unresolved: string[]
      try {
        unresolved = await run.unit({
          id: `review-${sectionId}-${n}`, role: 'reviewer', stage, sectionId, label: `复核第 ${section + 1} 节修订`,
          dependsOn: [lastEdit], input: { targets, previous }, toolRounds: 1,
        }, ctx => review(ctx, outline, evidence, section, draft, { targets, previous }))
      } catch (error) {
        if (!(error instanceof UnitExhausted)) throw error
        unresolved = targets.map(target => `[${target}:audit] 本段修订未能完成独立复核。`)
      }
      if (unresolved.length) draft = { ...draft, pending: [...new Set([...(draft.pending ?? []), ...unresolved])] }
      gaps = [...new Set([...gaps, ...unresolved])]
    }
  }
  if (lastEdit && gaps.length && draft.alternatives?.length) {
    try {
      draft = await run.unit({
        id: 'verify-prose-' + sectionId, role: 'reviewer', stage, sectionId, label: `查证第 ${section + 1} 节转述`,
        dependsOn: [lastEdit], input: draft, toolRounds: 0,
      }, ctx => reviewAlternatives(ctx, outline, evidence, draft))
      gaps = checkDraft(run.ctx, outline, evidence, section, draft)
    } catch (error) {
      if (!(error instanceof UnitExhausted)) throw error
    }
  }
  return gaps.length ? redact(draft, gaps).draft : draft
}

export async function produceReport(run: ResearchRun, outline: Outline): Promise<ResearchResult> {
  const { ctx } = run
  const evidence: Evidence[] = []
  const coverage: ResearchCoverage = {
    books: ctx.books.map(book => ({
      bookId: book.id, title: book.title, scope: 'unknown',
      total: ctx.sources.find(source => source.bookId === book.id)!.blocks.reduce((size, block) => size + block.text.length, 0),
      read: 0, reread: 0, excluded: 0, claims: 0, covered: 0, concepts: 0, gaps: [],
    })), gaps: [], incomplete: false,
  }
  const bookCoverage = new Map(coverage.books.map(book => [book.bookId, book]))
  while (evidence.length < ctx.books.length) {
    run.signal.throwIfAborted()
    await researchBatch(ctx, outline, evidence, item => {
      evidence.push(item)
      const book = bookCoverage.get(item.bookId)!
      book.read = item.read ?? 0
      if (!item.citations.length) {
        book.gaps.push(`《${book.title}》未找到可逐字定位的相关证据。`)
        coverage.incomplete = true
      }
      run.coverage(coverage)
    }, async bookId => {
      const book = bookCoverage.get(bookId)!
      try {
        return await run.unit({
          id: 'evidence-' + bookId, role: 'researcher', stage: 'evidence', bookId, label: `查阅《${book.title}》`, toolRounds: 3,
        }, async (context, attempt) => {
          const scoped = { ...context, sources: context.sources.filter(source => source.bookId === bookId) }
          const item = await extract(scoped, outline, bookId, attempt)
          if (!item.citations.length) throw new InvalidReply('未找到可逐字定位的原文，请改用另一处原句并核对标点。')
          return item
        })
      } catch (error) {
        if (!(error instanceof UnitExhausted)) throw error
        return { bookId, citations: [] }
      }
    })
  }
  if (!evidence.some(item => item.citations.length)) throw new Error('没有可逐字定位的依据，请检查原稿后恢复。')
  const ordered = ctx.books.map(book => evidence.find(item => item.bookId === book.id)!)
  const dependencies = ordered.filter(item => item.citations.length).map(item => 'evidence-' + item.bookId)
  const sections: SectionDraft[] = []
  for (const [index, subject] of outline.sections.entries()) {
    run.signal.throwIfAborted()
    const sectionId = sectionKey(index)
    try {
      const draft = await run.unit({
        id: 'write-' + sectionId, role: 'writer', stage: 'write', sectionId, label: '撰写' + subject.title,
        dependsOn: dependencies, input: [ordered, sections.at(-1)],
      }, context => compose(context, outline, ordered, index, sections))
      sections.push(await verifySection(run, outline, ordered, draft))
    } catch (error) {
      if (!(error instanceof UnitExhausted)) throw error
      sections.push(redact({ section: index, paragraphs: [] }, ['[s:audit] 未取得可核验的正文。']).draft)
    }
    if (sections[index].withheld?.length) {
      coverage.incomplete = true
      coverage.gaps.push(`第 ${index + 1} 节已撤下无法核实的内容。`)
      run.coverage(coverage)
    }
  }
  const bundle = publish(ctx, outline, ordered, sections)
  bundle.group.light = true
  return { bundle, coverage }
}
