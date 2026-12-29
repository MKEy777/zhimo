import { defineTool } from '@earendil-works/pi-coding-agent'
import { int, obj, str } from '@earendil-works/pi-schema'
import type { CompositionContext, Manuscript } from '../../shared/commission.js'

/** The public offsets use UTF-16. Do not send a half surrogate as a window edge. */
export function excerpt(text: string, offset: number, size: number) {
  const split = (at: number) => text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff
  const start = split(offset) ? offset - 1 : offset
  const end = offset + size
  return { start, quote: text.slice(start, split(end) ? end - 1 : end) }
}

/** Before approval, the supervisor can clarify a title or a question with
 * a few short previews. This is separate from evidence used in publication. */
export function previewTools(ctx: CompositionContext, books: Map<string, Manuscript>) {
  let available = 4
  const reply = (data: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: undefined,
  })
  return [defineTool({
    name: 'preview_book', label: '补查拟纲线索',
    description: '按文件短编号和原文关键词补查本次委托中的书稿，仅供拟纲。每次最多两小段，未命中不能证明全书没有。',
    parameters: obj({ bookId: str({ minLength: 1, maxLength: 12 }), query: str({ minLength: 1, maxLength: 100 }) }),
    async execute(_id, { bookId, query }, signal) {
      signal?.throwIfAborted()
      const source = books.get(bookId)
      const term = query.trim()
      if (!source || !term || available <= 0) return reply([])
      available--
      const hits = await ctx.search(source.bookId, term, 4)
      signal?.throwIfAborted()
      const literal = source.blocks.findIndex(row => row.text.includes(term))
      const indexes = new Set(literal < 0 ? hits : [literal, ...hits])
      return reply([...indexes].flatMap(block => {
        const text = source.blocks[block]?.text
        return text ? [{ bookId, block, ...excerpt(text, Math.max(0, text.indexOf(term) - 80), 240) }] : []
      }).slice(0, 2))
    },
  })]
}

interface Candidate {
  candidate: number
  block: number
  start: number
  quote: string
  topics: number[]
}

export function coveredCharacters(candidates: Candidate[]) {
  let total = 0
  let lastBlock = -1
  let end = 0
  for (const row of [...candidates].sort((a, b) => a.block - b.block || a.start - b.start)) {
    if (lastBlock !== row.block) end = 0
    lastBlock = row.block
    const next = row.start + row.quote.length
    total += Math.max(0, next - Math.max(row.start, end))
    end = Math.max(next, end)
  }
  return total
}

/** Supplemental hits get the same local, immutable citation coordinates as the initial candidates. */
export function evidenceTools(ctx: CompositionContext, source: Manuscript, offered: Map<number, Candidate>) {
  let next = Math.max(...offered.keys()) + 1
  const width = Math.min(1100, Math.max(240, Math.floor((ctx.maxInputChars || 24_000) / 10)))
  const overlap = Math.floor(width / 5)
  function offer(block: number, start: number) {
    const text = source.blocks[block]?.text
    if (!text || start >= text.length) return []
    const window = excerpt(text, start, width)
    const existing = [...offered.values()].find(item => item.block === block && item.start === window.start)
    if (existing) return [existing]
    const row = { block, ...window, candidate: next++, topics: [] }
    offered.set(row.candidate, row)
    return [row]
  }
  const reply = (rows: Candidate[]) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(rows) }], details: undefined,
  })
  return [
    defineTool({
      name: 'search_book', label: '检索本书', description: '在当前原著内换用具体词语补查证据，返回可引用的候选片段。',
      parameters: obj({ query: str({ minLength: 1, maxLength: 120 }) }),
      async execute(_id, { query }, signal) {
        signal?.throwIfAborted()
        const term = query.trim()
        if (!term) return reply([])
        const hits = await ctx.search(source.bookId, term, 3)
        signal?.throwIfAborted()
        const literal = source.blocks.findIndex(block => block.text.includes(term))
        return reply([...new Set([literal, ...hits])].flatMap(block => {
          const at = source.blocks[block]?.text.indexOf(term) ?? -1
          return offer(block, Math.max(0, at - Math.floor(width / 3)))
        }).slice(0, 3))
      },
    }),
    defineTool({
      name: 'read_context', label: '回读原著', description: '按候选编号回读同一本书中紧邻的上下文片段。',
      parameters: obj({ candidate: int({ minimum: 0 }) }),
      async execute(_id, { candidate }, signal) {
        signal?.throwIfAborted()
        const row = offered.get(candidate)
        if (!row) return reply([])
        const { block, start, quote } = row
        const previous = source.blocks[block - 1]?.text
        const end = start + quote.length
        const before = start ? offer(block, Math.max(0, start - width + overlap)) : offer(block - 1, Math.max(0, (previous?.length ?? 0) - width))
        const after = end < source.blocks[block].text.length ? offer(block, Math.max(start + 1, end - overlap)) : offer(block + 1, 0)
        return reply([...before, ...after])
      },
    }),
  ]
}
