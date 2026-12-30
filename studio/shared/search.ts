import type { ResearchKind } from './archive.js'
import type { ReadingTarget } from './location.js'

export const SEARCH_DEFAULT_LIMIT = 30
export const SEARCH_MAX_LIMIT = 100
export const SEARCH_MAX_QUERY_LENGTH = 200
export const SEARCH_MAX_MATCHES_PER_BLOCK = 200

export type SearchCategory = 'reader' | 'source' | 'concept' | 'note' | 'research'
export type SearchScope = 'all' | SearchCategory

export type SearchMatchField =
  | 'chapterTitle'
  | 'heading'
  | 'text'
  | 'title'
  | 'alias'
  | 'definition'
  | 'example'
  | 'distinction'
  | 'body'
  | 'excerpt'
  | 'tag'
  | 'section'

export interface SearchFilters {
  bookId?: string
  sourceId?: string
  chapterId?: string
  tag?: string
  /** Research entry kind. Applies to the research category. */
  researchKind?: ResearchKind
  /** Related research entry id. Applies to the research category. */
  relation?: string
}

export interface SearchMatchOptions {
  ignoreCase?: boolean
  zhVariant?: boolean
}

export interface SearchRequest {
  query: string
  scope?: SearchScope
  filters?: SearchFilters
  options?: SearchMatchOptions
  cursor?: string
  limit?: number
}

export interface SearchMatch {
  /** UTF-16 start offset in the matched original field (or block text). */
  from: number
  /** UTF-16 exclusive end offset in the matched original field (or block text). */
  to: number
  /** Exact slice of original UTF-16 text for this match. */
  text: string
  /** True when normalized match mapped cleanly to exact UTF-16 boundaries. */
  mapped: boolean
  /** Contextual original UTF-16 snippet around this occurrence. */
  snippet: string
  /** UTF-16 start offset of highlight within snippet. */
  highlightFrom: number
  /** UTF-16 exclusive end offset of highlight within snippet. */
  highlightTo: number
  field?: SearchMatchField
  target: ReadingTarget
}

export interface SearchHit {
  id: string
  category: SearchCategory
  title: string
  subtitle?: string
  bookId?: string
  bookTitle?: string
  bookAuthor?: string
  sourceId?: string
  chapterId?: string
  blockId?: string
  blockIndex?: number
  page?: number
  ocr?: boolean
  conceptId?: string
  noteId?: string
  entryId?: string
  researchKind?: ResearchKind
  tags?: string[]
  /** Total literal occurrences in this block or entry (may exceed matches.length if capped). */
  matchCount: number
  matchesTruncated?: boolean
  /** False when normalization could not map primary match cleanly to original UTF-16 boundaries. */
  mapped: boolean
  snippet: string
  highlightFrom: number
  highlightTo: number
  target: ReadingTarget
  matches: SearchMatch[]
}

export interface SearchCategoryCount {
  blocks: number
  matches: number
}

export interface SearchFacetBook {
  id: string
  title: string
  author: string
}

export interface SearchFacetSource {
  id: string
  title: string
  bookId: string
  blockCount: number
}

export interface SearchFacetChapter {
  id: string
  title: string
}

export interface SearchResearchFacet {
  id: string
  title: string
  kind: ResearchKind
  bookIds: string[]
}

export interface SearchFacets {
  books: SearchFacetBook[]
  sources: SearchFacetSource[]
  chapters: SearchFacetChapter[]
  tags: string[]
  hasConcepts: boolean
  noteCount: number
  /** False for legacy groups that have no published research archive. */
  hasResearch: boolean
  researchEntries: SearchResearchFacet[]
}

export type SearchEngineMode = 'scan' | 'fts5' | 'fallback-scan'
export type SearchIndexStatus = 'ready' | 'building' | 'fallback'

export interface SearchResponse {
  groupId: string
  query: string
  scope: SearchScope
  filters: SearchFilters
  options: Required<SearchMatchOptions>
  revision: string
  totalBlocks: number
  totalMatches: number
  counts: Record<SearchCategory, SearchCategoryCount>
  items: SearchHit[]
  nextCursor: string | null
  hasMore: boolean
  engine: SearchEngineMode
  indexStatus: SearchIndexStatus
  facets: SearchFacets
  durationMs: number
}

export interface SearchFacetsResponse {
  groupId: string
  revision: string
  facets: SearchFacets
}

export interface SearchErrorBody {
  error: string
  stale?: boolean
  revision?: string
}

export const SEARCH_CATEGORIES: readonly SearchCategory[] = ['concept', 'research', 'reader', 'note', 'source'] as const

export const SEARCH_CATEGORY_LABELS: Record<SearchCategory, string> = {
  reader: '读本',
  source: '原著',
  concept: '概念',
  note: '笔记',
  research: '研究资料',
}
