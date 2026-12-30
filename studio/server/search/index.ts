import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { GetBundle, NoteSearchRow } from '../../shared/location.js'
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_QUERY_LENGTH,
  type SearchErrorBody,
  type SearchFacetsResponse,
  type SearchResponse,
} from '../../shared/search.js'
import { SearchClient, type SearchClientOptions } from './client.js'
import { SearchAbortedError } from './engine.js'
import { normalizeOptions } from './normalize.js'
import {
  buildFacets,
  cleanFilters,
  computeContentRevision,
  computeDynamicRevision,
  computeSourceRevision,
  validateCursor,
} from './revision.js'
import { projectResearch, researchEnabled } from './research.js'

export type SearchServiceOptions = SearchClientOptions

export interface SearchHandle {
  /** Resolved derived FTS5 index directory when disk persistence is enabled, or null for in-memory mode. */
  readonly indexDir: string | null
  /** Clears worker/fallback memory cache and deletes persisted derived index files for a removed or hidden group. */
  evict(groupId: string): void
  close(): Promise<void>
}

const searchRequestSchema = z.object({
  query: z.string(),
  scope: z.enum(['all', 'reader', 'source', 'concept', 'note', 'research']).optional().default('all'),
  filters: z
    .object({
      bookId: z.string().max(200).optional(),
      sourceId: z.string().max(200).optional(),
      chapterId: z.string().max(200).optional(),
      tag: z.string().max(120).optional(),
      researchKind: z.enum(['book', 'concept', 'topic', 'overview']).optional(),
      relation: z.string().max(200).optional(),
    })
    .optional(),
  options: z
    .object({
      ignoreCase: z.boolean().optional(),
      zhVariant: z.boolean().optional(),
    })
    .optional(),
  cursor: z.string().max(4096).optional(),
  limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
})

const MISSING_GROUP: SearchErrorBody = { error: '找不到这份阅读资料，请返回书架重试。' }

/**
 * Registers P5.3 full-text search endpoints synchronously on Fastify.
 * Notes are injected exclusively via `getNotes(groupId)` (normal saved, non-trashed, non-private notes only);
 * this module never accesses the notes database directly and never falls back to Agent or QMD.
 */
export function registerSearch(
  app: FastifyInstance,
  getBundle: GetBundle,
  getNotes: (groupId: string) => NoteSearchRow[],
  options?: SearchServiceOptions,
): SearchHandle {
  const client = new SearchClient(options)
  app.addHook('onClose', async () => {
    await client.close()
  })

  type WithGroup = { Params: { groupId: string } }

  app.get<WithGroup>('/api/groups/:groupId/search/facets', async (req, res) => {
    const groupId = req.params.groupId
    const bundle = getBundle(groupId)
    if (!bundle) {
      client.evict(groupId, true)
      return res.code(404).send(MISSING_GROUP)
    }
    const notes = getNotes(groupId) ?? []
    const sourceRevision = computeSourceRevision(bundle.sources)
    const dynamicRevision = computeDynamicRevision(bundle, notes)
    const revision = computeContentRevision(sourceRevision, dynamicRevision)
    const facets = buildFacets(bundle, notes)
    return { groupId, revision, facets } satisfies SearchFacetsResponse
  })

  app.post<WithGroup>('/api/groups/:groupId/search', async (req, res) => {
    const groupId = req.params.groupId
    const bundle = getBundle(groupId)
    if (!bundle) {
      client.evict(groupId, true)
      return res.code(404).send(MISSING_GROUP)
    }

    const parsed = searchRequestSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.code(400).send({ error: '检索参数无效，请检查筛选条件后重试。' } satisfies SearchErrorBody)
    }

    const rawQuery = parsed.data.query
    const query = rawQuery.trim()
    if (!query) {
      return res.code(400).send({ error: '请输入要搜索的内容。' } satisfies SearchErrorBody)
    }
    if (query.length > SEARCH_MAX_QUERY_LENGTH) {
      return res.code(400).send({
        error: `搜索词不能超过 ${SEARCH_MAX_QUERY_LENGTH} 个字符。`,
      } satisfies SearchErrorBody)
    }

    const scope = parsed.data.scope
    const filters = cleanFilters(parsed.data.filters)
    const matchOptions = normalizeOptions(parsed.data.options)
    const limit = parsed.data.limit ?? SEARCH_DEFAULT_LIMIT

    const notes = getNotes(groupId) ?? []
    const sourceRevision = computeSourceRevision(bundle.sources)
    const dynamicRevision = computeDynamicRevision(bundle, notes)
    const revision = computeContentRevision(sourceRevision, dynamicRevision)
    const facets = buildFacets(bundle, notes)

    let offset = 0
    if (parsed.data.cursor !== undefined) {
      const checked = validateCursor(parsed.data.cursor, {
        groupId,
        query,
        scope,
        filters,
        options: matchOptions,
        revision,
      })
      if (!checked.ok) {
        if (checked.reason === 'stale') {
          return res.code(409).send({
            error: '书组内容已更新，请重新获取第一页检索结果。',
            stale: true,
            revision,
          } satisfies SearchErrorBody)
        }
        return res.code(400).send({ error: '检索游标无效，请重新搜索。' } satisfies SearchErrorBody)
      }
      offset = checked.offset
    }

    const controller = new AbortController()
    const onDisconnect = () => {
      if (!res.raw.writableEnded) controller.abort()
    }
    res.raw.once('close', onDisconnect)

    try {
      const result: SearchResponse = await client.search(
        {
          groupId,
          query,
          scope,
          filters,
          options: matchOptions,
          offset,
          limit,
          dynamic: {
            groupId,
            books: bundle.group.books,
            chapters: bundle.group.chapters,
            concepts: bundle.group.concepts,
            notes,
            research: researchEnabled(bundle.group.hasResearch, bundle.researchArchive)
              ? projectResearch(bundle.researchArchive)
              : [],
            facets,
            revision,
          },
        },
        sourceRevision,
        bundle.sources,
        controller.signal,
      )

      // Re-verify group existence, bundle identity, and live dynamic revision before emitting response.
      // Intercepts stale worker results if a note turned private/trashed, a paragraph was rewritten/undone,
      // or the group bundle was replaced/removed while the worker search was in flight.
      const latestBundle = getBundle(groupId)
      if (!latestBundle) {
        client.evict(groupId, true)
        if (!res.raw.writableEnded) return res.code(404).send(MISSING_GROUP)
        return
      }
      const latestNotes = getNotes(groupId) ?? []
      const latestDynamicRevision = computeDynamicRevision(latestBundle, latestNotes)
      if (latestBundle !== bundle || latestDynamicRevision !== dynamicRevision) {
        const latestSourceRevision =
          latestBundle === bundle ? sourceRevision : computeSourceRevision(latestBundle.sources)
        if (latestSourceRevision !== sourceRevision) {
          client.evict(groupId, true)
        }
        const latestRevision = computeContentRevision(latestSourceRevision, latestDynamicRevision)
        if (!res.raw.writableEnded) {
          return res.code(409).send({
            error: '书组内容已更新，请重新获取最新检索结果。',
            stale: true,
            revision: latestRevision,
          } satisfies SearchErrorBody)
        }
        return
      }

      return result
    } catch (error) {
      if (error instanceof SearchAbortedError || controller.signal.aborted) {
        return
      }
      if (!res.raw.writableEnded) {
        return res.code(500).send({ error: '全文检索暂时无法完成，请重试。' } satisfies SearchErrorBody)
      }
    } finally {
      res.raw.off('close', onDisconnect)
    }
  })

  return {
    indexDir: options?.indexDir ?? null,
    evict: (groupId: string) => client.evict(groupId, true),
    close: () => client.close(),
  }
}

export { SearchEngine, SearchAbortedError } from './engine.js'
export { normalizeText, normalizeWithMap, findBlockMatches, buildSnippet } from './normalize.js'
export { groupIndexFilePath, removeGroupIndexFiles } from './fts.js'
