import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Filter, RotateCcw, Search, X } from 'lucide-react'
import type { SearchProps } from '../../shared/location'
import { RESEARCH_KIND_LABELS, RESEARCH_KINDS } from '../../shared/archive'
import {
  SEARCH_CATEGORIES,
  SEARCH_CATEGORY_LABELS,
  SEARCH_DEFAULT_LIMIT,
  type SearchCategory,
  type SearchFacets,
  type SearchFilters,
  type SearchHit,
  type SearchMatch,
  type SearchResponse,
  type SearchScope,
} from '../../shared/search'
import { fetchSearch, fetchSearchFacets, SearchApiError } from './api'
import './search.css'

const DEBOUNCE_MS = 180
const MAX_INLINE_OCCURRENCE_CHIPS = 8

function defaultFacetsFromGroup(group: SearchProps['group']): SearchFacets {
  return {
    books: group.books.map(book => ({ id: book.id, title: book.title, author: book.author })),
    sources: [],
    chapters: group.chapters.map(chapter => ({ id: chapter.id, title: chapter.title })),
    tags: [],
    hasConcepts: group.format !== 'report' && group.concepts.length > 0,
    noteCount: 0,
    hasResearch: group.hasResearch === true,
    researchEntries: [],
  }
}

const RESEARCH_KIND_OPTIONS = RESEARCH_KINDS.map(value => ({ value, label: RESEARCH_KIND_LABELS[value] }))

function countActiveFilters(filters: SearchFilters): number {
  let count = 0
  if (filters.bookId) count++
  if (filters.sourceId) count++
  if (filters.chapterId) count++
  if (filters.tag) count++
  if (filters.researchKind) count++
  if (filters.relation) count++
  return count
}

function sanitizeFiltersForScope(scope: SearchScope, filters: SearchFilters): SearchFilters {
  if (scope === 'all') return { ...filters }
  if (scope === 'research') {
    const next: SearchFilters = {}
    if (filters.bookId) next.bookId = filters.bookId
    if (filters.researchKind) next.researchKind = filters.researchKind
    if (filters.relation) next.relation = filters.relation
    return next
  }
  if (scope === 'reader') return filters.chapterId ? { chapterId: filters.chapterId } : {}
  if (scope === 'source') {
    const next: SearchFilters = {}
    if (filters.bookId) next.bookId = filters.bookId
    if (filters.sourceId) next.sourceId = filters.sourceId
    return next
  }
  if (scope === 'concept') return filters.bookId ? { bookId: filters.bookId } : {}
  return filters.tag ? { tag: filters.tag } : {}
}

function renderSnippet(snippet: string, from: number, to: number): ReactNode {
  const safeFrom = Math.max(0, Math.min(from, snippet.length))
  const safeTo = Math.max(safeFrom, Math.min(to, snippet.length))
  if (safeTo <= safeFrom) return snippet
  return (
    <>
      {snippet.slice(0, safeFrom)}
      <mark className="zs-mark">{snippet.slice(safeFrom, safeTo)}</mark>
      {snippet.slice(safeTo)}
    </>
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

export function SearchPanel({ group, visible, revision, onClose, onVisit }: SearchProps) {
  const [inputText, setInputText] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [scope, setScope] = useState<SearchScope>('all')
  const [filters, setFilters] = useState<SearchFilters>({})
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [ignoreCase, setIgnoreCase] = useState(false)
  const [zhVariant, setZhVariant] = useState(false)
  const [facets, setFacets] = useState<SearchFacets>(() => defaultFacetsFromGroup(group))
  const [response, setResponse] = useState<SearchResponse | null>(null)
  const [items, setItems] = useState<SearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [activeHitId, setActiveHitId] = useState('')
  const [occIndexByHit, setOccIndexByHit] = useState<Record<string, number>>({})

  const panelRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  const savedScrollRef = useRef(0)
  const lastFocusKeyRef = useRef<string | null>(null)
  const wasVisibleRef = useRef(false)
  const composingRef = useRef(false)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const searchAbortRef = useRef<AbortController | null>(null)
  const facetsAbortRef = useRef<AbortController | null>(null)
  const searchSeqRef = useRef(0)
  const resumeSearchRef = useRef(false)
  const scrollFrame = useRef(0)
  const prevGroupIdRef = useRef(group.id)
  const prevRevisionRef = useRef(revision)

  // Keep latest state in ref for revision refresh and retry callbacks without stale closures.
  const queryStateRef = useRef({
    groupId: group.id,
    inputText,
    submittedQuery,
    scope,
    filters,
    ignoreCase,
    zhVariant,
  })
  queryStateRef.current = {
    groupId: group.id,
    inputText,
    submittedQuery,
    scope,
    filters,
    ignoreCase,
    zhVariant,
  }

  const cancelSearch = useCallback(() => {
    clearTimeout(debounceTimerRef.current)
    debounceTimerRef.current = undefined
    cancelAnimationFrame(scrollFrame.current)
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    searchSeqRef.current++
  }, [])

  const loadFacets = useCallback(async (targetGroupId: string) => {
    facetsAbortRef.current?.abort()
    const controller = new AbortController()
    facetsAbortRef.current = controller
    try {
      const data = await fetchSearchFacets(targetGroupId, controller.signal)
      if (!controller.signal.aborted && queryStateRef.current.groupId === targetGroupId) {
        setFacets(data.facets)
      }
    } catch {
      // Facets fall back to group prop metadata when offline or interrupted.
    }
  }, [])

  const executeSearch = useCallback(
    async (
      rawQuery: string,
      nextScope: SearchScope,
      nextFilters: SearchFilters,
      nextIgnoreCase: boolean,
      nextZhVariant: boolean,
      opts?: { preserveScroll?: boolean; noticeMessage?: string; staleRetries?: number },
    ) => {
      const trimmed = rawQuery.trim()
      cancelSearch()
      if (!trimmed) {
        setSubmittedQuery('')
        setResponse(null)
        setItems([])
        setLoading(false)
        setLoadingMore(false)
        setError('')
        setNotice('')
        return
      }

      const seq = searchSeqRef.current
      const targetGroupId = queryStateRef.current.groupId
      const controller = new AbortController()
      searchAbortRef.current = controller

      setSubmittedQuery(trimmed)
      setLoading(true)
      setLoadingMore(false)
      setError('')
      setNotice(opts?.noticeMessage ?? '')

      try {
        const data = await fetchSearch(
          targetGroupId,
          {
            query: trimmed,
            scope: nextScope,
            filters: nextFilters,
            options: { ignoreCase: nextIgnoreCase, zhVariant: nextZhVariant },
            limit: SEARCH_DEFAULT_LIMIT,
          },
          controller.signal,
        )
        if (seq !== searchSeqRef.current || controller.signal.aborted) return
        setResponse(data)
        setItems(data.items)
        setFacets(data.facets)
        setOccIndexByHit({})
        setError('')
        if (!opts?.preserveScroll) {
          savedScrollRef.current = 0
          if (resultsRef.current) resultsRef.current.scrollTop = 0
        } else if (resultsRef.current) {
          const targetTop = savedScrollRef.current
          scrollFrame.current = requestAnimationFrame(() => {
            if (resultsRef.current) {
              const maxScroll = Math.max(0, resultsRef.current.scrollHeight - resultsRef.current.clientHeight)
              const clamped = Math.min(targetTop, maxScroll)
              resultsRef.current.scrollTop = clamped
              savedScrollRef.current = clamped
            }
          })
        }
      } catch (failure) {
        if (seq !== searchSeqRef.current || controller.signal.aborted || isAbortError(failure)) return
        const retries = opts?.staleRetries ?? 0
        if (failure instanceof SearchApiError && failure.stale && retries < 2) {
          void executeSearch(trimmed, nextScope, nextFilters, nextIgnoreCase, nextZhVariant, {
            preserveScroll: opts?.preserveScroll,
            noticeMessage: '书组内容已更新，已重新加载最新结果。',
            staleRetries: retries + 1,
          })
          return
        }
        setError(failure instanceof Error ? failure.message : '检索失败，请重试。')
      } finally {
        if (searchAbortRef.current === controller) searchAbortRef.current = null
        if (seq === searchSeqRef.current && !controller.signal.aborted) {
          setLoading(false)
        }
      }
    },
    [cancelSearch],
  )

  // Reset all in-memory state when switching to a different book group (zero cross-group leakage).
  useEffect(() => {
    if (prevGroupIdRef.current === group.id) return
    prevGroupIdRef.current = group.id
    prevRevisionRef.current = revision
    resumeSearchRef.current = false
    cancelSearch()
    facetsAbortRef.current?.abort()
    setInputText('')
    setSubmittedQuery('')
    setScope('all')
    setFilters({})
    setFiltersOpen(false)
    setIgnoreCase(false)
    setZhVariant(false)
    setFacets(defaultFacetsFromGroup(group))
    setResponse(null)
    setItems([])
    setLoading(false)
    setLoadingMore(false)
    setError('')
    setNotice('')
    setActiveHitId('')
    setOccIndexByHit({})
    savedScrollRef.current = 0
    lastFocusKeyRef.current = null
    if (resultsRef.current) resultsRef.current.scrollTop = 0
  }, [group, revision, cancelSearch])

  useEffect(() => {
    if (!visible) return
    void loadFacets(group.id)
    return () => facetsAbortRef.current?.abort()
  }, [group.id, visible, revision, loadFacets])

  useEffect(() => {
    if (!visible) return
    return () => {
      resumeSearchRef.current = Boolean(debounceTimerRef.current || searchAbortRef.current)
      cancelSearch()
    }
  }, [group.id, visible, cancelSearch])

  // Refresh facets and active query whenever parent bumps `revision` (rewrite, undo, note edit/delete/private).
  useEffect(() => {
    if (!visible || (prevRevisionRef.current === revision && !resumeSearchRef.current)) return
    prevRevisionRef.current = revision
    resumeSearchRef.current = false
    const state = queryStateRef.current
    const activeQuery = state.inputText.trim() || state.submittedQuery.trim()
    if (activeQuery) {
      void executeSearch(activeQuery, state.scope, state.filters, state.ignoreCase, state.zhVariant, {
        preserveScroll: true,
      })
    }
  }, [revision, visible, executeSearch])

  // Snapshot live scrollTop before React commits display:none when transitioning visible true -> false.
  if (wasVisibleRef.current && !visible && resultsRef.current && resultsRef.current.clientHeight > 0) {
    savedScrollRef.current = resultsRef.current.scrollTop
  }

  // Restore scrollTop and focus seamlessly when `visible` transitions false -> true.
  useLayoutEffect(() => {
    const justOpened = visible && !wasVisibleRef.current
    wasVisibleRef.current = visible
    if (!justOpened) return

    const savedScroll = savedScrollRef.current
    if (resultsRef.current) {
      resultsRef.current.scrollTop = savedScroll
    }

    const panel = panelRef.current
    const focusKey = lastFocusKeyRef.current
    const savedTarget = focusKey
      ? panel?.querySelector<HTMLElement>(`[data-zs-focus="${CSS.escape(focusKey)}"]`)
      : null
    if (savedTarget && !savedTarget.hasAttribute('disabled')) {
      savedTarget.focus({ preventScroll: true })
    } else {
      inputRef.current?.focus({ preventScroll: true })
    }

    // Re-apply scrollTop after first paint in case flex layout measured after display:none -> flex.
    const frameId = requestAnimationFrame(() => {
      if (resultsRef.current && savedScroll > 0) {
        const maxScroll = Math.max(0, resultsRef.current.scrollHeight - resultsRef.current.clientHeight)
        const clamped = Math.min(savedScroll, maxScroll)
        if (Math.abs(resultsRef.current.scrollTop - clamped) > 1) {
          resultsRef.current.scrollTop = clamped
        }
      }
    })
    return () => cancelAnimationFrame(frameId)
  }, [visible])

  const scheduleDebouncedSearch = useCallback(
    (nextText: string, nextScope: SearchScope, nextFilters: SearchFilters, nextIgnoreCase: boolean, nextZhVariant: boolean) => {
      clearTimeout(debounceTimerRef.current)
      if (!nextText.trim()) {
        cancelSearch()
        setSubmittedQuery('')
        setResponse(null)
        setItems([])
        setLoading(false)
        setLoadingMore(false)
        setError('')
        setNotice('')
        return
      }
      debounceTimerRef.current = setTimeout(() => {
        void executeSearch(nextText, nextScope, nextFilters, nextIgnoreCase, nextZhVariant)
      }, DEBOUNCE_MS)
    },
    [cancelSearch, executeSearch],
  )

  function handleInputChange(nextValue: string) {
    setInputText(nextValue)
    if (composingRef.current) return
    scheduleDebouncedSearch(nextValue, scope, filters, ignoreCase, zhVariant)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (composingRef.current) return
    const trimmed = inputText.trim()
    if (!trimmed) return
    void executeSearch(trimmed, scope, filters, ignoreCase, zhVariant)
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingRef.current) {
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const trimmed = inputText.trim()
      if (trimmed) {
        void executeSearch(trimmed, scope, filters, ignoreCase, zhVariant)
      }
    }
  }

  function handleClearInput() {
    setInputText('')
    cancelSearch()
    setSubmittedQuery('')
    setResponse(null)
    setItems([])
    setLoading(false)
    setLoadingMore(false)
    setError('')
    setNotice('')
    setActiveHitId('')
    savedScrollRef.current = 0
    if (resultsRef.current) resultsRef.current.scrollTop = 0
    inputRef.current?.focus({ preventScroll: true })
  }

  function handleScopeChange(nextScope: SearchScope) {
    const nextFilters = sanitizeFiltersForScope(nextScope, filters)
    setScope(nextScope)
    setFilters(nextFilters)
    if (inputText.trim()) {
      void executeSearch(inputText, nextScope, nextFilters, ignoreCase, zhVariant)
    }
  }

  function handleFilterChange(patch: Partial<SearchFilters>) {
    const nextFilters: SearchFilters = { ...filters, ...patch }
    if (!nextFilters.bookId) delete nextFilters.bookId
    if (!nextFilters.sourceId) delete nextFilters.sourceId
    if (!nextFilters.chapterId) delete nextFilters.chapterId
    if (!nextFilters.tag) delete nextFilters.tag
    if (!nextFilters.researchKind) delete nextFilters.researchKind
    if (!nextFilters.relation) delete nextFilters.relation

    // If book filter changed, clear incompatible source volume filter.
    if ('bookId' in patch && nextFilters.bookId && nextFilters.sourceId) {
      const selectedSource = facets.sources.find(src => src.id === nextFilters.sourceId)
      if (selectedSource && selectedSource.bookId !== nextFilters.bookId) {
        delete nextFilters.sourceId
      }
    }
    if ('bookId' in patch && nextFilters.bookId && nextFilters.relation) {
      const related = facets.researchEntries.find(entry => entry.id === nextFilters.relation)
      if (related && related.bookIds.length > 0 && !related.bookIds.includes(nextFilters.bookId)) {
        delete nextFilters.relation
      }
    }

    setFilters(nextFilters)
    if (inputText.trim()) {
      void executeSearch(inputText, scope, nextFilters, ignoreCase, zhVariant)
    }
  }

  function handleResetFilters() {
    setFilters({})
    if (inputText.trim()) {
      void executeSearch(inputText, scope, {}, ignoreCase, zhVariant)
    }
  }

  function handleToggleIgnoreCase() {
    const next = !ignoreCase
    setIgnoreCase(next)
    if (inputText.trim()) {
      void executeSearch(inputText, scope, filters, next, zhVariant)
    }
  }

  function handleToggleZhVariant() {
    const next = !zhVariant
    setZhVariant(next)
    if (inputText.trim()) {
      void executeSearch(inputText, scope, filters, ignoreCase, next)
    }
  }

  async function handleLoadMore() {
    if (!response?.nextCursor || loading || loadingMore) return
    const seq = searchSeqRef.current
    const controller = new AbortController()
    searchAbortRef.current = controller
    setLoadingMore(true)
    setError('')
    setNotice('')

    try {
      const nextPage = await fetchSearch(
        group.id,
        {
          query: response.query,
          scope: response.scope,
          filters: response.filters,
          options: response.options,
          cursor: response.nextCursor,
          limit: SEARCH_DEFAULT_LIMIT,
        },
        controller.signal,
      )
      if (seq !== searchSeqRef.current || controller.signal.aborted) return
      setResponse(nextPage)
      setFacets(nextPage.facets)
      setItems(prev => {
        const seen = new Set(prev.map(hit => hit.id))
        const appended = nextPage.items.filter(hit => !seen.has(hit.id))
        return [...prev, ...appended]
      })
    } catch (failure) {
      if (seq !== searchSeqRef.current || controller.signal.aborted || isAbortError(failure)) return
      if (failure instanceof SearchApiError && failure.stale) {
        // Cursor expired because content changed: transparently reload from page 1.
        void executeSearch(response.query, response.scope, response.filters, response.options.ignoreCase, response.options.zhVariant, {
          noticeMessage: '书组内容已更新，已重新加载最新结果。',
        })
        return
      }
      setError(failure instanceof Error ? failure.message : '加载更多结果失败，请重试。')
    } finally {
      if (searchAbortRef.current === controller) searchAbortRef.current = null
      if (seq === searchSeqRef.current && !controller.signal.aborted) {
        setLoadingMore(false)
      }
    }
  }

  function handleVisitHit(hit: SearchHit, occIndex: number) {
    const match: SearchMatch | undefined = hit.matches[occIndex] ?? hit.matches[0]
    setActiveHitId(hit.id)
    setOccIndexByHit(prev => (prev[hit.id] === occIndex ? prev : { ...prev, [hit.id]: occIndex }))
    onVisit(match ? match.target : hit.target)
  }

  const availableScopes = useMemo<{ value: SearchScope; label: string; count?: number }[]>(() => {
    const counts = response?.counts
    const list: { value: SearchScope; label: string; count?: number }[] = [
      { value: 'all', label: '全部', count: response?.totalBlocks },
      { value: 'reader', label: '读本', count: counts?.reader.blocks },
      { value: 'source', label: '原著', count: counts?.source.blocks },
    ]
    if (facets.hasConcepts || scope === 'concept') {
      list.push({ value: 'concept', label: '概念', count: counts?.concept.blocks })
    }
    if (facets.hasResearch || scope === 'research') {
      list.push({ value: 'research', label: '研究资料', count: counts?.research.blocks })
    }
    list.push({ value: 'note', label: '笔记', count: counts?.note.blocks })
    return list
  }, [facets.hasConcepts, facets.hasResearch, response, scope])

  const filteredSources = useMemo(() => {
    if (!filters.bookId) return facets.sources
    return facets.sources.filter(src => src.bookId === filters.bookId)
  }, [facets.sources, filters.bookId])

  const activeFilterCount = countActiveFilters(filters)

  const groupedSections = useMemo(() => {
    if (scope !== 'all') return null
    const map = new Map<SearchCategory, SearchHit[]>()
    for (const category of SEARCH_CATEGORIES) map.set(category, [])
    for (const hit of items) map.get(hit.category)?.push(hit)
    return SEARCH_CATEGORIES
      .map(category => ({
        category,
        label: SEARCH_CATEGORY_LABELS[category],
        hits: map.get(category) ?? [],
        count: response?.counts[category] ?? { blocks: 0, matches: 0 },
      }))
      .filter(section => section.hits.length > 0)
  }, [scope, items, response])

  const showBookFilter = (scope === 'all' || scope === 'source' || scope === 'concept' || scope === 'research') && facets.books.length > 0
  const showSourceFilter = (scope === 'all' || scope === 'source') && filteredSources.length > 0
  const showChapterFilter = (scope === 'all' || scope === 'reader') && facets.chapters.length > 0
  const showTagFilter = (scope === 'all' || scope === 'note') && facets.tags.length > 0
  const showResearchFilters = (scope === 'all' || scope === 'research') && (facets.hasResearch || scope === 'research')
  const researchKindOptions = RESEARCH_KIND_OPTIONS.filter(item =>
    facets.researchEntries.some(entry => entry.kind === item.value))
  const relationOptions = facets.researchEntries.filter(entry =>
    !filters.bookId || entry.bookIds.length === 0 || entry.bookIds.includes(filters.bookId))
  const hasAnyFilterControl = showBookFilter || showSourceFilter || showChapterFilter || showTagFilter || showResearchFilters

  function renderHitCard(hit: SearchHit) {
    const occIndex = Math.min(occIndexByHit[hit.id] ?? 0, Math.max(0, hit.matches.length - 1))
    const currentMatch = hit.matches[occIndex]
    const snippet = currentMatch ? currentMatch.snippet : hit.snippet
    const highlightFrom = currentMatch ? currentMatch.highlightFrom : hit.highlightFrom
    const highlightTo = currentMatch ? currentMatch.highlightTo : hit.highlightTo
    const mapped = currentMatch ? currentMatch.mapped : hit.mapped
    const isActive = activeHitId === hit.id
    const categoryLabel = SEARCH_CATEGORY_LABELS[hit.category]
    const hasMultiple = hit.matches.length > 1
    const showNavArrows = hit.matches.length > MAX_INLINE_OCCURRENCE_CHIPS

    let chipStart = 0
    let chipEnd = hit.matches.length
    if (showNavArrows) {
      chipStart = Math.max(0, Math.min(occIndex - 2, hit.matches.length - MAX_INLINE_OCCURRENCE_CHIPS))
      chipEnd = Math.min(hit.matches.length, chipStart + MAX_INLINE_OCCURRENCE_CHIPS)
    }

    return (
      <li key={hit.id} className={`zs-hit${isActive ? ' zs-hit-active' : ''}`} data-zs-hit={hit.id}>
        <button
          type="button"
          className="zs-hit-main"
          data-zs-focus={`hit:${hit.id}`}
          onClick={() => handleVisitHit(hit, occIndex)}
        >
          <div className="zs-hit-meta">
            <span className={`zs-cat-tag zs-cat-${hit.category}`}>{categoryLabel}</span>
            <span className="zs-hit-title">{hit.title}</span>
            {!mapped && <span className="zs-unmapped-tag">相关结果</span>}
            {hit.matchCount > 1 && <span className="zs-hit-count">{hit.matchCount} 处</span>}
          </div>
          {hit.subtitle && <div className="zs-hit-sub">{hit.subtitle}</div>}
          <p className="zs-snippet">{renderSnippet(snippet, highlightFrom, highlightTo)}</p>
        </button>

        {hasMultiple && (
          <div className="zs-occ-bar" role="group" aria-label={`本段 ${hit.matchCount} 处命中位置`}>
            <span className="zs-occ-label">
              本段 {hit.matchCount} 处{hit.matchesTruncated ? `（前 ${hit.matches.length} 处）` : ''}
            </span>
            {showNavArrows && (
              <button
                type="button"
                className="zs-occ-btn"
                aria-label="上一处命中"
                disabled={occIndex <= 0}
                onClick={() => handleVisitHit(hit, Math.max(0, occIndex - 1))}
              >
                <ChevronLeft size={13} />
              </button>
            )}
            {hit.matches.slice(chipStart, chipEnd).map((_, offsetIdx) => {
              const idx = chipStart + offsetIdx
              return (
                <button
                  key={idx}
                  type="button"
                  className="zs-occ-btn"
                  data-zs-focus={`occ:${hit.id}:${idx}`}
                  aria-pressed={idx === occIndex}
                  aria-label={`定位第 ${idx + 1} 处命中`}
                  onClick={() => handleVisitHit(hit, idx)}
                >
                  第 {idx + 1} 处
                </button>
              )
            })}
            {showNavArrows && (
              <button
                type="button"
                className="zs-occ-btn"
                aria-label="下一处命中"
                disabled={occIndex >= hit.matches.length - 1}
                onClick={() => handleVisitHit(hit, Math.min(hit.matches.length - 1, occIndex + 1))}
              >
                <ChevronRight size={13} />
              </button>
            )}
          </div>
        )}
      </li>
    )
  }

  return (
    <section
      ref={panelRef}
      className="zs-panel"
      aria-label="全文检索"
      hidden={!visible}
      aria-hidden={!visible || undefined}
      onFocusCapture={event => {
        if (!visible) return
        if (resultsRef.current && resultsRef.current.clientHeight > 0) {
          savedScrollRef.current = resultsRef.current.scrollTop
        }
        const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-zs-focus]') : null
        if (target?.dataset.zsFocus) lastFocusKeyRef.current = target.dataset.zsFocus
      }}
    >
      <header className="zs-header">
        <div className="zs-title">
          <span className="zs-title-icon" aria-hidden="true">
            <Search size={16} />
          </span>
          <div className="zs-title-text">
            <strong>全文检索</strong>
            <small title={group.title}>{group.title}</small>
          </div>
        </div>
        <button
          type="button"
          className="zs-icon-btn"
          aria-label="关闭全文检索"
          data-zs-focus="close"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </header>

      <div className="zs-controls">
        <form className="zs-form" role="search" onSubmit={handleSubmit}>
          <div className="zs-input-wrap">
            <Search size={15} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              className="zs-input"
              data-zs-focus="input"
              aria-label="搜索当前书组"
              placeholder={facets.hasResearch || group.hasResearch ? '搜索读本、原著、概念、研究资料、笔记…' : '搜索读本、原著、概念、笔记…'}
              value={inputText}
              onChange={event => handleInputChange(event.target.value)}
              onKeyDown={handleInputKeyDown}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={event => {
                composingRef.current = false
                scheduleDebouncedSearch(event.currentTarget.value, scope, filters, ignoreCase, zhVariant)
              }}
              autoComplete="off"
              spellCheck={false}
            />
            {inputText && (
              <button
                type="button"
                className="zs-clear-btn"
                aria-label="清除搜索词"
                data-zs-focus="clear"
                onClick={handleClearInput}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="zs-submit-btn"
            data-zs-focus="submit"
            disabled={!inputText.trim() || loading}
          >
            搜索
          </button>
        </form>

        <div className="zs-scopes" role="group" aria-label="检索范围">
          {availableScopes.map(item => (
            <button
              key={item.value}
              type="button"
              className="zs-scope-btn"
              data-zs-focus={`scope:${item.value}`}
              aria-pressed={scope === item.value}
              onClick={() => handleScopeChange(item.value)}
            >
              <span>{item.label}</span>
              {submittedQuery && item.count !== undefined && (
                <span className="zs-scope-count">{item.count.toLocaleString('zh-CN')}</span>
              )}
            </button>
          ))}
        </div>

        <div className="zs-option-row" role="group" aria-label="匹配选项">
          <button
            type="button"
            className="zs-toggle-btn"
            data-zs-focus="opt:case"
            aria-pressed={ignoreCase}
            onClick={handleToggleIgnoreCase}
          >
            忽略大小写
          </button>
          <button
            type="button"
            className="zs-toggle-btn"
            data-zs-focus="opt:zh"
            aria-pressed={zhVariant}
            onClick={handleToggleZhVariant}
          >
            简繁互通
          </button>
          {hasAnyFilterControl && (
            <button
              type="button"
              className="zs-toggle-btn zs-filter-toggle"
              data-zs-focus="opt:filters"
              aria-expanded={filtersOpen}
              aria-pressed={filtersOpen || activeFilterCount > 0}
              onClick={() => setFiltersOpen(open => !open)}
            >
              <Filter size={13} aria-hidden="true" />
              <span>筛选</span>
              {activeFilterCount > 0 && <span className="zs-filter-badge">{activeFilterCount}</span>}
            </button>
          )}
        </div>

        {filtersOpen && hasAnyFilterControl && (
          <div className="zs-filters" role="group" aria-label="筛选条件">
            {showBookFilter && (
              <label className="zs-filter-field">
                <span>原著书目</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:book"
                  aria-label="按原著书目筛选"
                  value={filters.bookId ?? ''}
                  onChange={event => handleFilterChange({ bookId: event.target.value || undefined })}
                >
                  <option value="">全部书目</option>
                  {facets.books.map(book => (
                    <option key={book.id} value={book.id}>
                      {book.title}{book.author ? ` · ${book.author}` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showSourceFilter && (
              <label className="zs-filter-field">
                <span>原著卷册</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:source"
                  aria-label="按原著卷册筛选"
                  value={filters.sourceId ?? ''}
                  onChange={event => handleFilterChange({ sourceId: event.target.value || undefined })}
                >
                  <option value="">全部卷册</option>
                  {filteredSources.map(src => (
                    <option key={src.id} value={src.id}>
                      {src.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showChapterFilter && (
              <label className="zs-filter-field">
                <span>读本章节</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:chapter"
                  aria-label="按读本章节筛选"
                  value={filters.chapterId ?? ''}
                  onChange={event => handleFilterChange({ chapterId: event.target.value || undefined })}
                >
                  <option value="">全部章节</option>
                  {facets.chapters.map(chapter => (
                    <option key={chapter.id} value={chapter.id}>
                      {chapter.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showResearchFilters && researchKindOptions.length > 0 && (
              <label className="zs-filter-field">
                <span>资料类型</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:kind"
                  aria-label="按研究资料类型筛选"
                  value={filters.researchKind ?? ''}
                  onChange={event => handleFilterChange({
                    researchKind: (event.target.value || undefined) as SearchFilters['researchKind'],
                  })}
                >
                  <option value="">全部类型</option>
                  {researchKindOptions.map(item => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </select>
              </label>
            )}
            {showResearchFilters && relationOptions.length > 0 && (
              <label className="zs-filter-field">
                <span>关联条目</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:relation"
                  aria-label="按关联的研究条目筛选"
                  value={filters.relation ?? ''}
                  onChange={event => handleFilterChange({ relation: event.target.value || undefined })}
                >
                  <option value="">全部关联</option>
                  {relationOptions.map(entry => (
                    <option key={entry.id} value={entry.id}>
                      {RESEARCH_KIND_LABELS[entry.kind]} · {entry.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showTagFilter && (
              <label className="zs-filter-field">
                <span>笔记标签</span>
                <select
                  className="zs-select"
                  data-zs-focus="filter:tag"
                  aria-label="按笔记标签筛选"
                  value={filters.tag ?? ''}
                  onChange={event => handleFilterChange({ tag: event.target.value || undefined })}
                >
                  <option value="">全部标签</option>
                  {facets.tags.map(tag => (
                    <option key={tag} value={tag}>
                      #{tag}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {activeFilterCount > 0 && (
              <div className="zs-filter-actions">
                <button
                  type="button"
                  className="zs-btn zs-btn-quiet"
                  data-zs-focus="filter:reset"
                  onClick={handleResetFilters}
                >
                  <RotateCcw size={13} />
                  重置筛选
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {submittedQuery && response && (
        <div className="zs-status-bar" role="status" aria-live="polite">
          <span>
            共 <strong>{response.totalMatches.toLocaleString('zh-CN')}</strong> 处命中 ·{' '}
            <strong>{response.totalBlocks.toLocaleString('zh-CN')}</strong> 段
          </span>
          {response.indexStatus === 'building' && (
            <span className="zs-status-note">索引构建中，已用逐块扫描</span>
          )}
          {response.indexStatus === 'fallback' && (
            <span className="zs-status-note">已切换逐块扫描兜底</span>
          )}
        </div>
      )}

      <div
        ref={resultsRef}
        className="zs-results"
        aria-label="检索结果列表"
        onScroll={event => {
          const el = event.currentTarget
          if (visible && el.clientHeight > 0 && el.scrollHeight > el.clientHeight) {
            savedScrollRef.current = el.scrollTop
          }
        }}
      >
        {notice && (
          <div className="zs-notice" role="status">
            {notice}
          </div>
        )}

        {error && (
          <div className="zs-trouble" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="zs-btn zs-btn-quiet"
              data-zs-focus="retry"
              onClick={() => {
                const activeQuery = inputText.trim() || submittedQuery
                if (activeQuery) {
                  void executeSearch(activeQuery, scope, filters, ignoreCase, zhVariant)
                }
              }}
            >
              重试
            </button>
          </div>
        )}

        {loading && (
          <div className="zs-loading" role="status">
            正在当前书组中检索…
          </div>
        )}

        {!submittedQuery && !loading && !error && (
          <div className="zs-empty">
            <div className="zs-empty-title">在当前书组内离线全文检索</div>
            <p>
              支持查找读本正文、原著原文{facets.hasConcepts ? '、概念释义' : ''}与普通个人笔记。
              支持单字、标点、重复出现逐处定位，以及大小写与简繁互通。
            </p>
            <p>私密笔记与回收站内容不会出现在普通检索中。</p>
          </div>
        )}

        {submittedQuery && !loading && response && items.length === 0 && !error && (
          <div className="zs-empty" role="status">
            <div className="zs-empty-title">未找到与「{response.query}」匹配的内容</div>
            <p>当前条件已保留，可以放宽范围、切换简繁互通或调整筛选条件。</p>
            <div className="zs-empty-tips">
              {scope !== 'all' && (
                <button type="button" className="zs-btn" onClick={() => handleScopeChange('all')}>
                  切换为全部范围
                </button>
              )}
              {activeFilterCount > 0 && (
                <button type="button" className="zs-btn" onClick={handleResetFilters}>
                  清除筛选条件
                </button>
              )}
              {!zhVariant && (
                <button type="button" className="zs-btn" onClick={handleToggleZhVariant}>
                  开启简繁互通
                </button>
              )}
              {!ignoreCase && (
                <button type="button" className="zs-btn" onClick={handleToggleIgnoreCase}>
                  开启忽略大小写
                </button>
              )}
            </div>
          </div>
        )}

        {groupedSections
          ? groupedSections.map(section => (
              <div key={section.category} className="zs-section" data-zs-section={section.category}>
                <div className="zs-section-head">
                  <div className="zs-section-title">
                    <span>{section.label}</span>
                    <small>
                      {section.count.blocks.toLocaleString('zh-CN')} 段 / {section.count.matches.toLocaleString('zh-CN')} 处
                    </small>
                  </div>
                  {section.count.blocks > section.hits.length && (
                    <button
                      type="button"
                      className="zs-btn zs-btn-quiet"
                      data-zs-focus={`only:${section.category}`}
                      onClick={() => handleScopeChange(section.category)}
                    >
                      只看{section.label}
                    </button>
                  )}
                </div>
                <ul className="zs-list">{section.hits.map(renderHitCard)}</ul>
              </div>
            ))
          : items.length > 0 && <ul className="zs-list">{items.map(renderHitCard)}</ul>}

        {response?.hasMore && response.nextCursor && (
          <div className="zs-load-more">
            <button
              type="button"
              className="zs-btn"
              data-zs-focus="load-more"
              disabled={loading || loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore
                ? '正在加载更多…'
                : `加载更多（已显示 ${items.length.toLocaleString('zh-CN')} / ${response.totalBlocks.toLocaleString('zh-CN')} 段）`}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
