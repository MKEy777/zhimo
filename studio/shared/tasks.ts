import { z } from 'zod'

// These are storage and handoff contracts. The reader does not schedule model calls.
const id = z.string().min(1)
const scope = z.object({ taskId: id, groupId: id, sourceFingerprint: id })
const section = z.object({ chapterId: id, sectionId: id })
const approved = scope.extend({ outlineVersion: id })
export const edition = approved.extend({
  versionId: id, contentFingerprint: id, skillVersion: id.optional(), modelFingerprint: id.optional(),
})
export type Edition = z.infer<typeof edition>

export const task = scope.extend({
  mode: z.enum(['light', 'deep']),
  question: z.string().optional(),
  state: z.discriminatedUnion('status', [
    z.object({ status: z.literal('preparing'), stage: z.enum(['inspect', 'ocr', 'outline']) }),
    z.object({ status: z.literal('needs_material'), bookId: id, reason: id }),
    z.object({ status: z.literal('needs_confirmation'), outlineVersion: id }),
    z.object({ status: z.literal('running'), outlineVersion: id }),
    z.object({ status: z.literal('paused'), checkpointId: id.optional(), reason: id, outlineVersion: id.optional() }),
    z.object({ status: z.literal('needs_review'), outlineVersion: id, draftId: id,
      section, gaps: z.array(id).nonempty(), autoRepairs: z.literal(2) }),
    z.object({ status: z.literal('published'), outlineVersion: id, versionId: id })
  ])
})
export type Task = z.infer<typeof task>

// An approved outline is required for all synthesis and publishing checkpoints.
export const checkpoint = scope.extend({
  checkpointId: id,
  operationId: id,
  outputFingerprint: id,
  step: z.discriminatedUnion('stage', [
    z.object({ stage: z.enum(['inspect', 'ocr']), bookId: id }),
    z.object({ stage: z.literal('outline'), outlineVersion: id }),
    z.object({ stage: z.literal('evidence'), outlineVersion: id, bookId: id }),
    z.object({ stage: z.enum(['write', 'link', 'verify']), outlineVersion: id, section,
      autoRepairs: z.int().min(0).max(2) }),
    z.object({ stage: z.literal('publish'), outlineVersion: id, versionId: id })
  ])
})
export type Checkpoint = z.infer<typeof checkpoint>
