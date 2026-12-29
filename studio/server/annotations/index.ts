import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { GetBundle } from '../../shared/location.js'
import { ensureAnnotationTables, withTransaction } from './schema.js'
import {
  annotationCounts,
  createAnnotation,
  deleteAnnotationPermanently,
  deleteAnnotations,
  detachAnnotation,
  emptyTrash,
  getAnnotation,
  hasAnnotations,
  listAnnotations,
  listVerifiedMarks,
  noteSearchRows,
  reattachAnnotation,
  restoreAnnotation,
  trashAnnotation,
  updateAnnotation,
} from './store.js'
import { exportAnnotations } from './export.js'
import { AnnotationProblem } from './verify.js'

export {
  AnnotationProblem,
  annotationCounts,
  createAnnotation,
  deleteAnnotationPermanently,
  deleteAnnotations,
  detachAnnotation,
  emptyTrash,
  ensureAnnotationTables,
  getAnnotation,
  hasAnnotations,
  listAnnotations,
  listVerifiedMarks,
  noteSearchRows,
  reattachAnnotation,
  restoreAnnotation,
  trashAnnotation,
  updateAnnotation,
  withTransaction,
}

const idField = z.string().min(1).max(256)
const opIdField = z.string().min(1).max(128).optional()

const readerTargetSchema = z.object({
  kind: z.literal('reader'),
  chapterId: idField,
  blockId: idField,
  from: z.number().int().nonnegative(),
  to: z.number().int().positive(),
  text: z.string().min(1).max(12_000),
})

const sourceTargetSchema = z.object({
  kind: z.literal('source'),
  sourceId: idField,
  block: z.number().int().nonnegative(),
  from: z.number().int().nonnegative(),
  to: z.number().int().positive(),
  text: z.string().min(1).max(12_000),
})

const conceptTargetSchema = z.object({
  kind: z.literal('concept'),
  conceptId: idField,
})

const blockTargetSchema = z.object({
  kind: z.literal('block'),
  chapterId: idField,
  blockId: idField,
})

const noteTargetSchema = z.discriminatedUnion('kind', [
  readerTargetSchema,
  sourceTargetSchema,
  conceptTargetSchema,
  blockTargetSchema,
])

const tagsSchema = z.array(z.string().max(80)).max(30)
const artifactIdsSchema = z.array(idField).max(50)

const createSchema = z.object({
  opId: opIdField,
  kind: z.enum(['highlight', 'note']),
  body: z.string().max(50_000).optional(),
  color: z.string().max(32).optional(),
  private: z.boolean().optional(),
  tags: tagsSchema.optional(),
  target: noteTargetSchema.nullable().optional(),
  targets: z.array(noteTargetSchema).max(64).optional(),
  artifactIds: artifactIdsSchema.optional(),
})

const updateSchema = z
  .object({
    opId: opIdField,
    revision: z.number().int().positive(),
    body: z.string().max(50_000).optional(),
    color: z.string().max(32).optional(),
    private: z.boolean().optional(),
    tags: tagsSchema.optional(),
    artifactIds: artifactIdsSchema.optional(),
  })
  .refine(
    data =>
      data.body !== undefined ||
      data.color !== undefined ||
      data.private !== undefined ||
      data.tags !== undefined ||
      data.artifactIds !== undefined,
    { message: '没有需要更新的内容。' },
  )

const revisionOpSchema = z.object({
  opId: opIdField,
  revision: z.number().int().positive(),
})

const reattachSchema = z
  .object({
    opId: opIdField,
    revision: z.number().int().positive(),
    target: noteTargetSchema.optional(),
    targets: z.array(noteTargetSchema).min(1).max(64).optional(),
  })
  .refine(data => Boolean(data.target) || Boolean(data.targets?.length), {
    message: '请至少选择一个关联位置。',
  })

const deleteInputSchema = z.object({
  opId: opIdField,
  revision: z.coerce.number().int().positive().optional(),
})

const emptyTrashSchema = z.object({
  opId: opIdField,
  scope: z.enum(['trash', 'private_trash']).optional(),
})

const listQuerySchema = z.object({
  scope: z.enum(['normal', 'private', 'trash', 'private_trash']).optional(),
  kind: z.enum(['all', 'note', 'highlight']).optional(),
  bookId: z.string().max(256).optional(),
  chapterId: z.string().max(256).optional(),
  tag: z.string().max(80).optional(),
  color: z.string().max(32).optional(),
  status: z.enum(['all', 'verified', 'stale', 'detached']).optional(),
  timeRange: z.enum(['all', 'today', '7d', '30d']).optional(),
  since: z.coerce.number().int().nonnegative().optional(),
  q: z.string().max(500).optional(),
  ids: z.union([z.string().max(4000), z.array(idField).max(200)]).optional(),
  sort: z.enum(['updated', 'reading']).optional(),
})

const exportFilterSchema = z.object({
  kind: z.enum(['all', 'note', 'highlight']).optional(),
  bookId: z.string().max(256).optional(),
  chapterId: z.string().max(256).optional(),
  tag: z.string().max(80).optional(),
  color: z.string().max(32).optional(),
  status: z.enum(['all', 'verified', 'stale', 'detached']).optional(),
  timeRange: z.enum(['all', 'today', '7d', '30d']).optional(),
  since: z.number().int().nonnegative().optional(),
  q: z.string().max(500).optional(),
  sort: z.enum(['updated', 'reading']).optional(),
})

const exportSchema = z.object({
  format: z.enum(['markdown', 'json']),
  mode: z.enum(['all', 'filtered', 'selected']),
  ids: z.array(idField).max(5000).optional(),
  filters: exportFilterSchema.optional(),
  includePrivate: z.boolean().optional(),
  privateOnly: z.boolean().optional(),
})

function headerOpId(req: FastifyRequest): string | undefined {
  const raw = req.headers['x-idempotency-key']
  if (typeof raw === 'string' && raw.trim() && raw.trim().length <= 128) return raw.trim()
  return undefined
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new AnnotationProblem(422, '请求参数格式不正确，请检查输入后重试。')
  }
  return parsed.data
}

function sendProblem(reply: FastifyReply, error: unknown) {
  if (error instanceof AnnotationProblem) {
    const payload: Record<string, unknown> = { error: error.message }
    if (error.code) payload.code = error.code
    if (error.current) payload.current = error.current
    return reply.code(error.status).send(payload)
  }
  return reply.code(500).send({ error: '笔记服务暂时无法完成此操作，请重试。' })
}

export function registerAnnotations(app: FastifyInstance, db: DatabaseSync, getBundle: GetBundle): void {
  ensureAnnotationTables(db)

  function requireBundle(groupId: string) {
    const bundle = getBundle(groupId)
    if (!bundle || bundle.group.id !== groupId) {
      throw new AnnotationProblem(404, '找不到当前书组，请返回书架重试。')
    }
    return bundle
  }

  type GroupParams = { Params: { groupId: string } }
  type ItemParams = { Params: { groupId: string; id: string } }
  const base = '/api/groups/:groupId/annotations'

  app.get<GroupParams>(base, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const q = parseInput(listQuerySchema, req.query ?? {})
      const ids =
        typeof q.ids === 'string'
          ? q.ids
              .split(',')
              .map(s => s.trim())
              .filter(Boolean)
          : q.ids
      return listAnnotations(db, bundle, { ...q, ids })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.get<GroupParams>(`${base}/marks`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      return listVerifiedMarks(db, bundle)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.get<ItemParams & { Querystring: { scope?: string } }>(`${base}/:id`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const scope = parseInput(z.enum(['normal', 'private', 'trash', 'private_trash']), req.query.scope ?? 'normal')
      const result = getAnnotation(db, bundle, req.params.id)
      const { item } = result
      const itemScope = item.deletedAt === null
        ? item.private ? 'private' : 'normal'
        : item.private ? 'private_trash' : 'trash'
      if (scope !== itemScope) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
      return result
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<GroupParams>(base, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(createSchema, req.body)
      const result = createAnnotation(db, bundle, { ...data, opId: data.opId || headerOpId(req) })
      return reply.code(result.replayed || result.deduplicated ? 200 : 201).send(result)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.patch<ItemParams>(`${base}/:id`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(updateSchema, req.body)
      return updateAnnotation(db, bundle, req.params.id, { ...data, opId: data.opId || headerOpId(req) })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ItemParams>(`${base}/:id/trash`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(revisionOpSchema, req.body)
      return trashAnnotation(db, bundle, req.params.id, { ...data, opId: data.opId || headerOpId(req) })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ItemParams>(`${base}/:id/restore`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(revisionOpSchema, req.body)
      return restoreAnnotation(db, bundle, req.params.id, { ...data, opId: data.opId || headerOpId(req) })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ItemParams>(`${base}/:id/detach`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(revisionOpSchema, req.body)
      return detachAnnotation(db, bundle, req.params.id, { ...data, opId: data.opId || headerOpId(req) })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ItemParams>(`${base}/:id/reattach`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(reattachSchema, req.body)
      const target = data.target ?? data.targets![0]
      return reattachAnnotation(db, bundle, req.params.id, {
        revision: data.revision,
        target,
        ...(data.targets ? { targets: data.targets } : {}),
        opId: data.opId || headerOpId(req),
      })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.delete<ItemParams>(`${base}/:id`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const raw =
        req.body && typeof req.body === 'object'
          ? { ...(req.query as Record<string, unknown>), ...(req.body as Record<string, unknown>) }
          : (req.query ?? {})
      const data = parseInput(deleteInputSchema, raw)
      return deleteAnnotationPermanently(db, bundle, req.params.id, {
        ...data,
        opId: data.opId || headerOpId(req),
      })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<GroupParams>(`${base}/trash/empty`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(emptyTrashSchema, req.body ?? {})
      return emptyTrash(db, bundle, { ...data, opId: data.opId || headerOpId(req) })
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<GroupParams>(`${base}/export`, async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.groupId)
      const data = parseInput(exportSchema, req.body)
      const exported = exportAnnotations(db, bundle, data)
      const asciiFallback = exported.filename.endsWith('.json') ? 'annotations.json' : 'annotations.md'
      return reply
        .header('Content-Type', exported.contentType)
        .header(
          'Content-Disposition',
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
        )
        .header('X-Zhimo-Export-Count', String(exported.count))
        .send(exported.content)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })
}
