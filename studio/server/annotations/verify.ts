import { createHash } from 'node:crypto'
import { validRange, type NoteTarget, type ReaderMark } from '../../shared/location.js'
import type { Paragraph, ReadingBundle } from '../../shared/types.js'
import {
  safeSliceText,
  type AnchorStatus,
  type AnnotationAnchorView,
  type AnnotationRecord,
} from '../../shared/annotations.js'

export class AnnotationProblem extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: 'CONFLICT',
    readonly current?: AnnotationRecord,
  ) {
    super(message)
    this.name = 'AnnotationProblem'
  }
}

export interface StoredAnchorRow {
  group_id: string
  annotation_id: string
  seq: number
  target_kind: 'reader' | 'source' | 'concept' | 'block'
  book_id: string
  chapter_id: string
  block_id: string
  source_id: string
  source_block: number | null
  concept_id: string
  start_offset: number | null
  end_offset: number | null
  excerpt: string
  content_hash: string
  status: 'attached' | 'stale' | 'detached'
  at_end?: number
  binding_id?: string
}

export interface PreparedAnchor {
  targetKind: 'reader' | 'source' | 'concept' | 'block'
  bookId: string
  chapterId: string
  blockId: string
  sourceId: string
  sourceBlock: number | null
  conceptId: string
  startOffset: number | null
  endOffset: number | null
  excerpt: string
  contentHash: string
  atEnd?: boolean
}

export function targetKey(target: NoteTarget): string {
  if (target.kind === 'reader') {
    return JSON.stringify([target.kind, target.chapterId, target.blockId, target.from, target.to, target.text])
  }
  if (target.kind === 'source') {
    return JSON.stringify([target.kind, target.sourceId, target.block, target.from, target.to, target.text])
  }
  if (target.kind === 'block') {
    return JSON.stringify([target.kind, target.chapterId, target.blockId])
  }
  return `concept:${target.conceptId}`
}

export function digestText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function blockDigest(block: Paragraph): string {
  return block.markdown ? digestText(`${block.text}\0${block.markdown}`) : digestText(block.text)
}

function inferBlockBookIds(bundle: ReadingBundle, block: Paragraph): string[] {
  const found = new Set<string>()
  for (const citeId of block.citations) {
    const cite = bundle.group.citations[citeId]
    if (cite?.bookId) found.add(cite.bookId)
  }
  const conceptsById = new Map(bundle.group.concepts.map(c => [c.id, c]))
  for (const term of block.terms) {
    for (const cid of term.ids) {
      const concept = conceptsById.get(cid)
      if (concept?.bookId) found.add(concept.bookId)
    }
  }
  if (!found.size && bundle.group.books.length === 1) {
    found.add(bundle.group.books[0].id)
  }
  return [...found]
}

export function validateAndBuildAnchor(bundle: ReadingBundle, target: NoteTarget): PreparedAnchor {
  const { group, sources } = bundle

  if (target.kind === 'reader') {
    const chapter = group.chapters.find(ch => ch.id === target.chapterId)
    const block = chapter?.blocks.find(b => b.id === target.blockId)
    if (!chapter || !block) {
      throw new AnnotationProblem(404, '当前书组中找不到该正文段落。')
    }
    if (!target.text.trim() || !validRange(block.text, target.from, target.to, target.text)) {
      throw new AnnotationProblem(422, '所选正文与当前段落内容不符，请重新选择。')
    }
    const bookIds = inferBlockBookIds(bundle, block)
    return {
      targetKind: 'reader',
      bookId: bookIds.length === 1 ? bookIds[0] : '',
      chapterId: chapter.id,
      blockId: block.id,
      sourceId: '',
      sourceBlock: null,
      conceptId: '',
      startOffset: target.from,
      endOffset: target.to,
      excerpt: target.text,
      contentHash: digestText(block.text),
    }
  }

  if (target.kind === 'source') {
    const source = sources.find(doc => doc.id === target.sourceId)
    if (!source) {
      throw new AnnotationProblem(404, '当前书组中找不到该原著文件。')
    }
    if (!Number.isSafeInteger(target.block) || target.block < 0 || target.block >= source.blocks.length) {
      throw new AnnotationProblem(404, '原著段落位置超出范围。')
    }
    const sourceBlock = source.blocks[target.block]
    if (!target.text.trim() || !validRange(sourceBlock.text, target.from, target.to, target.text)) {
      throw new AnnotationProblem(422, '所选原句与原著内容不符，请重新选择。')
    }
    return {
      targetKind: 'source',
      bookId: source.bookId,
      chapterId: '',
      blockId: '',
      sourceId: source.id,
      sourceBlock: target.block,
      conceptId: '',
      startOffset: target.from,
      endOffset: target.to,
      excerpt: target.text,
      contentHash: digestText(sourceBlock.text),
    }
  }

  if (target.kind === 'block') {
    const chapter = group.chapters.find(ch => ch.id === target.chapterId)
    const block = chapter?.blocks.find(b => b.id === target.blockId)
    if (!chapter || !block) {
      throw new AnnotationProblem(404, '当前书组中找不到该正文段落。')
    }
    const rawExcerpt = (block.text || block.markdown || '').trim()
    const excerpt = safeSliceText(rawExcerpt || chapter.title, 240)
    const bookIds = inferBlockBookIds(bundle, block)
    return {
      targetKind: 'block',
      bookId: bookIds.length === 1 ? bookIds[0] : '',
      chapterId: chapter.id,
      blockId: block.id,
      sourceId: '',
      sourceBlock: null,
      conceptId: '',
      startOffset: null,
      endOffset: null,
      excerpt,
      contentHash: blockDigest(block),
    }
  }

  const concept = group.concepts.find(item => item.id === target.conceptId)
  if (!concept) {
    throw new AnnotationProblem(404, '当前书组中找不到该概念词条。')
  }
  return {
    targetKind: 'concept',
    bookId: concept.bookId,
    chapterId: '',
    blockId: '',
    sourceId: '',
    sourceBlock: null,
    conceptId: concept.id,
    startOffset: null,
    endOffset: null,
    excerpt: concept.title,
    contentHash: digestText(`${concept.id}\0${concept.title}\0${concept.definition}`),
  }
}

export function isAnchorLiveVerified(bundle: ReadingBundle, row: StoredAnchorRow): boolean {
  if (row.status !== 'attached') return false
  const { group, sources } = bundle

  if (row.target_kind === 'reader') {
    if (row.start_offset === null || row.end_offset === null) return false
    const chapter = group.chapters.find(ch => ch.id === row.chapter_id)
    const block = chapter?.blocks.find(b => b.id === row.block_id)
    if (!block) return false
    return (
      digestText(block.text) === row.content_hash &&
      validRange(block.text, row.start_offset, row.end_offset, row.excerpt)
    )
  }

  if (row.target_kind === 'source') {
    if (row.source_block === null || row.start_offset === null || row.end_offset === null) return false
    const source = sources.find(doc => doc.id === row.source_id)
    const sourceBlock = source?.blocks[row.source_block]
    if (!sourceBlock) return false
    return (
      digestText(sourceBlock.text) === row.content_hash &&
      validRange(sourceBlock.text, row.start_offset, row.end_offset, row.excerpt)
    )
  }

  if (row.target_kind === 'block') {
    const chapter = group.chapters.find(ch => ch.id === row.chapter_id)
    const block = chapter?.blocks.find(b => b.id === row.block_id)
    if (!block) return false
    return blockDigest(block) === row.content_hash
  }

  const concept = group.concepts.find(item => item.id === row.concept_id)
  if (!concept) return false
  return digestText(`${concept.id}\0${concept.title}\0${concept.definition}`) === row.content_hash
}

export function buildAnchorView(bundle: ReadingBundle, row: StoredAnchorRow): AnnotationAnchorView {
  const { group, sources } = bundle
  const booksById = new Map(group.books.map(b => [b.id, b]))

  const status: AnchorStatus =
    row.status === 'detached'
      ? 'detached'
      : row.status === 'stale'
        ? 'stale'
        : isAnchorLiveVerified(bundle, row)
          ? 'verified'
          : 'stale'

  if (row.target_kind === 'reader') {
    const chapter = group.chapters.find(ch => ch.id === row.chapter_id)
    const block = chapter?.blocks.find(b => b.id === row.block_id)
    const inferred = block ? inferBlockBookIds(bundle, block) : []
    const bookIds = Array.from(new Set([...(row.book_id ? [row.book_id] : []), ...inferred]))
    const primaryBook = bookIds.length === 1 ? booksById.get(bookIds[0]) : undefined
    const chapterTitle = chapter?.title
    const locationLabel = chapterTitle ? `读本 · ${chapterTitle}` : '读本正文'
    return {
      target: {
        kind: 'reader',
        chapterId: row.chapter_id,
        blockId: row.block_id,
        from: row.start_offset ?? 0,
        to: row.end_offset ?? 0,
        text: row.excerpt,
      },
      excerpt: row.excerpt,
      contentHash: row.content_hash,
      status,
      bookId: primaryBook?.id || row.book_id,
      bookIds,
      locationLabel,
      chapterTitle,
      bookTitle: primaryBook?.title,
      author: primaryBook?.author,
    }
  }

  if (row.target_kind === 'source') {
    const source = sources.find(doc => doc.id === row.source_id)
    const sourceBlock = row.source_block !== null ? source?.blocks[row.source_block] : undefined
    const bookId = source?.bookId || row.book_id
    const book = booksById.get(bookId)
    const parts: string[] = []
    if (book) parts.push(`《${book.title}》`)
    if (source?.title && source.title !== book?.title) parts.push(source.title)
    if (sourceBlock?.label) parts.push(sourceBlock.label)
    else if (sourceBlock?.page !== undefined) parts.push(`第 ${sourceBlock.page} 页`)
    const locationLabel = parts.length ? parts.join(' · ') : '原著摘录'
    return {
      target: {
        kind: 'source',
        sourceId: row.source_id,
        block: row.source_block ?? 0,
        from: row.start_offset ?? 0,
        to: row.end_offset ?? 0,
        text: row.excerpt,
      },
      excerpt: row.excerpt,
      contentHash: row.content_hash,
      status,
      bookId,
      bookIds: bookId ? [bookId] : [],
      locationLabel,
      bookTitle: book?.title,
      author: book?.author,
      sourceTitle: source?.title,
      sourceLabel: sourceBlock?.label,
      page: sourceBlock?.page,
    }
  }

  if (row.target_kind === 'block') {
    const chapter = group.chapters.find(ch => ch.id === row.chapter_id)
    const block = chapter?.blocks.find(b => b.id === row.block_id)
    const inferred = block ? inferBlockBookIds(bundle, block) : []
    const bookIds = Array.from(new Set([...(row.book_id ? [row.book_id] : []), ...inferred]))
    const primaryBook = bookIds.length === 1 ? booksById.get(bookIds[0]) : undefined
    const chapterTitle = chapter?.title
    const atEnd = Number(row.at_end ?? 0) === 1
    const locationLabel = atEnd
      ? chapterTitle
        ? `段尾 · ${chapterTitle}`
        : '读本段尾'
      : chapterTitle
        ? `整段 · ${chapterTitle}`
        : '读本段落'
    return {
      ...(atEnd ? { atEnd: true } : {}),
      target: {
        kind: 'block',
        chapterId: row.chapter_id,
        blockId: row.block_id,
      },
      excerpt: row.excerpt,
      contentHash: row.content_hash,
      status,
      bookId: primaryBook?.id || row.book_id,
      bookIds,
      locationLabel,
      chapterTitle,
      bookTitle: primaryBook?.title,
      author: primaryBook?.author,
    }
  }

  const concept = group.concepts.find(item => item.id === row.concept_id)
  const bookId = concept?.bookId || row.book_id
  const book = booksById.get(bookId)
  const conceptTitle = concept?.title || row.excerpt
  const locationLabel = book ? `《${book.title}》 · 概念「${conceptTitle}」` : `概念「${conceptTitle}」`
  return {
    target: {
      kind: 'concept',
      conceptId: row.concept_id,
    },
    excerpt: row.excerpt,
    contentHash: row.content_hash,
    status,
    bookId,
    bookIds: bookId ? [bookId] : [],
    locationLabel,
    bookTitle: book?.title,
    author: book?.author,
    conceptTitle,
  }
}

export interface BundleOrderIndex {
  chapterIndex: Map<string, number>
  blockIndex: Map<string, number>
  sourceIndex: Map<string, number>
  conceptIndex: Map<string, number>
}

export function createOrderIndex(bundle: ReadingBundle): BundleOrderIndex {
  const chapterIndex = new Map<string, number>()
  const blockIndex = new Map<string, number>()
  bundle.group.chapters.forEach((chapter, cIdx) => {
    chapterIndex.set(chapter.id, cIdx)
    chapter.blocks.forEach((block, bIdx) => {
      blockIndex.set(`${chapter.id}\0${block.id}`, bIdx)
    })
  })
  const sourceIndex = new Map<string, number>()
  bundle.sources.forEach((source, sIdx) => {
    sourceIndex.set(source.id, sIdx)
  })
  const conceptIndex = new Map<string, number>()
  bundle.group.concepts.forEach((concept, idx) => {
    conceptIndex.set(concept.id, idx)
  })
  return { chapterIndex, blockIndex, sourceIndex, conceptIndex }
}

export function anchorOrderTuple(
  index: BundleOrderIndex,
  anchor: AnnotationAnchorView,
): [number, number, number, number] {
  const t = anchor.target
  if (t.kind === 'reader' || t.kind === 'block') {
    const c = index.chapterIndex.get(t.chapterId)
    const b = index.blockIndex.get(`${t.chapterId}\0${t.blockId}`)
    if (c === undefined || b === undefined) return [3, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0]
    const pos = t.kind === 'reader' ? t.from : anchor.atEnd ? Number.MAX_SAFE_INTEGER : -1
    return [0, c, b, pos]
  }
  if (t.kind === 'source') {
    const s = index.sourceIndex.get(t.sourceId)
    if (s === undefined) return [3, Number.MAX_SAFE_INTEGER, t.block, t.from]
    return [1, s, t.block, t.from]
  }
  const ci = index.conceptIndex.get(t.conceptId)
  if (ci === undefined) return [3, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0]
  return [2, ci, 0, 0]
}

function compareTuples(a: [number, number, number, number], b: [number, number, number, number]): number {
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

export function readingOrderTuple(index: BundleOrderIndex, record: AnnotationRecord): [number, number, number, number] {
  const list = record.anchors?.length ? record.anchors : record.anchor ? [record.anchor] : []
  if (!list.length) return [4, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
  let best = anchorOrderTuple(index, list[0])
  for (let i = 1; i < list.length; i++) {
    const candidate = anchorOrderTuple(index, list[i])
    if (compareTuples(candidate, best) < 0) best = candidate
  }
  return best
}

export function compareReadingOrder(index: BundleOrderIndex, a: AnnotationRecord, b: AnnotationRecord): number {
  const cmp = compareTuples(readingOrderTuple(index, a), readingOrderTuple(index, b))
  if (cmp !== 0) return cmp
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

export function buildReaderMarks(records: AnnotationRecord[], bundle: ReadingBundle): ReaderMark[] {
  const index = createOrderIndex(bundle)
  const blockLengths = new Map<string, number>()
  for (const chapter of bundle.group.chapters) {
    for (const block of chapter.blocks) {
      blockLengths.set(`${chapter.id}\0${block.id}`, block.text.length)
    }
  }

  const seenAtEnd = new Set<string>()
  const collected: { mark: ReaderMark; chapterIdx: number; blockIdx: number; createdAt: number }[] = []

  for (const item of records) {
    if (item.private || item.deletedAt !== null) continue
    const anchors = item.anchors?.length ? item.anchors : item.anchor ? [item.anchor] : []
    for (const anchor of anchors) {
      if (anchor.status !== 'verified') continue
      if (anchor.target.kind === 'reader') {
        const chapterIdx = index.chapterIndex.get(anchor.target.chapterId)
        const blockIdx = index.blockIndex.get(`${anchor.target.chapterId}\0${anchor.target.blockId}`)
        if (chapterIdx === undefined || blockIdx === undefined) continue
        collected.push({
          mark: {
            id: item.id,
            chapterId: anchor.target.chapterId,
            blockId: anchor.target.blockId,
            from: anchor.target.from,
            to: anchor.target.to,
            color: item.color,
            kind: item.kind,
          },
          chapterIdx,
          blockIdx,
          createdAt: item.createdAt,
        })
      } else if (anchor.target.kind === 'block' && anchor.atEnd) {
        const key = `${item.id}\0${anchor.target.chapterId}\0${anchor.target.blockId}`
        if (seenAtEnd.has(key)) continue
        const chapterIdx = index.chapterIndex.get(anchor.target.chapterId)
        const blockIdx = index.blockIndex.get(`${anchor.target.chapterId}\0${anchor.target.blockId}`)
        const len = blockLengths.get(`${anchor.target.chapterId}\0${anchor.target.blockId}`)
        if (chapterIdx === undefined || blockIdx === undefined || len === undefined) continue
        seenAtEnd.add(key)
        collected.push({
          mark: {
            id: item.id,
            atEnd: true,
            chapterId: anchor.target.chapterId,
            blockId: anchor.target.blockId,
            from: len,
            to: len,
            color: item.color,
            kind: item.kind,
          },
          chapterIdx,
          blockIdx,
          createdAt: item.createdAt,
        })
      }
    }
  }

  collected.sort((a, b) => {
    if (a.chapterIdx !== b.chapterIdx) return a.chapterIdx - b.chapterIdx
    if (a.blockIdx !== b.blockIdx) return a.blockIdx - b.blockIdx
    const aEnd = a.mark.atEnd ? 1 : 0
    const bEnd = b.mark.atEnd ? 1 : 0
    if (aEnd !== bEnd) return aEnd - bEnd
    if (a.mark.from !== b.mark.from) return a.mark.from - b.mark.from
    if (a.mark.to !== b.mark.to) return a.mark.to - b.mark.to
    if (a.mark.kind !== b.mark.kind) return a.mark.kind === 'highlight' ? -1 : 1
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.mark.id.localeCompare(b.mark.id)
  })

  return collected.map(entry => entry.mark)
}
