import type { CompositionContext, Outline, Publication } from '../../shared/commission.js'
import type { Paragraph } from '../../shared/types.js'
import { citationIndex, provenance, sectionKey } from './schema.js'
import type { DraftParagraph, Evidence, SectionDraft } from './schema.js'
import { checkDraft } from './verify.js'
import { inlineCitation, quotedText } from './inline.js'

/** Assemble the lightweight research report: numbered sections followed by every cited passage. */
export function publish(ctx: CompositionContext, outline: Outline, evidence: Evidence[], sections: SectionDraft[]): Publication {
  const ordered = new Map(sections.map(draft => [draft.section, draft]))
  if (outline.sections.length < 3 || outline.sections.length > 5 || sections.length !== outline.sections.length ||
      sections.length !== ordered.size) throw new Error('成书需要 3–5 节完整、连续的正文')
  const indexed = citationIndex(ctx, evidence)
  const used = new Set<string>()
  const books = new Map(ctx.books.map(book => [book.id, book]))
  const verified = outline.sections.map((_, index) => {
    const draft = ordered.get(index)
    if (!draft) throw new Error(`成书缺少第 ${index + 1} 节`)
    const gaps = checkDraft(ctx, outline, evidence, index, draft)
    if (gaps.length) throw new Error(`第 ${index + 1} 节仍有待核验的问题：${gaps[0]}`)
    return draft
  })
  function textOf(row: DraftParagraph) {
    if (row.kind === 'notice') {
      const labels = [...new Set((row.clues ?? []).flatMap(ref => {
        const citation = indexed.get(ref)
        return citation ? [citation.label] : []
      }))]
      return labels.length ? `${row.text}（待查原著：${labels.slice(0, 3).join('；')}）` : row.text
    }
    if (row.kind === 'quote') {
      const [id] = provenance(row.refs, indexed)
      const book = books.get(id)!
      return `${book.author ? book.author + ' ' : ''}《${book.title}》原话：“${row.text}”`
    }
    // Some models echo the same reference list inline. The reader already creates
    // numbered links from refs. Keep literal quotes and unrecognized labels intact.
    return row.text.replace(/[（(\[]\s*b\d+-e\d+(?:\s*[,，、]\s*b\d+-e\d+)*\s*[）)\]]/g, label => {
      const ids = label.match(/b\d+-e\d+/g)!
      return ids.every(id => row.refs.includes(id)) ? '' : label
    })
  }
  const chapters = verified.map((draft, index) => {
    const id = sectionKey(index)
    const blocks: Paragraph[] = draft.paragraphs.map(row => {
      const refs = new Set(row.refs)
      if (row.kind !== 'quote' && row.kind !== 'notice') {
        for (const quoted of row.text.matchAll(quotedText())) {
          const citation = inlineCitation(ctx, indexed, row.refs, quoted.slice(1).find(Boolean)!)
          if (citation && !refs.has(citation.id)) {
            indexed.set(citation.id, citation)
            refs.add(citation.id)
          }
        }
      }
      for (const ref of refs) used.add(ref)
      return {
        id: `${id}-${row.id}`, kind: row.kind === 'quote' ? 'quote' : 'p', text: textOf(row),
        terms: [], citations: [...refs],
      }
    })
    return { id, title: outline.sections[index].title, blocks }
  })
  const cited = [...used].map(id => indexed.get(id)!).filter(Boolean)
  if (!cited.length) throw new Error('没有可核实的正文出处，未发布报告。请检查书稿和模型后重新拟定研究计划。')
  chapters.push({
    id: 'sources', title: '出处',
    blocks: cited.map((citation, index) => ({
      id: `sources-${index + 1}`, kind: 'p', text: `${citation.label}：“${citation.quote}”`, terms: [], citations: [citation.id],
    })),
  })
  return {
    sources: ctx.sources.filter(source => books.has(source.bookId)),
    group: {
      id: ctx.id, format: 'report', title: outline.title, description: outline.question, sample: false, books: ctx.books,
      chapters, concepts: [], citations: Object.fromEntries(cited.map(citation => [citation.id, citation])),
    },
  }
}
