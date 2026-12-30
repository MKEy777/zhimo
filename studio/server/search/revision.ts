import { z } from 'zod'
import type { NoteSearchRow } from '../../shared/location.js'
import type { ReadingBundle, SourceDocument } from '../../shared/types.js'
import type { ResearchKind } from '../../shared/archive.js'
import type { SearchFacets, SearchFilters, SearchScope } from '../../shared/search.js'
import type { NormalizedOptions } from './normalize.js'
import { projectResearch, researchEnabled } from './research.js'

const RESEARCH_KINDS = new Set<ResearchKind>(['book', 'concept', 'topic', 'overview'])

const FNV_OFFSET_1 = 0x811c9dc5 | 0
const FNV_OFFSET_2 = 0x9e3779b9 | 0

class Hasher64 {
  private h1 = FNV_OFFSET_1
  private h2 = FNV_OFFSET_2

  addInt(value: number) {
    this.h1 = Math.imul(this.h1 ^ (value | 0), 0x01000193)
    this.h2 = Math.imul(this.h2 ^ ((value * 2654435761) | 0), 0x85ebca6b)
  }

  addString(value: string) {
    const n = value.length
    this.addInt(n)
    let h1 = this.h1
    let h2 = this.h2
    for (let i = 0; i < n; i++) {
      const c = value.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
    }
    this.h1 = h1
    this.h2 = h2
  }

  hex(): string {
    return (this.h1 >>> 0).toString(16).padStart(8, '0') + (this.h2 >>> 0).toString(16).padStart(8, '0')
  }
}

export function computeSourceRevision(sources: SourceDocument[]): string {
  const hasher = new Hasher64()
  hasher.addInt(sources.length)
  for (const source of sources) {
    hasher.addString(source.id)
    hasher.addString(source.bookId)
    hasher.addString(source.title)
    hasher.addInt(source.blocks.length)
    for (const block of source.blocks) {
      hasher.addString(block.text)
      if (block.label) hasher.addString(block.label)
      if (block.page !== undefined) hasher.addInt(block.page)
      hasher.addInt(block.ocr ? 1 : 0)
    }
  }
  return hasher.hex()
}

export function computeDynamicRevision(bundle: ReadingBundle, notes: NoteSearchRow[]): string {
  const hasher = new Hasher64()
  const { group } = bundle
  hasher.addString(group.id)
  hasher.addString(group.title)
  hasher.addString(group.format ?? '')

  hasher.addInt(group.books.length)
  for (const book of group.books) {
    hasher.addString(book.id)
    hasher.addString(book.title)
    hasher.addString(book.author)
  }

  hasher.addInt(group.chapters.length)
  for (const chapter of group.chapters) {
    hasher.addString(chapter.id)
    hasher.addString(chapter.title)
    hasher.addInt(chapter.blocks.length)
    for (const block of chapter.blocks) {
      hasher.addString(block.id)
      hasher.addString(block.kind)
      hasher.addString(block.text)
      hasher.addInt(block.edited ? 1 : 0)
    }
  }

  hasher.addInt(group.concepts.length)
  for (const concept of group.concepts) {
    hasher.addString(concept.id)
    hasher.addString(concept.bookId)
    hasher.addString(concept.title)
    hasher.addString(concept.definition)
    if (concept.example) hasher.addString(concept.example)
    if (concept.distinction) hasher.addString(concept.distinction)
    hasher.addInt(concept.aliases.length)
    for (const alias of concept.aliases) hasher.addString(alias)
  }

  hasher.addInt(notes.length)
  for (const note of notes) {
    hasher.addString(note.id)
    hasher.addInt(note.revision)
    hasher.addString(note.body)
    hasher.addString(note.excerpt)
    hasher.addInt(note.tags.length)
    for (const tag of note.tags) hasher.addString(tag)
  }

  const archive = bundle.researchArchive
  if (researchEnabled(group.hasResearch, archive)) {
    hasher.addInt(1)
    const docs = projectResearch(archive)
    hasher.addInt(docs.length)
    for (const doc of docs) {
      hasher.addString(doc.id)
      hasher.addString(doc.kind)
      hasher.addString(doc.title)
      hasher.addInt(doc.bookIds.length)
      for (const id of doc.bookIds) hasher.addString(id)
      hasher.addInt(doc.related.length)
      for (const id of doc.related) hasher.addString(id)
      hasher.addInt(doc.fields.length)
      for (const field of doc.fields) {
        hasher.addString(field.field)
        hasher.addString(field.label)
        hasher.addString(field.text)
      }
    }
  }

  return hasher.hex()
}

export function computeContentRevision(sourceRevision: string, dynamicRevision: string): string {
  return `${sourceRevision}:${dynamicRevision}`
}

export function buildFacets(bundle: ReadingBundle, notes: NoteSearchRow[]): SearchFacets {
  const tagSet = new Set<string>()
  for (const note of notes) {
    for (const raw of note.tags) {
      const tag = raw.trim()
      if (tag) tagSet.add(tag)
    }
  }
  const tags = Array.from(tagSet).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  return {
    books: bundle.group.books.map(book => ({ id: book.id, title: book.title, author: book.author })),
    sources: bundle.sources.map(source => ({
      id: source.id,
      title: source.title,
      bookId: source.bookId,
      blockCount: source.blocks.length,
    })),
    chapters: bundle.group.chapters.map(chapter => ({ id: chapter.id, title: chapter.title })),
    tags,
    hasConcepts: bundle.group.format !== 'report' && bundle.group.concepts.length > 0,
    noteCount: notes.length,
    hasResearch: researchEnabled(bundle.group.hasResearch, bundle.researchArchive),
    researchEntries: researchEnabled(bundle.group.hasResearch, bundle.researchArchive)
      ? bundle.researchArchive.entries.map(entry => ({
          id: entry.id,
          title: entry.title,
          kind: entry.kind,
          bookIds: [...entry.bookIds],
        }))
      : [],
  }
}

export function cleanFilters(filters?: SearchFilters): SearchFilters {
  const out: SearchFilters = {}
  if (filters?.bookId?.trim()) out.bookId = filters.bookId.trim()
  if (filters?.sourceId?.trim()) out.sourceId = filters.sourceId.trim()
  if (filters?.chapterId?.trim()) out.chapterId = filters.chapterId.trim()
  if (filters?.tag?.trim()) out.tag = filters.tag.trim()
  if (filters?.researchKind && RESEARCH_KINDS.has(filters.researchKind)) out.researchKind = filters.researchKind
  if (filters?.relation?.trim()) out.relation = filters.relation.trim()
  return out
}

const cursorSchema = z.object({
  v: z.literal(1),
  g: z.string().min(1),
  q: z.string().min(1),
  s: z.enum(['all', 'reader', 'source', 'concept', 'note', 'research']),
  f: z.object({
    bookId: z.string().optional(),
    sourceId: z.string().optional(),
    chapterId: z.string().optional(),
    tag: z.string().optional(),
    researchKind: z.enum(['book', 'concept', 'topic', 'overview']).optional(),
    relation: z.string().optional(),
  }),
  o: z.object({
    ignoreCase: z.boolean(),
    zhVariant: z.boolean(),
  }),
  r: z.string().min(1),
  off: z.number().int().nonnegative(),
})

export type CursorPayload = z.infer<typeof cursorSchema>

export function encodeCursor(payload: Omit<CursorPayload, 'v'>): string {
  const full: CursorPayload = { v: 1, ...payload }
  return Buffer.from(JSON.stringify(full), 'utf8').toString('base64url')
}

export type CursorValidationResult =
  | { ok: true; offset: number }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'stale' }

export function validateCursor(
  cursor: string,
  expected: {
    groupId: string
    query: string
    scope: SearchScope
    filters: SearchFilters
    options: NormalizedOptions
    revision: string
  },
): CursorValidationResult {
  let parsedJson: unknown
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    parsedJson = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'invalid' }
  }

  const parsed = cursorSchema.safeParse(parsedJson)
  if (!parsed.success) return { ok: false, reason: 'invalid' }

  const data = parsed.data
  const sameFilters =
    (data.f.bookId ?? undefined) === expected.filters.bookId &&
    (data.f.sourceId ?? undefined) === expected.filters.sourceId &&
    (data.f.chapterId ?? undefined) === expected.filters.chapterId &&
    (data.f.tag ?? undefined) === expected.filters.tag &&
    (data.f.researchKind ?? undefined) === expected.filters.researchKind &&
    (data.f.relation ?? undefined) === expected.filters.relation

  if (
    data.g !== expected.groupId ||
    data.q !== expected.query ||
    data.s !== expected.scope ||
    !sameFilters ||
    data.o.ignoreCase !== expected.options.ignoreCase ||
    data.o.zhVariant !== expected.options.zhVariant
  ) {
    return { ok: false, reason: 'invalid' }
  }

  if (data.r !== expected.revision) {
    return { ok: false, reason: 'stale' }
  }

  return { ok: true, offset: data.off }
}
