import { findBlockMatches, normalizeText, type NormalizedOptions } from '../search/normalize.js'

export interface RetrievalBlock { text: string }
export interface BlockHit {
  index: number
  engine: 'search_engine' | 'qmd'
  match?: { from: number; to: number; text: string }
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
export const defaultMatchOptions: NormalizedOptions = { ignoreCase: true, zhVariant: false }

export function queryTerms(query: string, options = defaultMatchOptions): string[] {
  const words = [...segmenter.segment(normalizeText(query, options))]
    .filter(item => item.isWordLike)
    .map(item => item.segment)
  // Keep one-character searches, and keep single-character terms in mixed queries.
  return [...new Set(words)].slice(0, 16)
}

export function rankBlocks(
  blocks: readonly RetrievalBlock[],
  query: string,
  limit: number,
  signal?: AbortSignal,
  options = defaultMatchOptions,
  qmd?: { lexical: number[]; vector: number[] },
): BlockHit[] {
  const phrase = normalizeText(query.trim(), options)
  if (!phrase || limit <= 0) return []
  const terms = queryTerms(query, options)
  const lexical = new Map(qmd?.lexical.map((index, rank) => [index, 0.5 / (rank + 1)]))
  const vector = new Map(qmd?.vector.map((index, rank) => [index, 1 / (rank + 1)]))
  const ranked: { index: number; score: number; term?: string; qmd: boolean }[] = []
  for (const [index, block] of blocks.entries()) {
    signal?.throwIfAborted()
    if (!block.text.trim()) continue
    const text = normalizeText(block.text, options)
    const exact = text.includes(phrase)
    const matching = terms.filter(term => text.includes(term))
    const lexicalScore = lexical.get(index) ?? 0
    const vectorScore = vector.get(index) ?? 0
    const term = exact ? phrase : matching.sort((a, b) => b.length - a.length)[0]
    const score = (exact ? terms.length + 1 : 0) + matching.length + (term ? lexicalScore : 0) + vectorScore
    if (score) ranked.push({ index, score, term, qmd: Boolean(vectorScore || (term && lexicalScore)) })
  }

  return ranked.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, limit)
    .map(({ index, term, qmd }) => {
      const hit: BlockHit = { index, engine: qmd ? 'qmd' : 'search_engine' }
      const match = term && findBlockMatches(blocks[index].text, null, term, options, 1).matches[0]
      if (match && match.mapped) hit.match = { from: match.from, to: match.to, text: match.text }
      return hit
    })
}
