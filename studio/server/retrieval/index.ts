import { defaultMatchOptions, queryTerms, rankBlocks, type RetrievalBlock } from './basic.js'
import { qmdCandidates } from './qmd.js'

export { retrievalInfo } from './qmd.js'

type Layer = 'source' | 'concepts' | 'reader'
export class EvidenceIndex {
  constructor(
    private readonly directory: string | undefined,
    private readonly source: { id: string; blocks: readonly RetrievalBlock[] },
    private readonly layer: Layer = 'source',
  ) {}

  async search(query: string, limit: number, signal?: AbortSignal) {
    const hits = await this.searchHits(query, limit, signal)
    return hits.map(hit => hit.index)
  }

  async searchHits(query: string, limit: number, signal?: AbortSignal, options = defaultMatchOptions) {
    signal?.throwIfAborted()
    query = query.trim()
    if (!query || limit <= 0 || !this.source.blocks.length) return []
    const candidates = this.directory ? await qmdCandidates({
      directory: this.directory,
      id: this.source.id,
      layer: this.layer,
      texts: this.source.blocks.map(block => block.text),
      query,
      terms: queryTerms(query),
      limit,
      signal,
    }) : undefined
    return rankBlocks(this.source.blocks, query, limit, signal, options, candidates)
  }
}
