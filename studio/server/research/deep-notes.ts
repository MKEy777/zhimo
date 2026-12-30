import type { DeepBookNote, ResearchLine } from '../../shared/archive.js'
import { citationIndex } from '../composition/schema.js'
import { settledMap, unique } from '../editor/support.js'
import { line, section } from '../knowledge/synthesize.js'
import type { BookPack, Claim, ReadingResult, ResearchRun } from './contract.js'
import { reviewCore, supplement, type Reviewed } from './note-review.js'

function attribution(c: Claim) {
  if (c.voice === 'gloss') return '编者归纳'
  if (c.voice === 'reported') return '转述 · ' + c.speaker
  return c.speaker || '原著作者'
}

function makeNote(pack: BookPack, approved: Reviewed[], gaps: string[]): DeepBookNote {
  const { book, coverage } = pack
  const refs = new Set(pack.citations.map(c => c.id))
  function guide(index: number): ResearchLine[] {
    const note = pack.notes?.[index]
    if (!note?.text.trim()) return []
    const citations = note.citations.filter(id => refs.has(id))
    return [{ ...line(note.text, citations), gap: citations.length === 0 }]
  }
  const detail = approved.map(({ claim: c, inferred }) => {
    const reasoning = inferred ? '编者重建' : '原文论证'
    const text = [attribution(c) + ' · ' + c.proposition, '前提 · ' + c.premises.join('、'), reasoning + ' · ' + c.argument,
      '适用范围 · ' + c.scope, '反例 · ' + (c.counter || '所引原文未明示')].join('\n')
    return line(text, c.citations, [c.id])
  })
  const steps = approved.map(({ claim: c, inferred }) => ({
    text: (inferred ? '编者重建 · ' : attribution(c) + ' · ') + c.argument, citations: c.citations, claimIds: [c.id],
  }))
  const frameworks = approved.flatMap(({ method, claim: c }) => method ? [{
    name: c.topic, text: c.topic + ' · ' + method, citations: c.citations, claimIds: [c.id],
  }] : [])
  const scope = { full: '全本', excerpt: '节选', unknown: '以所给材料为限' }[coverage.scope]
  const sourceLines = (coverage.sources ?? []).map(s => line((s.auxiliary ? '附属材料' : '主稿') + ' · ' + s.title +
    '，通读 ' + s.read + '/' + (s.total - s.excluded)))
  const support = pack.claims.filter(c => !c.core).map(c => line(attribution(c) + ' · ' + c.proposition, c.citations, [c.id]))
  const terms = pack.glossary.flatMap(t => {
    const citations = t.citations.filter(id => refs.has(id))
    return citations.length ? [line(t.title + ' · ' + t.definition, citations)] : []
  })
  const thesis = guide(1)
  const anchors = thesis.flatMap(row => row.citations)
  return { id: 'book-' + book.id, kind: 'book', title: book.title, bookIds: [book.id],
    related: [], locations: [], steps, frameworks, sections: [
      section('书目与阅读范围', [line([book.title, book.author, scope].filter(Boolean).join(' · ')), ...sourceLines]),
      section('核心问题', guide(0)),
      section('全书主张', [...(pack.thesis.trim() && anchors.length ? [line(pack.thesis, anchors)] : []), ...thesis]),
      section('论证与叙事主线', [...guide(2), ...steps]),
      section('可复用的分析框架', frameworks),
      section('命题与依据', [...detail, ...support]),
      section('独有贡献与跨书比较', []),
      section('限制与易误读处', [...guide(4), ...guide(5)]),
      section('方法与适用条件', approved.flatMap(({ claim: c, method }) => method ?
        [line(c.topic + ' · ' + c.scope, c.citations, [c.id])] : [])),
      section('候选概念', [...guide(3), ...terms]),
      section('未决问题', unique(pack.openQuestions).filter(q => q.trim()).map(q => line(q))),
      section('证据缺口', unique([...coverage.gaps, ...gaps]).map(text => ({ text, gap: true, citations: [] }))),
      section('相关资料', []),
    ] }
}

export async function deepenBooks(run: ResearchRun, original: ReadingResult) {
  const refs = citationIndex(original, original.packs.map(p => ({ bookId: p.book.id, citations: p.citations })))
  const results = await settledMap(original.packs, 2, async source => {
    const pack = structuredClone(source)
    const originalIds = new Set(pack.citations.map(c => c.id))
    const gaps: string[] = []
    const dependencies = await supplement(run, original, pack, gaps)
    for (const ref of pack.citations) {
      if (!originalIds.has(ref.id)) refs.set(ref.id, ref)
    }
    pack.citations = pack.citations.filter(ref => refs.get(ref.id)?.bookId === pack.book.id)
    const core = pack.claims.filter(c => c.core).length
    for (const claim of pack.claims) {
      claim.citations = claim.citations.filter(key => claim.bookId === pack.book.id && refs.get(key)?.bookId === pack.book.id)
    }
    const checked = await reviewCore(run, original, pack, refs)
    gaps.push(...checked.gaps)
    const approved = new Map(checked.approved.map(({ claim, inferred }) => [claim.id,
      inferred ? { ...claim, argument: '编者重建 · ' + claim.argument } : claim]))
    pack.claims = pack.claims.flatMap(c => c.core ? approved.get(c.id) ?? [] : c.citations.length ? [c] : [])
    const note = makeNote(pack, checked.approved, gaps)
    const id = 'note-book-' + pack.book.id
    const result = await run.unit({ id, stage: 'evidence', role: 'synthesizer', bookId: pack.book.id,
      label: '整理单书笔记 · ' + pack.book.title, dependsOn: [...dependencies, ...checked.dependencies], input: note },
    async () => note)
    return { pack, core, complete: approved.size, id, note: result, gaps: gaps.map(g => '《' + pack.book.title + '》' + g) }
  })
  const books = original.coverage.books.map(book => {
    const result = results.find(r => r.pack.book.id === book.bookId)
    return result ? { ...book, claims: result.core, gaps: unique([...book.gaps, ...result.gaps]) } : book
  })
  const reading = { ...original, packs: results.map(r => r.pack), coverage: { ...original.coverage, books, coreOnly: true } }
  return { reading, notes: results.map(r => r.note), dependencies: results.map(r => r.id),
    gaps: results.flatMap(r => r.gaps), core: results.reduce((n, r) => n + r.core, 0),
    complete: results.reduce((n, r) => n + r.complete, 0) }
}
