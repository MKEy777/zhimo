import type { NoteSearchRow, ReadingTarget } from '../../shared/location.js'
import type { Book, Chapter, Concept, SourceDocument } from '../../shared/types.js'
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_MATCHES_PER_BLOCK,
  type SearchCategory,
  type SearchCategoryCount,
  type SearchEngineMode,
  type SearchFacets,
  type SearchFilters,
  type SearchHit,
  type SearchIndexStatus,
  type SearchMatch,
  type SearchMatchField,
  type SearchResponse,
  type SearchScope,
} from '../../shared/search.js'
import { SourceFtsIndex } from './fts.js'
import {
  codePointCount,
  countOccurrencesInText,
  findBlockMatches,
  isAsciiString,
  normalizeText,
  type NormalizedOptions,
} from './normalize.js'
import { encodeCursor } from './revision.js'
import { RESEARCH_KIND_LABELS } from '../../shared/archive.js'
import type { ResearchSearchDocument } from './research.js'

const CHUNK_SIZE = 512
const SECTION_HEAD_SIZE = 5
const SYNC_FTS_BLOCK_THRESHOLD = 2500

export class SearchAbortedError extends Error {
  constructor() {
    super('检索已取消')
    this.name = 'SearchAbortedError'
  }
}

export interface DynamicSearchSnapshot {
  groupId: string
  books: Book[]
  chapters: Chapter[]
  concepts: Concept[]
  notes: NoteSearchRow[]
  /** Omitted by legacy callers. An empty list keeps research out of the result. */
  research?: ResearchSearchDocument[]
  facets: SearchFacets
  revision: string
}

export interface EngineSearchParams {
  groupId: string
  query: string
  scope: SearchScope
  filters: SearchFilters
  options: NormalizedOptions
  offset: number
  limit: number
  dynamic: DynamicSearchSnapshot
  isCancelled?: () => boolean
}

export interface SearchEngineOptions {
  indexDir?: string
  ftsMode?: 'auto' | 'disk' | 'memory' | 'disabled'
  maxCachedGroups?: number
}

interface FlatSourceBlock {
  flatIndex: number
  sourceIndex: number
  sourceId: string
  sourceTitle: string
  bookId: string
  blockIndex: number
  text: string
  label?: string
  page?: number
  ocr?: boolean
}

interface GroupSourceCache {
  groupId: string
  sourceRevision: string
  blocks: FlatSourceBlock[]
  rawTexts: string[]
  lowerTexts: string[] | null
  zhTexts: string[] | null
  zhLowerTexts: string[] | null
  fts: SourceFtsIndex | null
  ftsBuilt: boolean
  lastAccess: number
}

interface RankedCandidate<T> {
  tier: number
  order: number
  matchCount: number
  payload: T
}

interface SourceCandidatePayload {
  kind: 'source'
  block: FlatSourceBlock
  normText: string | null
}

interface ReaderCandidatePayload {
  kind: 'reader'
  chapterIndex: number
  chapter: Chapter
  blockIndex: number
  field: 'chapterTitle' | 'heading' | 'text'
  text: string
  blockId: string
}

interface ConceptCandidatePayload {
  kind: 'concept'
  conceptIndex: number
  concept: Concept
  matches: { field: SearchMatchField; text: string; normText: string }[]
}

interface NoteCandidatePayload {
  kind: 'note'
  noteIndex: number
  note: NoteSearchRow
  matches: { field: 'body' | 'excerpt' | 'tag'; text: string; normText: string }[]
}

interface ResearchCandidatePayload {
  kind: 'research'
  index: number
  doc: ResearchSearchDocument
  matches: { field: SearchMatchField; text: string; normText: string; label: string }[]
}

type AnyCandidatePayload =
  | SourceCandidatePayload
  | ReaderCandidatePayload
  | ConceptCandidatePayload
  | NoteCandidatePayload
  | ResearchCandidatePayload

function checkCancelled(isCancelled?: () => boolean) {
  if (isCancelled?.()) throw new SearchAbortedError()
}

function compareRanked<T>(a: RankedCandidate<T>, b: RankedCandidate<T>): number {
  return a.tier !== b.tier ? a.tier - b.tier : a.order - b.order
}

export class SearchEngine {
  private readonly caches = new Map<string, GroupSourceCache>()
  private readonly maxCachedGroups: number
  private readonly indexDir?: string
  private readonly ftsMode: 'auto' | 'disk' | 'memory' | 'disabled'
  private clock = 0

  constructor(options: SearchEngineOptions = {}) {
    this.indexDir = options.indexDir
    this.ftsMode = options.ftsMode ?? (options.indexDir ? 'disk' : 'auto')
    this.maxCachedGroups = Math.max(1, options.maxCachedGroups ?? 4)
  }

  hasSources(groupId: string, sourceRevision: string): boolean {
    const cache = this.caches.get(groupId)
    return Boolean(cache && cache.sourceRevision === sourceRevision)
  }

  syncSources(groupId: string, sourceRevision: string, sources: SourceDocument[]): void {
    const existing = this.caches.get(groupId)
    if (existing && existing.sourceRevision === sourceRevision) {
      existing.lastAccess = ++this.clock
      return
    }
    if (existing) {
      existing.fts?.destroy(false)
      this.caches.delete(groupId)
    }

    const blocks: FlatSourceBlock[] = []
    const rawTexts: string[] = []
    let flatIndex = 0
    for (let s = 0; s < sources.length; s++) {
      const source = sources[s]
      for (let b = 0; b < source.blocks.length; b++) {
        const blk = source.blocks[b]
        blocks.push({
          flatIndex,
          sourceIndex: s,
          sourceId: source.id,
          sourceTitle: source.title,
          bookId: source.bookId,
          blockIndex: b,
          text: blk.text,
          label: blk.label,
          page: blk.page,
          ocr: blk.ocr,
        })
        rawTexts.push(blk.text)
        flatIndex++
      }
    }

    const fts = this.ftsMode === 'disabled'
      ? null
      : new SourceFtsIndex(groupId, this.ftsMode === 'disk' || this.indexDir ? this.indexDir : undefined)

    const cache: GroupSourceCache = {
      groupId,
      sourceRevision,
      blocks,
      rawTexts,
      lowerTexts: null,
      zhTexts: null,
      zhLowerTexts: null,
      fts,
      ftsBuilt: false,
      lastAccess: ++this.clock,
    }
    this.caches.set(groupId, cache)
    this.enforceLru()
  }

  evictGroup(groupId: string, removeDiskIndex = true): void {
    const cache = this.caches.get(groupId)
    if (cache) {
      cache.fts?.destroy(removeDiskIndex)
      this.caches.delete(groupId)
    } else if (removeDiskIndex && this.indexDir) {
      new SourceFtsIndex(groupId, this.indexDir).destroy(true)
    }
  }

  /** Advances pending FTS5 build by one chunk (non-blocking across worker event loop ticks). */
  stepPendingFts(groupId: string, batchSize = 3000): SearchIndexStatus | null {
    const cache = this.caches.get(groupId)
    if (!cache || !cache.fts || cache.ftsBuilt || cache.fts.status === 'fallback') return null
    const status = cache.fts.stepBuild(cache.rawTexts, cache.sourceRevision, batchSize)
    cache.ftsBuilt = status === 'ready'
    return status
  }

  /** Builds pending FTS5 index synchronously to completion. */
  buildPendingFts(groupId: string): SearchIndexStatus | null {
    const cache = this.caches.get(groupId)
    if (!cache || !cache.fts || cache.ftsBuilt || cache.fts.status === 'fallback') return null
    const status = cache.fts.sync(cache.rawTexts, cache.sourceRevision)
    cache.ftsBuilt = status === 'ready'
    return status
  }

  needsBackgroundFts(groupId: string): boolean {
    const cache = this.caches.get(groupId)
    return Boolean(cache && cache.fts && !cache.ftsBuilt && cache.fts.status === 'building')
  }

  close(): void {
    for (const cache of this.caches.values()) {
      cache.fts?.destroy(false)
    }
    this.caches.clear()
  }

  private enforceLru() {
    while (this.caches.size > this.maxCachedGroups) {
      let oldestKey: string | undefined
      let oldestTick = Infinity
      for (const [key, entry] of this.caches) {
        if (entry.lastAccess < oldestTick) {
          oldestTick = entry.lastAccess
          oldestKey = key
        }
      }
      if (!oldestKey) break
      const evicted = this.caches.get(oldestKey)
      evicted?.fts?.destroy(false)
      this.caches.delete(oldestKey)
    }
  }

  private getSourceHaystacks(cache: GroupSourceCache, options: NormalizedOptions, isCancelled?: () => boolean): string[] {
    if (!options.ignoreCase && !options.zhVariant) return cache.rawTexts
    if (options.ignoreCase && !options.zhVariant) {
      if (!cache.lowerTexts) {
        const list = new Array<string>(cache.rawTexts.length)
        for (let i = 0; i < cache.rawTexts.length; i++) {
          if ((i & 511) === 0) checkCancelled(isCancelled)
          list[i] = normalizeText(cache.rawTexts[i], options)
        }
        cache.lowerTexts = list
      }
      return cache.lowerTexts
    }
    if (!options.ignoreCase && options.zhVariant) {
      if (!cache.zhTexts) {
        const list = new Array<string>(cache.rawTexts.length)
        for (let i = 0; i < cache.rawTexts.length; i++) {
          if ((i & 511) === 0) checkCancelled(isCancelled)
          list[i] = normalizeText(cache.rawTexts[i], options)
        }
        cache.zhTexts = list
      }
      return cache.zhTexts
    }
    if (!cache.zhLowerTexts) {
      const list = new Array<string>(cache.rawTexts.length)
      for (let i = 0; i < cache.rawTexts.length; i++) {
        if ((i & 511) === 0) checkCancelled(isCancelled)
        list[i] = normalizeText(cache.rawTexts[i], options)
      }
      cache.zhLowerTexts = list
    }
    return cache.zhLowerTexts
  }

  private canUseFts(query: string, options: NormalizedOptions, blockCount: number): boolean {
    if (this.ftsMode === 'disabled') return false
    if (blockCount < 1) return false
    if (options.zhVariant) return false
    if (query.includes('\0')) return false
    if (codePointCount(query) < 3) return false
    if (options.ignoreCase && !isAsciiString(query)) return false
    return true
  }

  search(params: EngineSearchParams): SearchResponse {
    const startedAt = performance.now()
    const { groupId, query, scope, filters, options, offset, dynamic, isCancelled } = params
    const limit = Math.max(1, Math.min(SEARCH_MAX_LIMIT, params.limit || SEARCH_DEFAULT_LIMIT))

    checkCancelled(isCancelled)

    const cache = this.caches.get(groupId)
    if (cache) cache.lastAccess = ++this.clock

    const normQuery = normalizeText(query, options)
    const exactMode = !options.ignoreCase && !options.zhVariant
    const bookMap = new Map(dynamic.books.map(book => [book.id, book]))

    const hasBookFilter = Boolean(filters.bookId)
    const hasSourceFilter = Boolean(filters.sourceId)
    const hasChapterFilter = Boolean(filters.chapterId)
    const hasTagFilter = Boolean(filters.tag)
    const hasKindFilter = Boolean(filters.researchKind)
    const hasRelationFilter = Boolean(filters.relation)
    const researchOnly = hasKindFilter || hasRelationFilter

    const allowReader =
      (scope === 'all' || scope === 'reader') && !hasBookFilter && !hasSourceFilter && !hasTagFilter && !researchOnly
    const allowSource =
      (scope === 'all' || scope === 'source') && !hasChapterFilter && !hasTagFilter && !researchOnly
    const allowConcept =
      (scope === 'all' || scope === 'concept') && !hasSourceFilter && !hasChapterFilter && !hasTagFilter && !researchOnly
    const allowNote =
      (scope === 'all' || scope === 'note') && !hasBookFilter && !hasSourceFilter && !hasChapterFilter && !researchOnly
    const allowResearch =
      (scope === 'all' || scope === 'research') && !hasSourceFilter && !hasChapterFilter && !hasTagFilter

    const counts: Record<SearchCategory, SearchCategoryCount> = {
      concept: { blocks: 0, matches: 0 },
      research: { blocks: 0, matches: 0 },
      reader: { blocks: 0, matches: 0 },
      note: { blocks: 0, matches: 0 },
      source: { blocks: 0, matches: 0 },
    }

    // 1. Concepts
    const conceptCandidates: RankedCandidate<ConceptCandidatePayload>[] = []
    if (allowConcept && dynamic.concepts.length > 0) {
      for (let i = 0; i < dynamic.concepts.length; i++) {
        if ((i & 255) === 0) checkCancelled(isCancelled)
        const concept = dynamic.concepts[i]
        if (filters.bookId && concept.bookId !== filters.bookId) continue

        let bestTier = 99
        let totalCount = 0
        const matchedFields: { field: SearchMatchField; text: string; normText: string }[] = []

        const testField = (field: SearchMatchField, text: string | undefined, exactTier: number, subTier: number) => {
          if (!text) return
          const normText = exactMode ? text : normalizeText(text, options)
          const count = countOccurrencesInText(normText, normQuery, exactMode)
          if (count <= 0) return
          totalCount += count
          const tier = normText === normQuery ? exactTier : subTier
          if (tier < bestTier) bestTier = tier
          matchedFields.push({ field, text, normText })
        }

        testField('title', concept.title, 0, 2)
        for (const alias of concept.aliases) testField('alias', alias, 1, 3)
        testField('definition', concept.definition, 4, 4)
        testField('example', concept.example, 5, 5)
        testField('distinction', concept.distinction, 5, 5)

        if (totalCount > 0) {
          counts.concept.blocks++
          counts.concept.matches += totalCount
          conceptCandidates.push({
            tier: bestTier,
            order: i,
            matchCount: totalCount,
            payload: { kind: 'concept', conceptIndex: i, concept, matches: matchedFields },
          })
        }
      }
      conceptCandidates.sort(compareRanked)
    }

    checkCancelled(isCancelled)

    // 1b. Published research archive. Empty for legacy groups.
    const researchCandidates: RankedCandidate<ResearchCandidatePayload>[] = []
    const researchDocs = dynamic.research ?? []
    if (allowResearch && researchDocs.length > 0) {
      for (let i = 0; i < researchDocs.length; i++) {
        if ((i & 255) === 0) checkCancelled(isCancelled)
        const doc = researchDocs[i]
        if (filters.bookId && !doc.bookIds.includes(filters.bookId)) continue
        if (filters.researchKind && doc.kind !== filters.researchKind) continue
        if (filters.relation && !doc.related.includes(filters.relation)) continue

        let bestTier = 99
        let totalCount = 0
        const matchedFields: ResearchCandidatePayload['matches'] = []
        const testField = (
          field: SearchMatchField,
          text: string,
          label: string,
          exactTier: number,
          subTier: number,
        ) => {
          if (!text) return
          const normText = exactMode ? text : normalizeText(text, options)
          const count = countOccurrencesInText(normText, normQuery, exactMode)
          if (count <= 0) return
          totalCount += count
          const tier = normText === normQuery ? exactTier : subTier
          if (tier < bestTier) bestTier = tier
          matchedFields.push({ field, text, normText, label })
        }
        for (const field of doc.fields) {
          if (field.field === 'title') testField('title', field.text, field.label, 0, 2)
          else if (field.field === 'section') testField('section', field.text, field.label, 1, 3)
          else testField('body', field.text, field.label, 4, 4)
        }
        if (totalCount > 0) {
          counts.research.blocks++
          counts.research.matches += totalCount
          researchCandidates.push({
            tier: bestTier,
            order: i,
            matchCount: totalCount,
            payload: { kind: 'research', index: i, doc, matches: matchedFields },
          })
        }
      }
      researchCandidates.sort(compareRanked)
    }

    checkCancelled(isCancelled)

    // 2. Reader chapters & blocks
    const readerCandidates: RankedCandidate<ReaderCandidatePayload>[] = []
    if (allowReader) {
      let order = 0
      for (let c = 0; c < dynamic.chapters.length; c++) {
        const chapter = dynamic.chapters[c]
        if (filters.chapterId && chapter.id !== filters.chapterId) continue

        const firstBlock = chapter.blocks[0]
        const firstRepeatsTitle =
          firstBlock &&
          (firstBlock.kind === 'h2' || firstBlock.kind === 'h3') &&
          firstBlock.text === chapter.title

        if (firstBlock && !firstRepeatsTitle && chapter.title) {
          const normTitle = exactMode ? chapter.title : normalizeText(chapter.title, options)
          const titleCount = countOccurrencesInText(normTitle, normQuery, exactMode)
          if (titleCount > 0) {
            counts.reader.blocks++
            counts.reader.matches += titleCount
            readerCandidates.push({
              tier: normTitle === normQuery ? 0 : 1,
              order: order++,
              matchCount: titleCount,
              payload: {
                kind: 'reader',
                chapterIndex: c,
                chapter,
                blockIndex: -1,
                field: 'chapterTitle',
                text: chapter.title,
                blockId: firstBlock.id,
              },
            })
          }
        }

        for (let b = 0; b < chapter.blocks.length; b++) {
          if ((b & 255) === 0) checkCancelled(isCancelled)
          const block = chapter.blocks[b]
          const normBlock = exactMode ? block.text : normalizeText(block.text, options)
          const count = countOccurrencesInText(normBlock, normQuery, exactMode)
          if (count <= 0) continue

          const isHeading = block.kind === 'h2' || block.kind === 'h3'
          const tier = isHeading ? (normBlock === normQuery ? 0 : 1) : 2
          counts.reader.blocks++
          counts.reader.matches += count
          readerCandidates.push({
            tier,
            order: order++,
            matchCount: count,
            payload: {
              kind: 'reader',
              chapterIndex: c,
              chapter,
              blockIndex: b,
              field: isHeading ? 'heading' : 'text',
              text: block.text,
              blockId: block.id,
            },
          })
        }
      }
      readerCandidates.sort(compareRanked)
    }

    checkCancelled(isCancelled)

    // 3. Normal saved, non-trashed, non-private notes
    const noteCandidates: RankedCandidate<NoteCandidatePayload>[] = []
    if (allowNote && dynamic.notes.length > 0) {
      for (let i = 0; i < dynamic.notes.length; i++) {
        if ((i & 255) === 0) checkCancelled(isCancelled)
        const note = dynamic.notes[i]
        if (filters.tag && !note.tags.includes(filters.tag)) continue

        let bestTier = 99
        let totalCount = 0
        const matchedFields: { field: 'body' | 'excerpt' | 'tag'; text: string; normText: string }[] = []

        const testNoteField = (field: 'body' | 'excerpt' | 'tag', text: string, exactTier: number, subTier: number) => {
          if (!text) return
          const normText = exactMode ? text : normalizeText(text, options)
          const count = countOccurrencesInText(normText, normQuery, exactMode)
          if (count <= 0) return
          totalCount += count
          const tier = normText === normQuery ? exactTier : subTier
          if (tier < bestTier) bestTier = tier
          matchedFields.push({ field, text, normText })
        }

        for (const tag of new Set(note.tags)) testNoteField('tag', tag, 0, 3)
        testNoteField('body', note.body, 1, 1)
        testNoteField('excerpt', note.excerpt, 2, 2)

        if (totalCount > 0) {
          counts.note.blocks++
          counts.note.matches += totalCount
          noteCandidates.push({
            tier: bestTier,
            order: i,
            matchCount: totalCount,
            payload: { kind: 'note', noteIndex: i, note, matches: matchedFields },
          })
        }
      }
      noteCandidates.sort(compareRanked)
    }

    checkCancelled(isCancelled)

    // 4. Sources (FTS5 trigram recall for >=3-char literal/ASCII queries, with automatic fallback to chunked scan)
    const sourceCandidates: RankedCandidate<SourceCandidatePayload>[] = []
    let engine: SearchEngineMode = 'scan'
    let indexStatus: SearchIndexStatus = cache?.fts?.status ?? 'ready'

    if (allowSource && cache && cache.blocks.length > 0) {
      let candidateRowIds: number[] | null = null
      const ftsEligible = this.canUseFts(query, options, cache.blocks.length)

      if (ftsEligible && cache.fts) {
        if (!cache.ftsBuilt) {
          if (cache.fts.tryReuseDisk(cache.sourceRevision, cache.rawTexts.length)) {
            cache.ftsBuilt = true
            indexStatus = 'ready'
          } else if (cache.rawTexts.length <= SYNC_FTS_BLOCK_THRESHOLD) {
            const synced = cache.fts.sync(cache.rawTexts, cache.sourceRevision, isCancelled)
            cache.ftsBuilt = synced === 'ready'
            indexStatus = synced
          } else {
            // Large corpus: serve immediate chunked literal scan while worker builds FTS5 asynchronously.
            cache.fts.markBuilding()
            indexStatus = 'building'
          }
        }
        if (cache.fts.status === 'ready') {
          const recall = cache.fts.recall(query)
          if (recall.ok) {
            candidateRowIds = recall.rowIds
            engine = 'fts5'
            indexStatus = 'ready'
          } else {
            engine = 'fallback-scan'
            indexStatus = 'fallback'
            cache.ftsBuilt = false
          }
        } else if (cache.fts.status === 'fallback') {
          engine = 'fallback-scan'
          indexStatus = 'fallback'
        } else {
          indexStatus = cache.fts.status
        }
      } else if (!cache.fts) {
        indexStatus = 'ready'
      } else if (cache.fts.status === 'building') {
        indexStatus = 'building'
      }

      const haystacks = this.getSourceHaystacks(cache, options, isCancelled)

      const inspectRow = (rowId: number) => {
        if (rowId < 0 || rowId >= cache.blocks.length) return
        const block = cache.blocks[rowId]
        if (filters.bookId && block.bookId !== filters.bookId) return
        if (filters.sourceId && block.sourceId !== filters.sourceId) return

        const hay = haystacks[rowId]
        const count = countOccurrencesInText(hay, normQuery, exactMode)
        if (count <= 0) return

        const trimmed = hay.trim()
        const tier = trimmed === normQuery ? 0 : 1
        counts.source.blocks++
        counts.source.matches += count
        sourceCandidates.push({
          tier,
          order: block.flatIndex,
          matchCount: count,
          payload: { kind: 'source', block, normText: exactMode ? null : hay },
        })
      }

      if (candidateRowIds !== null) {
        for (let k = 0; k < candidateRowIds.length; k++) {
          if ((k & 511) === 0) checkCancelled(isCancelled)
          inspectRow(candidateRowIds[k])
        }
      } else {
        for (let start = 0; start < cache.blocks.length; start += CHUNK_SIZE) {
          checkCancelled(isCancelled)
          const end = Math.min(start + CHUNK_SIZE, cache.blocks.length)
          for (let rowId = start; rowId < end; rowId++) {
            inspectRow(rowId)
          }
        }
      }

      sourceCandidates.sort(compareRanked)
    }

    checkCancelled(isCancelled)

    // 5. Assemble deterministic global sequence (bijection across pages; sectioned first screen for scope='all')
    let ordered: RankedCandidate<AnyCandidatePayload>[]
    if (scope === 'all') {
      const buckets: RankedCandidate<AnyCandidatePayload>[][] = [
        conceptCandidates,
        researchCandidates,
        readerCandidates,
        noteCandidates,
        sourceCandidates,
      ]
      ordered = []
      for (const bucket of buckets) {
        const headEnd = Math.min(SECTION_HEAD_SIZE, bucket.length)
        for (let i = 0; i < headEnd; i++) ordered.push(bucket[i])
      }
      for (const bucket of buckets) {
        for (let i = SECTION_HEAD_SIZE; i < bucket.length; i++) ordered.push(bucket[i])
      }
    } else if (scope === 'concept') {
      ordered = conceptCandidates
    } else if (scope === 'research') {
      ordered = researchCandidates
    } else if (scope === 'reader') {
      ordered = readerCandidates
    } else if (scope === 'note') {
      ordered = noteCandidates
    } else {
      ordered = sourceCandidates
    }

    const totalBlocks = ordered.length
    const totalMatches =
      counts.concept.matches + counts.research.matches + counts.reader.matches + counts.note.matches + counts.source.matches

    const safeOffset = Math.min(offset, totalBlocks)
    const sliceEnd = Math.min(safeOffset + limit, totalBlocks)
    const pageCandidates = ordered.slice(safeOffset, sliceEnd)

    // 6. Materialize exact UTF-16 matches, snippets, and ReadingTargets ONLY for the current page!
    const items: SearchHit[] = []
    for (const candidate of pageCandidates) {
      checkCancelled(isCancelled)
      const hit = this.materializeHit(candidate.payload, normQuery, options, bookMap)
      if (hit) items.push(hit)
    }

    const hasMore = sliceEnd < totalBlocks
    const nextCursor = hasMore
      ? encodeCursor({
          g: groupId,
          q: query,
          s: scope,
          f: filters,
          o: options,
          r: dynamic.revision,
          off: sliceEnd,
        })
      : null

    return {
      groupId,
      query,
      scope,
      filters,
      options,
      revision: dynamic.revision,
      totalBlocks,
      totalMatches,
      counts,
      items,
      nextCursor,
      hasMore,
      engine,
      indexStatus,
      facets: dynamic.facets,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    }
  }

  private materializeHit(
    payload: AnyCandidatePayload,
    normQuery: string,
    options: NormalizedOptions,
    bookMap: Map<string, Book>,
  ): SearchHit | null {
    if (payload.kind === 'source') {
      const { block, normText } = payload
      const res = findBlockMatches(block.text, normText, normQuery, options, SEARCH_MAX_MATCHES_PER_BLOCK)
      if (res.matches.length === 0) return null
      const book = bookMap.get(block.bookId)
      const matches: SearchMatch[] = res.matches.map(m => ({
        from: m.from,
        to: m.to,
        text: m.text,
        mapped: m.mapped,
        snippet: m.snippet,
        highlightFrom: m.highlightFrom,
        highlightTo: m.highlightTo,
        field: 'text',
        target: {
          kind: 'source',
          sourceId: block.sourceId,
          block: block.blockIndex,
          from: m.from,
          to: m.to,
          text: m.text,
        },
      }))
      const primary = matches[0]
      const subtitleParts = [
        book ? `《${book.title}》` : undefined,
        block.label,
        block.page !== undefined ? `第 ${block.page} 页` : undefined,
        block.ocr ? 'OCR' : undefined,
        `第 ${block.blockIndex + 1} 段`,
      ].filter(Boolean)
      return {
        id: `source:${block.sourceId}:${block.blockIndex}`,
        category: 'source',
        title: block.sourceTitle,
        subtitle: subtitleParts.join(' · '),
        bookId: block.bookId,
        bookTitle: book?.title,
        bookAuthor: book?.author,
        sourceId: block.sourceId,
        blockIndex: block.blockIndex,
        page: block.page,
        ocr: block.ocr,
        matchCount: res.totalCount,
        matchesTruncated: res.truncated || undefined,
        mapped: primary.mapped,
        snippet: primary.snippet,
        highlightFrom: primary.highlightFrom,
        highlightTo: primary.highlightTo,
        target: primary.target,
        matches,
      }
    }

    if (payload.kind === 'reader') {
      const res = findBlockMatches(payload.text, null, normQuery, options, SEARCH_MAX_MATCHES_PER_BLOCK)
      if (res.matches.length === 0) return null
      const matches: SearchMatch[] = res.matches.map(m => {
        const target: ReadingTarget =
          payload.field === 'chapterTitle' || !m.mapped
            ? { kind: 'block', chapterId: payload.chapter.id, blockId: payload.blockId }
            : {
                kind: 'reader',
                chapterId: payload.chapter.id,
                blockId: payload.blockId,
                from: m.from,
                to: m.to,
                text: m.text,
              }
        return {
          from: m.from,
          to: m.to,
          text: m.text,
          mapped: payload.field === 'chapterTitle' ? true : m.mapped,
          snippet: m.snippet,
          highlightFrom: m.highlightFrom,
          highlightTo: m.highlightTo,
          field: payload.field,
          target,
        }
      })
      const primary = matches[0]
      return {
        id: payload.field === 'chapterTitle'
          ? `reader:${payload.chapter.id}:title`
          : `reader:${payload.chapter.id}:${payload.blockId}`,
        category: 'reader',
        title: payload.chapter.title,
        subtitle: payload.field === 'chapterTitle'
          ? '章节标题'
          : `第 ${payload.blockIndex + 1} 段`,
        chapterId: payload.chapter.id,
        blockId: payload.blockId,
        blockIndex: payload.blockIndex >= 0 ? payload.blockIndex : 0,
        matchCount: res.totalCount,
        matchesTruncated: res.truncated || undefined,
        mapped: primary.mapped,
        snippet: primary.snippet,
        highlightFrom: primary.highlightFrom,
        highlightTo: primary.highlightTo,
        target: primary.target,
        matches,
      }
    }

    if (payload.kind === 'concept') {
      const { concept } = payload
      const book = bookMap.get(concept.bookId)
      const matches: SearchMatch[] = []
      let totalCount = 0
      let truncated = false
      const target: ReadingTarget = { kind: 'concept', conceptId: concept.id }

      for (const entry of payload.matches) {
        const remaining = Math.max(0, SEARCH_MAX_MATCHES_PER_BLOCK - matches.length)
        const res = findBlockMatches(entry.text, entry.normText, normQuery, options, remaining || 1)
        totalCount += res.totalCount
        if (remaining === 0 || res.truncated) truncated = true
        if (remaining > 0) {
          for (const m of res.matches) {
            matches.push({
              from: m.from,
              to: m.to,
              text: m.text,
              mapped: m.mapped,
              snippet: m.snippet,
              highlightFrom: m.highlightFrom,
              highlightTo: m.highlightTo,
              field: entry.field,
              target,
            })
          }
        }
      }
      if (matches.length === 0) return null
      const primary = matches[0]
      const subtitleParts = [
        book ? `《${book.title}》` : undefined,
        book?.author,
        concept.aliases.length ? `别名：${concept.aliases.slice(0, 3).join('、')}` : undefined,
      ].filter(Boolean)
      return {
        id: `concept:${concept.id}`,
        category: 'concept',
        title: concept.title,
        subtitle: subtitleParts.join(' · ') || undefined,
        bookId: concept.bookId,
        bookTitle: book?.title,
        bookAuthor: book?.author,
        conceptId: concept.id,
        matchCount: totalCount,
        matchesTruncated: truncated || undefined,
        mapped: primary.mapped,
        snippet: primary.snippet,
        highlightFrom: primary.highlightFrom,
        highlightTo: primary.highlightTo,
        target,
        matches,
      }
    }

    if (payload.kind === 'research') {
      const { doc } = payload
      const matches: SearchMatch[] = []
      let totalCount = 0
      let truncated = false
      const target: ReadingTarget = { kind: 'research', entryId: doc.id, researchKind: doc.kind }
      let primaryLabel = RESEARCH_KIND_LABELS[doc.kind]
      for (const entry of payload.matches) {
        const remaining = Math.max(0, SEARCH_MAX_MATCHES_PER_BLOCK - matches.length)
        const res = findBlockMatches(entry.text, entry.normText, normQuery, options, remaining || 1)
        totalCount += res.totalCount
        if (remaining === 0 || res.truncated) truncated = true
        if (remaining > 0) {
          for (const m of res.matches) {
            if (matches.length === 0) primaryLabel = entry.label
            matches.push({
              from: m.from,
              to: m.to,
              text: m.text,
              mapped: m.mapped,
              snippet: m.snippet,
              highlightFrom: m.highlightFrom,
              highlightTo: m.highlightTo,
              field: entry.field,
              target,
            })
          }
        }
      }
      if (matches.length === 0) return null
      const primary = matches[0]
      const bookTitles = doc.bookIds.map(id => bookMap.get(id)?.title).filter(Boolean)
      const subtitle = [
        RESEARCH_KIND_LABELS[doc.kind],
        bookTitles.length ? bookTitles.map(title => `《${title}》`).join('、') : undefined,
        primaryLabel,
      ].filter(Boolean).join(' · ')
      return {
        id: `research:${doc.id}`,
        category: 'research',
        title: doc.title,
        subtitle,
        bookId: doc.bookIds.length === 1 ? doc.bookIds[0] : undefined,
        bookTitle: doc.bookIds.length === 1 ? bookMap.get(doc.bookIds[0])?.title : undefined,
        entryId: doc.id,
        researchKind: doc.kind,
        matchCount: totalCount,
        matchesTruncated: truncated || undefined,
        mapped: primary.mapped,
        snippet: primary.snippet,
        highlightFrom: primary.highlightFrom,
        highlightTo: primary.highlightTo,
        target,
        matches,
      }
    }

    // note
    const { note } = payload
    const matches: SearchMatch[] = []
    let totalCount = 0
    let truncated = false
    const target: ReadingTarget = { kind: 'note', id: note.id }

    for (const entry of payload.matches) {
      const remaining = Math.max(0, SEARCH_MAX_MATCHES_PER_BLOCK - matches.length)
      const res = findBlockMatches(entry.text, entry.normText, normQuery, options, remaining || 1)
      totalCount += res.totalCount
      if (remaining === 0 || res.truncated) truncated = true
      if (remaining > 0) {
        for (const m of res.matches) {
          matches.push({
            from: m.from,
            to: m.to,
            text: m.text,
            mapped: m.mapped,
            snippet: m.snippet,
            highlightFrom: m.highlightFrom,
            highlightTo: m.highlightTo,
            field: entry.field,
            target,
          })
        }
      }
    }
    if (matches.length === 0) return null
    const primary = matches[0]
    const firstLine = note.body.trim().split(/\r?\n/, 1)[0] || note.excerpt.trim().split(/\r?\n/, 1)[0] || '个人笔记'
    const title = firstLine.length > 36 ? firstLine.slice(0, 36) + '…' : firstLine
    return {
      id: `note:${note.id}`,
      category: 'note',
      title,
      subtitle: note.tags.length ? note.tags.map(tag => `#${tag}`).join(' ') : '个人笔记',
      noteId: note.id,
      tags: note.tags,
      matchCount: totalCount,
      matchesTruncated: truncated || undefined,
      mapped: primary.mapped,
      snippet: primary.snippet,
      highlightFrom: primary.highlightFrom,
      highlightTo: primary.highlightTo,
      target,
      matches,
    }
  }
}
