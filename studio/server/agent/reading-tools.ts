import { obj, str } from '@earendil-works/pi-schema'
import { join } from 'node:path'
import { defineTool, type AgentToolResult } from '@earendil-works/pi-coding-agent'
import type { Citation, ReadingBundle } from '../../shared/types.js'
import { EvidenceIndex } from '../retrieval/index.js'
import { digest } from '../commission/store.js'

const querySchema = obj({ query: str({ minLength: 1, maxLength: 160 }) })
const addressSchema = obj({
  chapterId: str({ minLength: 1, maxLength: 256 }),
  blockId: str({ minLength: 1, maxLength: 256 }),
})
const result = (value: unknown): AgentToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], details: undefined,
})
const snippet = (text: string, index = 0, size = 650) => {
  const start = Math.max(0, index - Math.floor(size / 4))
  const end = Math.min(start + size, text.length)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export function readingTools(bundle: ReadingBundle, directory?: string) {
  const { group } = bundle
  const sources = new Map(bundle.sources.map(source => [source.id, source]))
  const anchored = new Map<string, Citation>()
  const offered = new Set<string>()
  const searchRoot = directory && (/^[a-f0-9-]{36}$/i.test(group.id)
    ? join(directory, 'materials', group.id, 'index')
    : join(directory, 'library-index', digest(group.id).slice(0, 24)))
  async function retrieve<T>(layer: 'concepts' | 'reader' | 'source', query: string, rows: T[],
    describe: (row: T) => string, signal?: AbortSignal) {
    if (!rows.length) return []
    const index = new EvidenceIndex(searchRoot, { id: group.id, blocks: rows.map(row => ({ text: describe(row) })) }, layer)
    const hits = await index.searchHits(query, 6, signal)
    return hits.map(hit => ({ row: rows[hit.index], offset: hit.match?.from }))
  }
  for (const citation of Object.values(group.citations)) {
    const source = sources.get(citation.sourceId)
    const block = source?.blocks[citation.block]
    if (citation.quote && source?.bookId === citation.bookId && block && Number.isInteger(citation.offset) &&
      citation.offset >= 0 && block.text.startsWith(citation.quote, citation.offset)) anchored.set(citation.id, citation)
  }

  function refs(ids: string[]) {
    return ids.slice(0, 8).flatMap(id => {
      const citation = anchored.get(id)
      if (!citation) return []
      offered.add(id)
      return [{ citationId: id, label: citation.label, quote: snippet(citation.quote) }]
    })
  }

  // Offer related passages independently of any claims in the generated answer.
  function crossBookSources(question: string) {
    if (!/(查证|回查|核对|原句|出处|引文)/u.test(question) || /不要|不必|不用|无需|禁止/u.test(question)) return []
    const titles = [...question.matchAll(/《([^》]+)》/gu)].map(match => match[1])
    const books = titles.length ? group.books.filter(book => titles.includes(book.title))
      : group.books.length === 2 && /两本|双书|两书|双边/u.test(question) ? group.books : []
    if (books.length < 2 || books.length > 8 || new Set(books.map(book => book.title)).size !== books.length) return []
    const topic = question.replace(/《[^》]+》|原著|原句|出处|查证|回查|引文/gu, ' ')
    const terms = new Set([...topic.matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].map(match => match[1]))
    const score = (text: string) => [...terms].reduce((n, term) => n + Number(text.includes(term)), 0)
    const weights = new Map<string, number>()
    for (const concept of group.concepts) {
      const weight = score([concept.title, ...concept.aliases, concept.definition].join(' '))
      for (const id of concept.citations) weights.set(id, Math.max(weights.get(id) ?? 0, weight))
    }
    return books.flatMap(book => {
      let best: Citation | undefined
      let highest = 0
      for (const cite of anchored.values()) {
        if (cite.bookId !== book.id) continue
        const relevance = 2 * score(cite.quote) + (weights.get(cite.id) ?? 0)
        if (relevance > highest) { highest = relevance; best = cite }
      }
      return best ? [best] : []
    })
  }

  const concepts = defineTool({
    name: 'find_concept', label: '正在查找概念', parameters: querySchema,
    description: '在当前书组按术语、别名、概念 ID 或定义中的关键词查找概念及已核验出处。',
    async execute(_id, { query }, signal) {
      signal?.throwIfAborted()
      const term = query.trim().toLowerCase()
      if (!term) return result([])
      const matches = group.concepts.flatMap(concept => {
        const names = [concept.id, concept.title, ...concept.aliases].map(value => value.toLowerCase())
        const score = names.includes(term) ? 3 : names.some(value => value.includes(term)) ? 2 :
          Number(concept.definition.toLowerCase().includes(term))
        return score ? [{ score, concept }] : []
      }).sort((a, b) => b.score - a.score)
      if (!matches.length) {
        const related = await retrieve('concepts', term, group.concepts,
          concept => [concept.title, ...concept.aliases, concept.definition, concept.example, concept.distinction].filter(Boolean).join(' '), signal)
        for (const { row: concept } of related) matches.push({ score: 0, concept })
      }
      return result(matches.slice(0, 4).map(({ concept }) => ({
        id: concept.id, title: concept.title, bookId: concept.bookId,
        definition: snippet(concept.definition), example: concept.example && snippet(concept.example),
        distinction: concept.distinction && snippet(concept.distinction), references: refs(concept.citations),
      })))
    },
  })

  const originals = defineTool({
    name: 'find_source', label: '正在核查原文', parameters: querySchema,
    description: '用已核验的 citationId 查看当前书组的原文字句和同段上下文，或按词句搜索当前书组中已有出处的引文。',
    async execute(_id, { query }, signal) {
      signal?.throwIfAborted()
      const term = query.trim()
      if (!term) return result([])
      const lower = term.toLowerCase()
      let matches = anchored.has(term) ? [term] : [...anchored.values()]
        .filter(citation => citation.quote.toLowerCase().includes(lower) || citation.label.toLowerCase().includes(lower))
        .slice(0, 4).map(citation => citation.id)
      if (!matches.length) {
        const related = await retrieve('source', term, [...anchored.values()], cite => {
          const block = sources.get(cite.sourceId)!.blocks[cite.block]
          return cite.label + ' ' + snippet(block.text, cite.offset, 420)
        }, signal)
        matches = related.map(({ row: cite }) => cite.id).slice(0, 4)
      }
      return result(refs(matches).map(reference => {
        const citation = anchored.get(reference.citationId)!
        const source = sources.get(citation.sourceId)!
        return {
          ...reference, bookId: citation.bookId, sourceId: source.id, block: citation.block, offset: citation.offset,
          context: snippet(source.blocks[citation.block].text, citation.offset, 900),
        }
      }))
    },
  })

  const search = defineTool({
    name: 'search_reader', label: '正在搜索读本', parameters: querySchema,
    description: '用关键词搜索当前书组的读本。返回匹配文本、章节和段落 ID，以及该段已有的核验出处。',
    async execute(_id, { query }, signal) {
      const term = query.trim().toLowerCase()
      if (!term) return result([])
      const hits = []
      for (const chapter of group.chapters) {
        signal?.throwIfAborted()
        for (const block of chapter.blocks) {
          const pos = block.text.toLowerCase().indexOf(term)
          if (pos < 0) continue
          hits.push({
            chapterId: chapter.id, chapterTitle: chapter.title, blockId: block.id,
            text: snippet(block.text, pos), references: refs(block.citations),
          })
          if (hits.length === 6) return result(hits)
        }
      }
      if (hits.length) return result(hits)
      const paragraphs = group.chapters.flatMap(chapter => chapter.blocks.map(block => ({ chapter, block })))
      const related = await retrieve('reader', term, paragraphs, row => row.chapter.title + ' ' + row.block.text, signal)
      return result(related.map(({ row: { chapter, block }, offset }) => ({
        chapterId: chapter.id, chapterTitle: chapter.title, blockId: block.id,
        text: snippet(block.text, Math.max(0, (offset ?? 0) - chapter.title.length - 1)),
        references: refs(block.citations),
      })))
    },
  })

  const paragraph = defineTool({
    name: 'read_paragraph', label: '正在查阅读本段落', parameters: addressSchema,
    description: '通过当前书组的 chapterId 和 blockId 查阅读本段落，返回正文和可跳转的核验出处。',
    async execute(_id, { chapterId, blockId }, signal) {
      signal?.throwIfAborted()
      const chapter = group.chapters.find(item => item.id === chapterId)
      const block = chapter?.blocks.find(item => item.id === blockId)
      if (!chapter || !block) return result([])
      return result({
        chapterId, chapterTitle: chapter.title, blockId,
        text: snippet(block.text, 0, 2400), references: refs(block.citations),
      })
    },
  })

  const tools = group.format === 'report' ? [originals, search, paragraph] : [concepts, originals, search, paragraph]
  return { tools, refs, offered, crossBookSources }
}
