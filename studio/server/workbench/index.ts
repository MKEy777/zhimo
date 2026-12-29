import type { FastifyInstance, FastifyReply } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { GetBundle } from '../../shared/location.js'
import type { ReadingBundle } from '../../shared/types.js'
import type { Artifact, PersonalChange, SaveArtifact } from '../../shared/workbench.js'
import type { Workbench } from '../contract.js'
import { AgentProblem } from '../agent/problem.js'
import { ensureAnnotationTables } from '../annotations/schema.js'
import { AnnotationProblem } from '../annotations/verify.js'
import {
  confirmAction,
  deleteGroupActions,
  executePersonalChange,
  listActionsByRequest,
  refreshThreadActions,
  saveArtifactAs,
  undoAction,
} from './actions.js'
import {
  createArtifactFromMessage,
  deleteGroupArtifacts,
  getArtifact,
  noteTargetSchema,
  storeArtifact,
} from './artifacts.js'
import {
  deleteGroupPersonalConcepts,
  installPersonalConcepts,
} from './concepts.js'
import {
  MAX_PREFERENCE_LENGTH,
  createPreference,
  deleteGroupPreferences,
  deletePreference,
  listPreferences,
  updatePreference,
} from './preferences.js'
import { WORKBENCH_TABLES, ensureWorkbenchTables, withTransaction } from './schema.js'

export { WORKBENCH_TABLES, ensureWorkbenchTables, installPersonalConcepts }

const idSchema = z.string().trim().min(1).max(256)
const opIdSchema = z.string().uuid()

const createPreferenceSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_PREFERENCE_LENGTH),
    scope: z.enum(['group', 'global']).optional().default('group'),
  })
  .strict()

const updatePreferenceSchema = z
  .object({
    revision: z.number().int().positive(),
    enabled: z.boolean().optional(),
    text: z.string().trim().min(1).max(MAX_PREFERENCE_LENGTH).optional(),
  })
  .strict()
  .refine(data => data.enabled !== undefined || data.text !== undefined, {
    message: '请提供要更新的偏好内容或启用状态。',
  })

const deletePreferenceSchema = z.object({
  revision: z.coerce.number().int().positive(),
})

const createArtifactFromMessageSchema = z
  .object({
    messageId: idSchema,
    threadId: idSchema,
  })
  .strict()

const saveArtifactSchema = z
  .object({
    opId: opIdSchema,
    as: z.enum(['note', 'append', 'concept']),
    noteId: idSchema.optional(),
    revision: z.number().int().positive().optional(),
    title: z.string().trim().min(1).max(200).optional(),
    targets: z.array(noteTargetSchema).max(64).optional(),
  })
  .strict()

const opBodySchema = z
  .object({
    opId: opIdSchema,
  })
  .strict()

const actionsQuerySchema = z.object({
  requestId: idSchema,
})

function parseBody<T>(schema: z.ZodType<T>, raw: unknown, message = '请求参数格式不正确，请检查输入后重试。'): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new AgentProblem(422, message)
  return parsed.data
}

function sendProblem(reply: FastifyReply, error: unknown) {
  if (error instanceof AgentProblem) {
    return reply.code(error.status).send({ error: error.message })
  }
  if (error instanceof AnnotationProblem) {
    return reply.code(error.status).send({ error: error.message })
  }
  return reply.code(500).send({ error: '工作台服务暂时无法完成此操作，请重试。' })
}

export function registerWorkbench(
  app: FastifyInstance,
  db: DatabaseSync,
  getBundle: GetBundle,
): Workbench {
  ensureAnnotationTables(db)
  ensureWorkbenchTables(db)

  function requireBundle(groupId: string): ReadingBundle {
    const bundle = getBundle(groupId)
    if (!bundle || bundle.group.id !== groupId) {
      throw new AgentProblem(404, '找不到当前书组，请返回书架重试。')
    }
    return bundle
  }

  type GroupParams = { Params: { id: string } }
  type PreferenceParams = { Params: { id: string; entryId: string } }
  type ArtifactParams = { Params: { id: string; artifactId: string } }
  type ActionParams = { Params: { id: string; actionId: string } }

  // -------------------------------------------------------------------------
  // Preferences routes
  // -------------------------------------------------------------------------
  app.get<GroupParams>('/api/groups/:id/preferences', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      return listPreferences(db, bundle.group.id)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<GroupParams>('/api/groups/:id/preferences', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(createPreferenceSchema, req.body, '请填写有效的偏好内容与作用范围。')
      const entry = createPreference(db, bundle.group.id, data)
      return reply.code(201).send(entry)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.patch<PreferenceParams>('/api/groups/:id/preferences/:entryId', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(updatePreferenceSchema, req.body, '请提供有效的版本号及要更新的偏好字段。')
      return updatePreference(db, bundle.group.id, req.params.entryId, data)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.delete<PreferenceParams>('/api/groups/:id/preferences/:entryId', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const raw =
        req.body && typeof req.body === 'object'
          ? { ...(req.query as Record<string, unknown>), ...(req.body as Record<string, unknown>) }
          : (req.query ?? {})
      const data = parseBody(deletePreferenceSchema, raw, '删除偏好时必须提供有效的版本号（revision）。')
      return deletePreference(db, bundle.group.id, req.params.entryId, data.revision)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  // -------------------------------------------------------------------------
  // Artifacts routes
  // -------------------------------------------------------------------------
  app.post<GroupParams>('/api/groups/:id/artifacts', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(createArtifactFromMessageSchema, req.body, '请提供有效的会话与回答编号。')
      const { artifact, created } = createArtifactFromMessage(db, bundle, data.threadId, data.messageId)
      return reply.code(created ? 201 : 200).send(artifact)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.get<ArtifactParams>('/api/groups/:id/artifacts/:artifactId', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const artifact = getArtifact(db, bundle.group.id, req.params.artifactId)
      if (!artifact) throw new AgentProblem(404, '找不到该展示对象。')
      return artifact
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ArtifactParams>('/api/groups/:id/artifacts/:artifactId/save', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(saveArtifactSchema, req.body, '请检查保存展示对象的目标方式和操作编号。')
      return saveArtifactAs(db, bundle, req.params.artifactId, data as SaveArtifact)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  // -------------------------------------------------------------------------
  // Actions routes
  // -------------------------------------------------------------------------
  app.get<GroupParams>('/api/groups/:id/actions', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const query = parseBody(actionsQuerySchema, req.query ?? {}, '查询操作回执时必须提供有效的 requestId。')
      return listActionsByRequest(db, bundle.group.id, query.requestId)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ActionParams>('/api/groups/:id/actions/:actionId/confirm', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(opBodySchema, req.body, '确认操作时必须提供有效的操作编号（opId）。')
      return confirmAction(db, bundle, req.params.actionId, data.opId)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  app.post<ActionParams>('/api/groups/:id/actions/:actionId/undo', async (req, reply) => {
    try {
      const bundle = requireBundle(req.params.id)
      const data = parseBody(opBodySchema, req.body, '撤销操作时必须提供有效的操作编号（opId）。')
      return undoAction(db, bundle, req.params.actionId, data.opId)
    } catch (error) {
      return sendProblem(reply, error)
    }
  })

  // -------------------------------------------------------------------------
  // Workbench programmatic interface (server/contract.ts)
  // -------------------------------------------------------------------------
  return {
    preferences(groupId: string) {
      return listPreferences(db, groupId)
    },
    artifact(groupId: string, id: string) {
      return getArtifact(db, groupId, id)
    },
    storeArtifact(groupId: string, threadId: string, messageId: string, value: Artifact) {
      const bundle = requireBundle(groupId)
      return storeArtifact(db, bundle, threadId, messageId, value)
    },
    change(groupId: string, opId: string, change: PersonalChange) {
      const bundle = requireBundle(groupId)
      return executePersonalChange(db, bundle, opId, change)
    },
    actions(groupId: string, requestId: string) {
      return listActionsByRequest(db, groupId, requestId)
    },
    refreshActions(groupId, threads) {
      return refreshThreadActions(db, groupId, threads)
    },
    install(bundle: ReadingBundle) {
      installPersonalConcepts(db, bundle)
    },
    remove(groupId: string) {
      // Runs inside the caller's SQL transaction; only perform DB cleanup here so
      // an outer rollback never leaves the live in-memory bundle out of sync.
      withTransaction(db, () => {
        deleteGroupActions(db, groupId)
        deleteGroupArtifacts(db, groupId)
        deleteGroupPersonalConcepts(db, groupId)
        deleteGroupPreferences(db, groupId)
      })
    },
  }
}
