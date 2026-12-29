import { z } from 'zod'
import { validRange } from '../../shared/location.js'
import type { Chapter, Citation, Paragraph, Passage, ReaderGroup, ReadingBundle } from '../../shared/types.js'
import type { RewriteCandidate, RewritePreview } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'
import { digestText } from '../annotations/verify.js'
import { inlineCitation, quotedText } from '../composition/inline.js'
import { termAnnotator } from '../editor/index.js'

const id = z.string().min(1).max(256)
const offset = z.number().int().nonnegative()
const citation = z.object({
  id, bookId: id, label: z.string().min(1).max(500), quote: z.string().min(1).max(12_000),
  sourceId: id, block: offset, offset,
})
const passage = z.object({
  chapterId: id, blockId: id, from: offset, to: offset,
  text: z.string().min(1).max(12_000),
})
const paragraph = z.object({
  text: z.string().min(1).max(20_000).regex(/^[^\r\n\u2028\u2029]+$/u).refine(text => Boolean(text.trim())),
  citations: z.array(id).max(64),
})
const candidateSchema = z.object({
  range: z.object({ parts: z.array(passage).min(1).max(64) }),
  paragraphs: z.array(paragraph).min(1).max(64),
  evidence: z.array(citation).max(64).optional(),
})

export const rewriteOpSchema = z.object({ opId: z.uuid() })

export function parseCandidate(raw: unknown): RewriteCandidate {
  const parsed = candidateSchema.safeParse(raw)
  if (!parsed.success) throw new AgentProblem(422, '改写候选格式无效，请检查选区、段落与证据字段。')
  const { range, paragraphs } = parsed.data
  if (range.parts.reduce((sum, part) => sum + part.text.length, 0) > 12_000 ||
      paragraphs.reduce((sum, row) => sum + row.text.length, 0) > 20_000) {
    throw new AgentProblem(422, '选区最多 12000 个 UTF-16 单元，改写稿最多 20000 个 UTF-16 单元。')
  }
  return parsed.data
}

interface ResolvedPart {
  part: Passage
  chapter: Chapter
  block: Paragraph
  index: number
}

export function validateRangeParts(bundle: ReadingBundle, parts: Passage[]): ResolvedPart[] {
  const positions = new Map<string, Omit<ResolvedPart, 'part'>>()
  let index = 0
  for (const chapter of bundle.group.chapters) {
    for (const block of chapter.blocks) positions.set(JSON.stringify([chapter.id, block.id]), { chapter, block, index: index++ })
  }
  return parts.map((part, i) => {
    const entry = positions.get(JSON.stringify([part.chapterId, part.blockId]))
    if (!entry) throw new AgentProblem(409, '选中的正文段落已变化，请刷新后重新选择。')
    if (part.to - part.from !== part.text.length) throw new AgentProblem(422, '选区 UTF-16 坐标范围无效。')
    if (entry.block.text.slice(part.from, part.to) !== part.text || part.to > entry.block.text.length) {
      throw new AgentProblem(409, '选区原文与当前正文版本不一致，请刷新后重新选择。')
    }
    if (!validRange(entry.block.text, part.from, part.to, part.text)) {
      throw new AgentProblem(422, '选区切分了 UTF-16 代理对字符。')
    }
    const prior = parts[i - 1]
    if ((prior && positions.get(JSON.stringify([prior.chapterId, prior.blockId]))?.index !== entry.index - 1) ||
        (i > 0 && part.from !== 0) || (i < parts.length - 1 && part.to !== entry.block.text.length)) {
      throw new AgentProblem(422, '跨段选区须按阅读顺序连续，首段延伸至段尾，末段从段首开始。')
    }
    return { part, ...entry }
  })
}

export function checkStructuralEligibility(bundle: ReadingBundle, resolved: ResolvedPart[]): string | undefined {
  const [{ chapter }] = resolved
  if (resolved.some(item => item.chapter !== chapter)) return '跨章节选区仅支持预览和存为笔记。'
  if ((bundle.group.light || bundle.group.format === 'report') && chapter.id === 'sources') {
    return '出处附录随正文引文更新，仅支持预览。'
  }
  if (resolved.some(({ block }) => block.kind !== 'p' || block.annotated ||
      (block.markdown && block.markdown !== block.text))) {
    return '含标题、引文块、列表、表格或其他特殊排版的段落仅支持预览和存为笔记。'
  }
}

export function isVerifiedCitation(bundle: ReadingBundle, cite: Citation) {
  const source = bundle.sources.find(doc => doc.id === cite.sourceId && doc.bookId === cite.bookId)
  const block = source?.blocks[cite.block]
  return Boolean(block && bundle.group.books.some(book => book.id === cite.bookId) && cite.quote.trim() &&
    validRange(block.text, cite.offset, cite.offset + cite.quote.length, cite.quote))
}

export function sameCitation(a: Citation, b: Citation) {
  return a.id === b.id && a.sourceId === b.sourceId && a.bookId === b.bookId &&
    a.block === b.block && a.offset === b.offset && a.quote === b.quote
}

/** Paragraph-level legacy references without a literal occurrence stay on any surviving edge. */
function referencesOutside(item: ResolvedPart, citations: Map<string, Citation>, side: 'start' | 'end') {
  const { part, block } = item
  const outside = side === 'start' ? block.text.slice(0, part.from) : block.text.slice(part.to)
  if (!outside) return []
  return block.citations.filter(id => {
    const quote = citations.get(id)?.quote
    if (!quote) return true
    const literal = [...block.text.matchAll(quotedText())].some(match => {
      const phrase = match.slice(1).find(Boolean)
      return phrase && quote.includes(phrase)
    })
    if (!literal) return outside.includes(quote) || !block.text.includes(quote)
    return [...outside.matchAll(quotedText())].some(match => {
      const phrase = match.slice(1).find(Boolean)
      return phrase && quote.includes(phrase)
    }) || outside.includes(quote)
  })
}

export function verifyCandidate(bundle: ReadingBundle, candidate: RewriteCandidate, resolved: ResolvedPart[]) {
  const indexed = new Map(Object.entries(bundle.group.citations))
  const evidence = new Map<string, Citation>()
  for (const cite of candidate.evidence ?? []) {
    if (!isVerifiedCitation(bundle, cite)) throw new AgentProblem(422, '新增证据的书目归属、原著范围或逐字摘录无法核实。')
    const existing = indexed.get(cite.id)
    if (existing && !sameCitation(existing, cite)) throw new AgentProblem(422, '新增证据编号与已有引文冲突。')
    const source = bundle.sources.find(s => s.id === cite.sourceId)!
    const label = source.blocks[cite.block].label ?? `${source.title} · 第 ${cite.block + 1} 段`
    evidence.set(cite.id, existing ?? { ...cite, label })
    indexed.set(cite.id, evidence.get(cite.id)!)
  }

  const first = resolved[0]
  const last = resolved.at(-1)!
  const prefix = first.block.text.slice(0, first.part.from)
  const suffix = last.block.text.slice(last.part.to)
  const prefixRefs = referencesOutside(first, indexed, 'start')
  const suffixRefs = referencesOutside(last, indexed, 'end')
  const concepts = new Set(bundle.group.concepts.flatMap(concept => [concept.title, ...concept.aliases]).map(name => name.toLowerCase()))
  const verifyRef = (id: string) => {
    const cite = indexed.get(id)
    return Boolean(cite && isVerifiedCitation(bundle, cite))
  }
  const sources = { sources: bundle.sources } as Parameters<typeof inlineCitation>[0]
  let missingReferences = false
  let mismatchedQuote = false
  const issues: NonNullable<RewritePreview['citationIssues']> = []
  const paragraphs = candidate.paragraphs.map((row, index) => {
    const validRefs = [...new Set(row.citations)].filter(verifyRef)
    if (validRefs.length !== new Set(row.citations).size) {
      missingReferences = true
      if (issues.length < 6) issues.push({ paragraph: index + 1 })
    }
    const edgeRefs = [
      ...(index === 0 ? first.block.citations : []),
      ...(index === candidate.paragraphs.length - 1 ? last.block.citations : []),
    ].filter(verifyRef)
    const scope = [...new Set([...validRefs, ...edgeRefs])]
    const matched = new Set<string>()
    let paragraphMismatch = false
    const text = (index === 0 ? prefix : '') + row.text + (index === candidate.paragraphs.length - 1 ? suffix : '')
    const start = index === 0 ? prefix.length : 0
    const end = start + row.text.length
    for (const match of text.matchAll(quotedText())) {
      if (match.index >= end || match.index + match[0].length <= start) continue
      const phrase = match.slice(1).find(Boolean)!
      const refs = validRefs.length ? validRefs : scope
      const direct = refs.find(id => indexed.get(id)!.quote.includes(phrase))
      if (direct) {
        matched.add(direct)
        continue
      }
      // Link an exact nearby occurrence at its own offset, with the same source attribution.
      const cite = inlineCitation(sources, indexed, refs, phrase)
      if (cite && isVerifiedCitation(bundle, cite) && (!indexed.has(cite.id) || sameCitation(indexed.get(cite.id)!, cite))) {
        indexed.set(cite.id, cite)
        if (!Object.hasOwn(bundle.group.citations, cite.id)) evidence.set(cite.id, cite)
        matched.add(cite.id)
      } else if (!concepts.has(phrase.toLowerCase()) ||
          /(?:原话|原文|写道|指出|说|道|称)[：:]?\s*$/u.test(text.slice(Math.max(0, match.index - 12), match.index))) {
        paragraphMismatch = true
        if (issues.length < 6) {
          // A quote can straddle an unselected edge. Never echo the surrounding passage.
          const quote = match.index >= start && match.index + match[0].length <= end
            ? Array.from(phrase).slice(0, 100).join('') : undefined
          issues.push({ paragraph: index + 1, quote })
        }
      }
    }
    mismatchedQuote ||= paragraphMismatch
    return { text: row.text, citations: [...new Set([...(paragraphMismatch ? [] : validRefs), ...matched])] }
  })

  const preserved = new Set([...prefixRefs, ...suffixRefs])
  const needsEvidence = resolved.some(item => item.block.citations.some(id =>
    !preserved.has(id) || (item !== first && item !== last)))
  const blocked = mismatchedQuote ? '改写稿中的直接引语无法逐字核实，已撤下失配出处，仅保留预览。'
    : missingReferences ? '部分引文无法定位到原著，已撤下无效出处，仅保留预览。'
    : needsEvidence && !paragraphs.some(row => row.citations.length)
      ? '改写稿缺少原选区的原著依据，仅保留预览。' : undefined

  if (blocked && !issues.length) issues.push({ paragraph: 1 })
  return { paragraphs, evidence, indexed, blocked, issues, prefix, suffix, prefixRefs, suffixRefs }
}

type CheckedCandidate = ReturnType<typeof verifyCandidate>

export function replacementBlocks(bundle: ReadingBundle, checked: CheckedCandidate, revisionId: string): Paragraph[] {
  const annotate = termAnnotator(bundle.group.concepts)
  return checked.paragraphs.map((row, i, rows) => {
    const first = i === 0
    const last = i === rows.length - 1
    const text = (first ? checked.prefix : '') + row.text + (last ? checked.suffix : '')
    const citations = [...new Set([
      ...(first ? checked.prefixRefs : []), ...row.citations, ...(last ? checked.suffixRefs : []),
    ])].filter(id => checked.indexed.has(id))
    const books = new Set(citations.map(id => checked.indexed.get(id)!.bookId))
    return {
      id: `${revisionId}-p${i + 1}`, kind: 'p', text, terms: annotate(text, books, new Set()),
      citations, rewriteId: revisionId,
    }
  })
}

export function sameBlockVersion(a: Paragraph, b: Paragraph) {
  return a.id === b.id && a.kind === b.kind && a.text === b.text && a.markdown === b.markdown &&
    Boolean(a.annotated) === Boolean(b.annotated) && a.rewriteId === b.rewriteId &&
    JSON.stringify(a.citations) === JSON.stringify(b.citations)
}

export function appendixBlocks(group: ReaderGroup): Paragraph[] {
  if (!group.light && group.format !== 'report') return []
  return group.chapters.find(ch => ch.id === 'sources')?.blocks ?? []
}

export function rebuildCitations(group: ReaderGroup, chapters: Chapter[], offered: Citation[],
  drop: Iterable<string>, previousAppendix: Paragraph[] = []): Pick<ReaderGroup, 'chapters' | 'citations'> {
  const appendix = chapters.find(ch => ch.id === 'sources' && (group.light || group.format === 'report'))
  const bodyRefs = new Set(chapters.filter(ch => ch !== appendix).flatMap(ch => ch.blocks.flatMap(block => block.citations)))
  const liveRefs = new Set([...bodyRefs, ...group.concepts.flatMap(concept =>
    [...concept.citations, ...concept.links.flatMap(link => link.citations ?? [])])])
  const indexed = new Map(Object.entries(group.citations))
  const obsolete = new Set(drop)
  for (const cite of offered) if (liveRefs.has(cite.id)) indexed.set(cite.id, cite)
  for (const id of obsolete) if (!liveRefs.has(id)) indexed.delete(id)
  const citations = Object.fromEntries(indexed)
  if (!appendix) return { chapters, citations }

  const byRef = new Map<string, Paragraph>()
  for (const block of [...previousAppendix, ...appendix.blocks]) {
    if (block.citations.length === 1) byRef.set(block.citations[0], block)
  }
  const blocks = appendix.blocks.filter(block => block.citations.length !== 1 ||
    (!bodyRefs.has(block.citations[0]) && !obsolete.has(block.citations[0])))
  const reservedIds = new Set([...byRef.values(), ...blocks].map(block => block.id))
  for (const ref of bodyRefs) {
    const cite = indexed.get(ref)
    if (!cite) continue
    const previous = byRef.get(ref)
    if (previous) {
      blocks.push(previous)
      continue
    }
    let blockId = `sources-ref-${digestText(ref)}`
    while (reservedIds.has(blockId)) blockId += '-'
    reservedIds.add(blockId)
    blocks.push({ id: blockId, kind: 'p', text: `${cite.label}：“${cite.quote}”`, terms: [], citations: [ref] })
  }
  return { chapters: chapters.map(ch => ch === appendix ? { ...ch, blocks } : ch), citations }
}
