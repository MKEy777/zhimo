import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ReadingBundle } from '../../shared/types.js'
import { validateArchive } from './archive.js'

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_:-]*$/)
const nonempty = z.string().min(1)
const offset = z.number().int().nonnegative()
const book = z.object({ id, title: nonempty, author: nonempty })
const citation = z.object({
  id, bookId: id, label: nonempty, quote: nonempty, sourceId: id, block: offset, offset,
})
const concept = z.object({
  id, title: nonempty, aliases: z.array(nonempty), bookId: id, definition: nonempty,
  example: nonempty.optional(), distinction: nonempty.optional(),
  citations: z.array(id), links: z.array(z.object({ to: id, type: nonempty })),
})
const block = z.object({
  id, kind: z.enum(['p', 'h2', 'h3', 'quote', 'list', 'table']), text: nonempty,
  markdown: nonempty.optional(), terms: z.array(z.object({
    from: offset, to: offset, ids: z.array(id).min(1),
  })), citations: z.array(id), annotated: z.boolean().optional(),
})
const bundle = z.object({
  group: z.object({
    id, title: nonempty, description: z.string(), sample: z.literal(false), books: z.array(book).min(1),
    chapters: z.array(z.object({ id, title: nonempty, blocks: z.array(block).min(1) })).min(1),
    concepts: z.array(concept), citations: z.record(id, citation),
  }),
  sources: z.array(z.object({
    id, bookId: id, title: nonempty,
    blocks: z.array(z.object({ text: nonempty, label: nonempty.optional() })).min(1),
  })).min(1),
})

function requireInvariant(valid: unknown, explanation: string): asserts valid {
  if (!valid) throw new Error('书组数据：' + explanation)
}

function index<T extends { id: string }>(items: T[], name: string) {
  const result = new Map(items.map(item => [item.id, item]))
  requireInvariant(result.size === items.length, name + '编号重复')
  return result
}

export function validateReferences({ group, sources, researchArchive }: ReadingBundle) {
  validateArchive(group, researchArchive)
  const books = index(group.books, '书目')
  const originals = index(sources, '原著')
  const terms = index(group.concepts, '词义')
  const chapters = index(group.chapters, '篇章')
  for (const source of sources) {
    requireInvariant(books.has(source.bookId), '原著缺少书目 ' + source.id)
  }
  const citations = new Map(Object.entries(group.citations))
  for (const [key, item] of citations) {
    const source = originals.get(item.sourceId)
    const text = source?.blocks[item.block]?.text
    requireInvariant(key === item.id && source?.bookId === item.bookId &&
      Number.isSafeInteger(item.block) && item.block >= 0 &&
      Number.isSafeInteger(item.offset) && item.offset >= 0 && item.quote.trim() &&
      text?.startsWith(item.quote, item.offset), '引文无法定位 ' + key)
  }
  for (const term of terms.values()) {
    requireInvariant(books.has(term.bookId), '词义缺少书目 ' + term.id)
    for (const link of term.links) {
      const target = terms.get(link.to)
      requireInvariant(link.to !== term.id && target, '词义关系无法定位 ' + term.id)
      // Older libraries have plain edges. New reader edges must let the
      // reader inspect each side, even when the two authors share a term.
      if (link.citations !== undefined || group.format === 'reader') {
        const refs = (link.citations ?? []).map(id => citations.get(id)?.bookId)
        requireInvariant(refs.includes(term.bookId) && refs.includes(target.bookId) &&
          refs.every(id => id === term.bookId || id === target.bookId), '词义关系的两侧出处无法定位 ' + term.id)
      }
    }
    for (const key of term.citations) {
      requireInvariant(citations.get(key)?.bookId === term.bookId, '词义引文无法定位 ' + term.id)
    }
  }
  for (const chapter of group.chapters) {
    const blocks = index(chapter.blocks, '段落')
    const topics = group.topics?.filter(topic => chapter.id === topic.chapterId)
    if (topics?.length) {
      const sections = new Map<string, string>()
      let heading = ''
      for (const block of chapter.blocks) {
        if (block.kind === 'h3') heading = block.id
        else if ((block.kind === 'p' || block.kind === 'list') && block.citations.length) sections.set(block.id, heading)
      }
      for (const topic of topics) {
        requireInvariant(blocks.get(topic.headingId)?.kind === 'h3' &&
          new Set(topic.argumentIds).size === topic.argumentIds.length &&
          topic.argumentIds.every(id => sections.get(id) === topic.headingId), '研究要点无法定位到正文 ' + topic.headingId)
      }
    }
    for (const block of chapter.blocks) {
      let end = 0
      for (const term of block.terms) {
        requireInvariant(Number.isSafeInteger(term.from) && Number.isSafeInteger(term.to) && term.ids.length &&
          term.from >= end && term.to > term.from && term.to <= block.text.length &&
          term.ids.every(key => {
            const candidate = terms.get(key)
            return candidate && [candidate.title, ...candidate.aliases].some(name =>
              name.toLowerCase() === block.text.slice(term.from, term.to).toLowerCase())
          }) && new Set(term.ids).size === term.ids.length, '词义标注无法定位 ' + block.id)
        end = term.to
      }
      for (const key of block.citations) {
        requireInvariant(citations.has(key), '段落引文无法定位 ' + block.id)
      }
    }
  }
  requireInvariant(group.topics?.every(topic => chapters.has(topic.chapterId)) ?? true, '研究要点缺少对应篇章')
}

export async function loadLegacy(dataDir: string): Promise<ReadingBundle[]> {
  let json: string
  try {
    json = await readFile(join(dataDir, 'legacy.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const parsed = z.array(bundle).safeParse(JSON.parse(json))
  if (!parsed.success) {
    const field = parsed.error.issues[0].path.join('.')
    throw new Error('legacy.json 数据格式无效' + (field ? '（' + field + '）' : ''))
  }
  index(parsed.data.map(({ group }) => group), '书组')
  for (const item of parsed.data) validateReferences(item)
  return parsed.data
}
