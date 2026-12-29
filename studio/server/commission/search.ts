import { access, mkdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import type { Manuscript } from '../../shared/commission.js'
import { digest } from './store.js'

type Layer = 'source' | 'concepts' | 'reader'
interface SearchRequest {
  query: string
  limit: number
  signal: AbortSignal
  resolve(value: number[]): void
  reject(error: unknown): void
}

// Only local GGUF files are eligible for vector search.
async function localEmbedding() {
  const folder = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  const file = join(folder, 'qmd', 'models', 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf')
  const model = await stat(file).catch(() => undefined)
  return model?.isFile() ? file : undefined
}

// QMD owns one model per store. Batch nearby queries and release it before opening another book.
let localSearch = Promise.resolve()

export class EvidenceIndex {
  private pending: SearchRequest[] = []
  private active = false
  private root: string
  private size: number
  constructor(directory: string, private source: Pick<Manuscript, 'id' | 'blocks'>, private layer: Layer = 'source') {
    this.root = join(directory, digest([layer, source.id, source.blocks]).slice(0, 32))
    this.size = source.blocks.reduce((sum, block) => sum + block.text.length, 0)
  }

  private async open(signal: AbortSignal, model?: string) {
    const { createStore } = await import('@tobilu/qmd')
    // Leave space for SQLite's sidecar suffixes under long Windows install paths.
    const root = this.root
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
        if (text.length < 1200 && index < this.source.blocks.length - 1) continue
        await writeFile(join(path, start + '-' + index + '.md'), text, 'utf8')
        text = ''
        start = index + 1
      }
    }
    const store = await createStore({ dbPath: join(root, 'fts.sqlite'), config: {
      collections: { [this.layer]: { path, pattern: '*.md' } },
      models: model ? { embed: model } : undefined,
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
    if (!query.trim() || limit <= 0) return Promise.resolve([])
    return new Promise<number[]>((resolve, reject) => {
      this.pending.push({ query, limit, signal, resolve, reject })
      if (this.active) return
      this.active = true
      localSearch = localSearch.then(() => this.drain()).catch(error => {
        for (const request of this.pending.splice(0)) request.reject(error)
        this.active = false
      })
    })
  }

  private async drain() {
    const signal = this.pending[0].signal
    let store: QMDStore | undefined
    let vector = false
    try {
      if (!signal.aborted && this.size > 1200) {
        const model = await localEmbedding()
        store = await this.open(signal, model).catch(() => undefined)
        if (store && model && !signal.aborted) {
          const result = await store.embed({ collection: this.layer, chunkStrategy: 'regex', signal }).catch(() => undefined)
          vector = Boolean(result && !result.errors)
        }
      }
      while (this.pending.length) {
        const request = this.pending.shift()!
        try {
          request.resolve(await this.lookup(request, store, vector))
        } catch (error) { request.reject(error) }
      }
    } finally {
      this.active = false
      await store?.close().catch(() => undefined)
    }
  }

  private async lookup({ query, limit, signal }: SearchRequest, store: QMDStore | undefined, vector: boolean) {
    signal.throwIfAborted()
    const terms = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(query))
      .filter(item => item.isWordLike && item.segment.length > 1).map(item => item.segment.toLowerCase()).slice(0, 16)
    if (!terms.length) terms.push(query.trim().toLowerCase())
    const candidates = new Map<number, number>()
    function include(hits: { filepath: string }[]) {
      for (const [rank, hit] of hits.entries()) {
        const match = /(\d+)-(\d+)\.md$/.exec(hit.filepath)
        if (!match) continue
        for (let index = Number(match[1]); index <= Number(match[2]); index++) {
          candidates.set(index, (candidates.get(index) ?? 0) + 1 / (1 + rank))
        }
      }
    }
    if (store) {
      const options = { collection: this.layer, limit: Math.max(5, limit) }
      const phrase = terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ')
      include(await store.searchLex(phrase, options).catch(() => []))
      signal.throwIfAborted()
      if (vector) {
        const similar = await store.searchVector(query.slice(0, 600), { ...options, signal }).catch(() => [])
        include(similar.filter(hit => hit.score >= 0.25))
      }
    }
    signal.throwIfAborted()
    // A consecutive Chinese string can be one token in a keyword index.
    const scores: { at: number; score: number }[] = []
    for (const [at, block] of this.source.blocks.entries()) {
      const text = block.text.toLowerCase()
      const matches = terms.filter(term => text.includes(term)).length
      const relevance = candidates.get(at) ?? 0
      if (matches || relevance) scores.push({ at, score: matches * 2 + relevance })
    }
    return scores.sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.at)
  }
}
