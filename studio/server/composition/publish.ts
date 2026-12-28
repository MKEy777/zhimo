import type { CompositionContext, Outline, Publication } from '../../shared/commission.js'
import type { Concept, Paragraph } from '../../shared/types.js'
import { citationIndex, provenance, sectionKey } from './schema.js'
import type { DraftParagraph, Evidence, SectionDraft } from './schema.js'
import { checkDraft } from './verify.js'

function termSpans(text: string, concepts: Concept[]): Paragraph['terms'] {
  const found = new Map<string, Paragraph['terms'][number]>()
  for (const node of concepts) {
    for (const term of new Set([node.title, ...node.aliases])) {
      const pattern = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      for (const match of text.matchAll(new RegExp(pattern, 'giu'))) {
        const from = match.index!
        const to = from + match[0].length
        const letter = /[A-Za-z0-9_]/
        if (match[0].toLowerCase() !== term.toLowerCase() ||
            (letter.test(term[0]) && letter.test(text[from - 1] ?? '')) ||
            (letter.test(term.at(-1)!) && letter.test(text[to] ?? ''))) continue
        const key = `${from}:${to}`
        const same = found.get(key)
        if (!same) found.set(key, { from, to, ids: [node.id] })
        else if (!same.ids.includes(node.id)) same.ids.push(node.id)
      }
    }
  }
  const ranges: Paragraph['terms'] = []
  for (const span of [...found.values()].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if ((ranges.at(-1)?.to ?? 0) <= span.from) ranges.push(span)
  }
  return ranges
}

export function publish(ctx: CompositionContext, outline: Outline, evidence: Evidence[], sections: SectionDraft[]): Publication {
  const ordered = new Map(sections.map(draft => [draft.section, draft]))
  if (outline.sections.length < 3 || outline.sections.length > 5 || sections.length !== outline.sections.length ||
      sections.length !== ordered.size) throw new Error('成书需要 3–5 节完整、连续的正文')
  const indexed = citationIndex(ctx, evidence)
  const concepts = new Map<string, Concept>()
  const used = new Set<string>()
  const books = new Map(ctx.books.map(book => [book.id, book]))
  const verified = outline.sections.map((_, index) => {
    const draft = ordered.get(index)
    if (!draft) throw new Error(`成书缺少第 ${index + 1} 节`)
    const gaps = checkDraft(ctx, outline, evidence, index, draft)
    if (gaps.length) throw new Error(`第 ${index + 1} 节仍有待核验的问题：${gaps[0]}`)
    return draft
  })
  for (const draft of verified) {
    for (const node of draft.concepts) {
      const [bookId] = provenance(node.refs, indexed)
      if (concepts.has(node.id)) throw new Error('成书词义编号重复')
      concepts.set(node.id, {
        id: node.id, bookId, title: node.term, aliases: node.aliases,
        definition: node.definition, example: node.example, distinction: node.distinction,
        citations: [...new Set(node.refs)], links: [],
      })
      for (const ref of node.refs) used.add(ref)
    }
  }
  for (const draft of verified) {
    for (const edge of draft.links) {
      const from = concepts.get(edge.from)
      const to = concepts.get(edge.to)
      if (!from || !to || !from.citations.some(id => edge.refs.includes(id)) || !to.citations.some(id => edge.refs.includes(id))) {
        throw new Error('跨节关系的词义或证据已变化，需重新核对')
      }
      if (!from.links.some(item => item.to === to.id && item.type === edge.relation)) {
        from.links.push({ to: to.id, type: edge.relation })
      }
      for (const ref of edge.refs) used.add(ref)
    }
  }
  const cards = [...concepts.values()]
  function textOf(row: DraftParagraph) {
    if (row.kind === 'notice') {
      const labels = [...new Set((row.clues ?? []).flatMap(ref => {
        const citation = indexed.get(ref)
        return citation ? [citation.label] : []
      }))]
      return labels.length ? `${row.text}（待查原著：${labels.slice(0, 3).join('；')}）` : row.text
    }
    if (row.kind === 'source' || row.kind === 'quote') {
      const [id] = provenance(row.refs, indexed)
      const book = books.get(id)!
      const label = `${book.author ? book.author + ' ' : ''}《${book.title}》`
      return row.kind === 'quote' ? `${label}原话：“${row.text}”` : `${label}（转述）：${row.text}`
    }
    if (row.kind === 'analysis') return `综合判断：${row.text}`
    if (row.kind === 'example') return `例子：${row.text}`
    return row.text
  }
  const chapters = verified.map((draft, index) => {
    const id = sectionKey(index)
    const blocks: Paragraph[] = draft.paragraphs.map(row => {
      const text = textOf(row)
      for (const ref of row.refs) used.add(ref)
      return {
        id: `${id}-${row.id}`, kind: row.kind === 'quote' ? 'quote' : 'p', text,
        terms: row.kind === 'notice' ? [] : termSpans(text, cards), citations: [...new Set(row.refs)],
      }
    })
    return { id, title: outline.sections[index].title, blocks }
  })
  return {
    sources: ctx.sources.filter(source => books.has(source.bookId)),
    group: {
      id: ctx.id, title: outline.title, description: outline.question, sample: false, books: ctx.books,
      chapters, concepts: cards, citations: Object.fromEntries([...used].map(id => [id, indexed.get(id)!])),
    },
  }
}
