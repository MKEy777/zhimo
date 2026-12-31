import type { Outline } from '../../shared/commission.js'
import type { DeepBookNote, ResearchArchive, ResearchEntry, ResearchLine } from '../../shared/archive.js'
import type { ResearchCoverage } from '../../shared/research.js'
import type { SectionDraft } from '../editor/draft.js'
import type { ReaderPlan } from '../editor/plan.js'
import { unique } from '../editor/support.js'
import type { ReadingResult, ResearchRun } from '../research/contract.js'
import type { Knowledge, Relation } from './index.js'
import { line, section, synthesizeConcepts } from './synthesize.js'
import { findingLine, globalStudy } from './global.js'

function connect(a: ResearchEntry, b: ResearchEntry) {
  if (a === b || a.related.includes(b.id)) return
  a.related.push(b.id)
  b.related.push(a.id)
}

interface BookAnalysis {
  notes: DeepBookNote[]
  core: number
  complete: number
  dependencies: string[]
  gaps: string[]
}

export async function buildArchive(run: ResearchRun, reading: ReadingResult, outline: Outline,
  knowledge: Knowledge, analysis: BookAnalysis) {
  const notes = structuredClone(analysis.notes)
  const dependencies = unique([...analysis.dependencies, ...knowledge.dependencies])
  const gaps = [...analysis.gaps]
  const concepts = await synthesizeConcepts(run, reading, knowledge, outline, dependencies, gaps)
  const { topics, findings, checked } = await globalStudy(run, reading, knowledge, outline, concepts, dependencies, gaps)
  const claims = knowledge.claims.map(({ id, core, bookId, citations, proposition }) => ({ id, core, bookId, citations, proposition }))
  const byClaim = new Map(claims.map(c => [c.id, c]))
  const bySense = new Map<string, typeof concepts>()
  for (const concept of concepts) {
    for (const ref of concept.sections[0].lines.flatMap(row => row.citations)) {
      bySense.set(ref, [...bySense.get(ref) ?? [], concept])
    }
  }
  for (const topic of topics) {
    for (const ref of topic.sections[1].lines.flatMap(row => row.citations)) {
      for (const concept of bySense.get(ref) ?? []) connect(topic, concept)
    }
  }
  const across = findings.filter(f => byClaim.get(f.left)!.bookId !== byClaim.get(f.right)!.bookId)
  for (const f of findings) {
    const left = bySense.get(f.leftRef) ?? []
    const right = bySense.get(f.rightRef) ?? []
    for (const a of left) for (const b of right) connect(a, b)
    for (const concept of new Set([...left, ...right])) {
      const index = ['支持', '延伸'].includes(f.type) ? 1 : 2
      concept.sections[index].lines.push(findingLine(f))
    }
  }
  for (const note of notes) {
    const [book] = note.bookIds
    const comparisons = across.filter(f => [byClaim.get(f.left)!.bookId, byClaim.get(f.right)!.bookId].includes(book))
    const grouped = new Set(comparisons.flatMap(f => [f.left, f.right]))
    const own = claims.filter(c => c.bookId === book && c.core && !grouped.has(c.id))
    note.sections[6].lines = [...comparisons.map(findingLine), ...own.map(c =>
      line('单独保留 · ' + c.proposition, c.citations, [c.id]))]
    for (const entry of [...topics, ...concepts]) {
      if (!entry.bookIds.includes(book)) continue
      connect(entry, note)
      note.sections[12].lines.push(line((entry.kind === 'topic' ? '专题 · ' : '概念 · ') + entry.title))
    }
  }
  const overview = (id: string, title: string, sections: ResearchEntry['sections']): ResearchEntry =>
    ({ id, title, kind: 'overview', bookIds: reading.books.map(b => b.id), sections, locations: [], related: [] })
  const summary = overview('summary', '研究总览', [
    section('贯穿问题', [line(outline.question)]),
    section('各书主张', notes.flatMap(note => note.sections[2].lines.map(row => ({ ...row, text: note.title + ' · ' + row.text })))),
    section('专题索引', topics.map(topic => line(topic.title))),
  ])
  const debate = overview('debate', '理论分歧与未决问题', [
    section('主要分歧', findings.filter(f => ['冲突', '修正', '不可比', '辨析'].includes(f.type)).map(findingLine)),
    section('未决问题', [...notes.flatMap(note => note.sections[10].lines), ...topics.flatMap(t => t.sections[4].lines)]),
  ])
  for (const note of notes) connect(summary, note)
  for (const topic of topics) {
    if (topic.sections[3].lines.length || topic.sections[4].lines.length) connect(topic, debate)
    connect(summary, topic)
  }
  const cross = across.filter(f => f.type !== '未决')
  const coverage = { core: analysis.core, complete: analysis.complete, written: 0, checked,
    candidates: knowledge.concepts.length, processed: new Set(concepts.flatMap(c => c.senseIds)).size,
    findings: cross.length, bilateral: cross.filter(f => knowledge.citations.has(f.leftRef) && knowledge.citations.has(f.rightRef)).length,
    unresolved: findings.filter(f => f.type === '未决').length + gaps.length }
  const data: ResearchArchive = { version: 1, entries: [summary, ...notes, ...concepts, ...topics, debate], claims, findings,
    citations: Object.fromEntries(knowledge.citations), coverage }
  const id = 'archive-index'
  const archive = await run.unit({ id, role: 'editor', stage: 'link', label: '核对研究资料、双侧依据与反向链接',
    input: data, dependsOn: dependencies }, async () => data)
  knowledge.dependencies.push(id)
  return { archive, gaps }
}

/** Planning offers one companion and drafting offers at most three relations.
 * Keep the published topic order intact, but give cross-book work a slot. */
export function archiveForWriting(archive: ResearchArchive): ResearchArchive {
  const cross = [], local = []
  for (const finding of archive.findings) {
    const left = archive.citations[finding.leftRef], right = archive.citations[finding.rightRef]
    if (left.bookId !== right.bookId) cross.push(finding)
    else local.push(finding)
  }
  return { ...archive, findings: [...cross, ...local] }
}

export function researchRelations(knowledge: Knowledge, ids: string[]) {
  const available = new Set(ids)
  return (knowledge.archive?.findings ?? []).filter(f => f.type !== '未决' &&
    available.has(f.left) && available.has(f.right)).map((f): Relation => {
      const [fromConcept, toConcept] = [f.leftRef, f.rightRef].map(ref =>
        knowledge.concepts.find(c => c.citations.includes(ref))?.id)
      const { id, left, right, leftRef, rightRef, type, explanation } = f
      return { id, left, right, leftRef, rightRef, type, explanation,
        ...(fromConcept && toConcept && fromConcept !== toConcept ? { fromConcept, toConcept } : {}) }
    })
}

export function finalizeArchive(source: ResearchArchive, plan: ReaderPlan, body: SectionDraft[], coverage: ResearchCoverage,
  adopted: Set<string>) {
  const data = structuredClone(source)
  const rows = body.flatMap(draft => draft.rows.filter(r => r.kind !== 'quote' && ['argument','comparison'].includes(r.purpose))
    .map(row => ({ row, chapterId: draft.plan.chapterId })))
  const written = new Set(rows.flatMap(({ row }) => row.claimIds))
  const claims = new Map(data.claims!.map(c => [c.id, c]))
  data.coverage.written = data.claims!.filter(c => c.core && written.has(c.id)).length
  for (const finding of data.findings) finding.adopted = adopted.has(finding.id)
  const mapping = plan.chapters.flatMap(ch => {
    const lines: ResearchLine[] = ch.sections.flatMap(s => s.claimIds.map(id => {
      const c = claims.get(id)!
      return { ...line((written.has(id) ? '已入文 · ' : '待核实 · ') + c.proposition, c.citations, [id]), gap: !written.has(id) }
    }))
    return lines.length ? [section(ch.title, lines)] : []
  })
  const bookIds = coverage.books.map(b => b.bookId)
  data.entries.push({ id: 'placements', kind: 'overview', title: '章节命题对照', bookIds, related: [], locations: [], sections: mapping })
  const counts = data.coverage
  data.entries.push({ id: 'coverage', kind: 'overview', title: '研究覆盖报告', bookIds, related: [], locations: [],
    sections: [section('研读覆盖', coverage.books.map(b => line('《' + b.title + '》 · 通读 ' + b.read + '/' +
      (b.total - b.excluded) + '，复读 ' + b.reread + '，核心命题入文 ' + b.covered + '/' + b.claims))),
      section('核心论证与概念', [line('核心命题完整 ' + counts.complete + '/' + counts.core + '，已入文 ' + counts.written +
        '，已检查关联 ' + counts.checked + '。处理词义 ' + counts.processed + '/' + counts.candidates +
        '，双侧证据有效 ' + counts.bilateral + '/' + counts.findings + '。')]),
      section('尚待核实', coverage.gaps.map(text => ({ text, citations: [], gap: true }))) ] })
  for (const entry of data.entries) {
    const lines = entry.sections.flatMap(s => s.lines)
    const refs = new Set(lines.flatMap(row => row.citations))
    const ids = new Set(lines.flatMap(row => row.claimIds ?? []))
    const findingIds = new Set(lines.flatMap(row => row.findingId ?? []))
    entry.locations = rows.filter(({ row }) => {
      if (row.relationIds.some(id => findingIds.has(id))) return true
      if (row.claimIds.some(id => ids.has(id) && entry.bookIds.includes(claims.get(id)!.bookId))) return true
      return row.refs.some(ref => refs.has(ref) && entry.bookIds.includes(data.citations[ref]?.bookId))
    }).map(({ row, chapterId }) => ({ chapterId, blockId: row.id }))
  }
  return data
}
