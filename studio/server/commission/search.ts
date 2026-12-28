import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Manuscript } from '../../shared/commission.js'
import { digest } from './store.js'

// QMD indexes small runs of original blocks. Resolve hits back to source positions,
// never to an offset in a formatted search result or in a different book.
export class EvidenceIndex {
  private ready: Promise<void> = Promise.resolve()
  constructor(private directory: string, private source: Manuscript) {}

  private async open(signal: AbortSignal) {
    const { createStore } = await import('@tobilu/qmd')
    // Leave space for SQLite's sidecar suffixes under long Windows install paths.
    const root = join(this.directory, digest([this.source.id, this.source.blocks]).slice(0, 32))
    const path = join(root, 'text')
    const ready = join(root, 'ready')
    const built = await access(ready).then(() => true, () => false)
    if (!built) {
      await mkdir(path, { recursive: true })
      let start = 0
      let text = ''
      for (const [index, block] of this.source.blocks.entries()) {
        signal.throwIfAborted()
        text += block.text + '\n\n'
        if (text.length < 2500 && index < this.source.blocks.length - 1) continue
        await writeFile(join(path, start + '-' + index + '.md'), text, 'utf8')
        text = ''
        start = index + 1
      }
    }
    const store = await createStore({ dbPath: join(root, 'fts.sqlite'), config: {
      collections: { source: { path, pattern: '*.md' } },
    } })
    try {
      if (!built) {
        await store.update()
        await writeFile(ready, '1')
      }
      return store
    } catch (error) {
      await store.close()
      throw error
    }
  }

  search(query: string, limit: number, signal: AbortSignal) {
    const results = this.ready.then(() => this.lookup(query, limit, signal))
    this.ready = results.then(() => {}, () => {})
    return results
  }

  private async lookup(query: string, limit: number, signal: AbortSignal) {
    signal.throwIfAborted()
    const terms = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(query))
      .filter(item => item.isWordLike && item.segment.length > 1).map(item => item.segment.toLowerCase()).slice(0, 16)
    if (!terms.length) return []
    const candidates = new Set<number>()
    const store = await this.open(signal)
    try {
      const hits = await store.searchLex(terms.map(term => '"' + term + '"').join(' OR '), {
        collection: 'source', limit: Math.max(5, limit),
      })
      for (const hit of hits) {
        const match = /(\d+)-(\d+)\.md$/.exec(hit.filepath)
        if (match) for (let index = Number(match[1]); index <= Number(match[2]); index++) candidates.add(index)
      }
    } finally { await store.close() }
    signal.throwIfAborted()
    // A consecutive Chinese string can be one token in a keyword index.
    const scores: { at: number; score: number }[] = []
    for (const [at, block] of this.source.blocks.entries()) {
      const text = block.text.toLowerCase()
      const matches = terms.filter(term => text.includes(term)).length
      if (matches) scores.push({ at, score: matches * 2 + Number(candidates.has(at)) })
    }
    return scores.sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.at)
  }
}
