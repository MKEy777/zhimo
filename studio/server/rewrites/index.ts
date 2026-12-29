import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import type { GetBundle } from '../../shared/location.js'
import type { Chapter, Citation, Paragraph, ReaderGroup, ReadingBundle } from '../../shared/types.js'
import type { RewriteCandidate, RewritePreview, RewriteResult } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'
import { ensureAnnotationTables, hasTable, withTransaction } from '../annotations/schema.js'
import { digestText } from '../annotations/verify.js'
import {
  countPreviewAnchors, mapReadingPosition, planAnchors, rewriteStep, writeAnchorMigrations,
  type AnchorDelta, type RewriteStep, type StoredReadingPosition,
} from './mapping.js'
import { ensureRewriteTables } from './schema.js'
import { planTopics, rewriteTopics, type TopicDelta } from './topics.js'
import {
  appendixBlocks, checkStructuralEligibility, isVerifiedCitation, parseCandidate, rebuildCitations,
  replacementBlocks, rewriteOpSchema, sameBlockVersion, sameCitation, validateRangeParts, verifyCandidate,
} from './verify.js'

export { ensureRewriteTables, removeRewrites } from './schema.js'

const previewLifetime = 30 * 60 * 1000
const json = JSON.stringify
const stale = () => new AgentProblem(409, '改写预览已过期，或正文、引文与关联记录已变化，请重新预览。')
const missingRevision = () => new AgentProblem(404, '找不到此书组的改写版本。')

interface PreviewRow {
  base_fingerprint: string
  candidate_json: string
  preview_json: string
  applied_revision_id: string | null
  created_at: number
}

interface RevisionRow {
  id: string
  chapter_id: string
  depends_on_json: string
  before_blocks_json: string
  after_blocks_json: string
  step_map_json: string
  before_citations_json: string
  after_citations_json: string
  before_appendix_json: string
  topic_deltas_json: string
  anchor_deltas_json: string
  before_position_json: string | null
  after_position_json: string | null
  undone_at: number | null
}

function verifyCitationHistory(db: DatabaseSync, group: ReaderGroup, evidence: Citation[]) {
  const newIds = evidence.filter(cite => !Object.hasOwn(group.citations, cite.id))
  if (!newIds.length) return
  const historical = db.prepare(
    `SELECT c.value FROM rewrite_revision r, json_each(r.before_citations_json) c
      WHERE r.group_id = ? AND c.value->>'id' = ?
     UNION
     SELECT c.value FROM rewrite_revision r, json_each(r.after_citations_json) c
      WHERE r.group_id = ? AND c.value->>'id' = ?`,
  )
  for (const cite of newIds) {
    const prior = historical.all(group.id, cite.id, group.id, cite.id)
    if (prior.some(row => !sameCitation(JSON.parse(String(row.value)), cite))) {
      throw new AgentProblem(422, '新增证据编号与书组历史版本中的引文冲突。')
    }
  }
}

function prepare(db: DatabaseSync, bundle: ReadingBundle, raw: RewriteCandidate, id: string) {
  const candidate = parseCandidate(raw)
  const resolved = validateRangeParts(bundle, candidate.range.parts)
  const checked = verifyCandidate(bundle, candidate, resolved)
  const chapter = resolved[0].chapter
  const before = resolved.map(item => item.block)
  const after = replacementBlocks(bundle, checked, id)
  const step = rewriteStep(candidate.range.parts, checked.paragraphs)
  const structure = checkStructuralEligibility(bundle, resolved)
  const anchors = structure ? undefined : planAnchors(db, bundle.group.id, chapter.id, before, after, step)
  const { notes, highlights } = anchors ?? countPreviewAnchors(db, bundle.group.id, candidate.range.parts)
  const identical = before.length === after.length && before.every((block, index) =>
    block.text === after[index].text && json(block.citations) === json(after[index].citations))
  const blocked = structure ?? checked.blocked ?? (identical ? '改写稿与当前正文相同。' : undefined)
  const evidence = [...checked.evidence.values()]
  verifyCitationHistory(db, bundle.group, evidence)
  const preview: RewritePreview = {
    id, range: candidate.range, paragraphs: checked.paragraphs,
    ...(evidence.length ? { evidence } : {}),
    notes, highlights, terms: after.reduce((sum, block) => sum + block.terms.length, 0),
    ...(blocked ? { blocked } : {}),
    ...(!structure && checked.issues.length ? { citationIssues: checked.issues } : {}),
  }
  const referenced = [...new Set(after.flatMap(block => block.citations))]
  const citations = referenced.flatMap(ref => checked.indexed.get(ref) ?? [])
  const fingerprint = digestText(json([before, after, preview, citations, anchors?.versions, anchors?.deltas]))
  return { chapter, before, after, step, anchors, preview, citations, fingerprint, candidate }
}

function spliceChapter(group: ReaderGroup, chapterId: string, expected: Paragraph[], replacement: Paragraph[]) {
  const current = group.chapters.find(chapter => chapter.id === chapterId)
  const start = current?.blocks.findIndex(block => block.id === expected[0]?.id) ?? -1
  const active = current?.blocks.slice(start, start + expected.length)
  if (!current || start < 0 || !expected.length || !replacement.length ||
      active?.length !== expected.length || !expected.every((block, index) => sameBlockVersion(block, active[index]))) {
    throw new AgentProblem(409, '正文版本与改写记录不一致，请先撤销依赖此版本的后续改写。')
  }
  const chapter: Chapter = {
    ...current, blocks: [...current.blocks.slice(0, start), ...replacement, ...current.blocks.slice(start + expected.length)],
  }
  return { chapter, chapters: group.chapters.map(item => item === current ? chapter : item) }
}

function nextGroup(group: ReaderGroup, chapterId: string, before: Paragraph[], after: Paragraph[],
  citations: Citation[], drop: Iterable<string>, topics: TopicDelta[], undo = false, appendix?: Paragraph[]): ReaderGroup {
  const { chapter, chapters } = spliceChapter(group, chapterId, before, after)
  const rebuilt = rebuildCitations(group, chapters, citations, drop, appendix)
  const updated = rewriteTopics(group, chapter, topics, undo)
  return { ...group, ...rebuilt, ...(updated ? { topics: updated } : {}) }
}

/** Replay durable active revisions after replaying paragraph_edit. Anchor rows and reading_position already contain their final persisted state. */
export function replayRewrites(db: DatabaseSync, bundle: ReadingBundle): void {
  if (!hasTable(db, 'rewrite_revision')) return
  const rows = db.prepare(
    'SELECT * FROM rewrite_revision WHERE group_id = ? AND undone_at IS NULL ORDER BY seq',
  ).all(bundle.group.id) as unknown as RevisionRow[]
  let group = bundle.group
  for (const row of rows) {
    const before: Paragraph[] = JSON.parse(row.before_blocks_json)
    const after: Paragraph[] = JSON.parse(row.after_blocks_json)
    const citations: Citation[] = JSON.parse(row.after_citations_json)
    if (after.some(block => block.rewriteId !== row.id) ||
        citations.some(cite => {
          const existing = Object.hasOwn(group.citations, cite.id) ? group.citations[cite.id] : undefined
          return existing ? !sameCitation(existing, cite) : !isVerifiedCitation(bundle, cite)
        })) {
      throw new AgentProblem(422, '保存的改写版本或原著证据无法核实。')
    }
    group = nextGroup(group, row.chapter_id, before, after, citations, before.flatMap(block => block.citations),
      JSON.parse(row.topic_deltas_json))
  }
  bundle.group = group
}

function readPosition(db: DatabaseSync, group: ReaderGroup): StoredReadingPosition | null {
  const row = db.prepare('SELECT location FROM reading_position WHERE volume = ?').get(group.id)
  try {
    if (row) {
      const value: StoredReadingPosition = JSON.parse(String(row.location))
      if (value && typeof value.chapterId === 'string' && typeof value.blockId === 'string' &&
          Number.isSafeInteger(value.offset) && value.offset >= 0 && Number.isFinite(value.percent)) return value
    }
  } catch {
    // The reader already falls back to its visible position if a stored value is damaged.
  }
  return group.progress ?? null
}

function fitPosition(position: StoredReadingPosition | null, group: ReaderGroup, chapterId: string,
  fallback: Paragraph): StoredReadingPosition | null {
  if (!position || group.chapters.some(ch => ch.id === position.chapterId && ch.blocks.some(b => b.id === position.blockId))) {
    return position
  }
  return { ...position, chapterId, blockId: fallback.id, offset: fallback.text.length }
}

function savePosition(db: DatabaseSync, group: ReaderGroup, before: StoredReadingPosition | null,
  after: StoredReadingPosition | null) {
  if (json(before) === json(after)) return
  delete group.progressAdjusted
  if (after) {
    const { sampledAt, ...visible } = after
    db.prepare('INSERT OR REPLACE INTO reading_position (volume, location) VALUES (?, ?)').run(group.id, json(after))
    group.progress = visible
  } else {
    db.prepare('DELETE FROM reading_position WHERE volume = ?').run(group.id)
    delete group.progress
  }
}

type Mutation = 'apply' | 'undo'

export function registerRewrites(app: FastifyInstance, db: DatabaseSync, getBundle: GetBundle) {
  ensureAnnotationTables(db)
  ensureRewriteTables(db)

  function requireBundle(groupId: string) {
    const bundle = getBundle(groupId)
    if (!bundle) throw new AgentProblem(404, '找不到这份阅读资料，请返回书架重试。')
    return bundle
  }

  function preview(groupId: string, candidate: RewriteCandidate): RewritePreview {
    const bundle = requireBundle(groupId)
    const id = randomUUID()
    return withTransaction(db, () => {
      const now = Date.now()
      const plan = prepare(db, bundle, candidate, id)
      db.prepare('DELETE FROM rewrite_preview WHERE group_id = ? AND created_at <= ?').run(groupId, now - previewLifetime)
      db.prepare(
        `INSERT INTO rewrite_preview
           (group_id, id, chapter_id, base_fingerprint, candidate_json, preview_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(groupId, id, plan.chapter.id, plan.fingerprint, json(plan.candidate), json(plan.preview), now)
      return plan.preview
    })
  }

  function apply(bundle: ReadingBundle, id: string, now: number): { revisionId: string; group: ReaderGroup } {
    const groupId = bundle.group.id
    const row = db.prepare('SELECT * FROM rewrite_preview WHERE group_id = ? AND id = ?').get(groupId, id) as PreviewRow | undefined
    if (!row || row.applied_revision_id || row.created_at <= now - previewLifetime) throw stale()
    const saved: RewritePreview = JSON.parse(row.preview_json)
    if (saved.blocked) throw new AgentProblem(409, saved.blocked)
    let plan: ReturnType<typeof prepare>
    try {
      plan = prepare(db, bundle, JSON.parse(row.candidate_json), id)
    } catch (error) {
      if (error instanceof AgentProblem) throw stale()
      throw error
    }
    if (plan.preview.blocked || plan.fingerprint !== row.base_fingerprint || !plan.anchors) throw stale()

    const { chapter, before, after, step, citations, anchors } = plan
    const topicDeltas = planTopics(bundle.group, chapter, before, after)
    const beforeRefs = new Set(before.flatMap(block => block.citations))
    const beforeCitations = [...beforeRefs].flatMap(ref =>
      Object.hasOwn(bundle.group.citations, ref) ? [bundle.group.citations[ref]] : [])
    const beforeAppendix = appendixBlocks(bundle.group).filter(block => block.citations.some(ref => beforeRefs.has(ref)))
    const group = nextGroup(bundle.group, chapter.id, before, after, citations, beforeRefs, topicDeltas)
    const beforePosition = readPosition(db, bundle.group)
    const afterPosition = fitPosition(mapReadingPosition(beforePosition, chapter.id, before, after, step),
      group, chapter.id, after.at(-1)!)
    const dependencies = [...new Set(before.flatMap(block => block.rewriteId ?? []))]
    db.prepare(
      `INSERT INTO rewrite_revision
         (group_id, id, seq, preview_id, chapter_id, depends_on_json, before_blocks_json, after_blocks_json,
          range_json, step_map_json, before_citations_json, after_citations_json, before_appendix_json,
          topic_deltas_json, before_position_json, after_position_json, anchor_deltas_json, created_at)
       VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM rewrite_revision WHERE group_id = ?),
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(groupId, id, groupId, id, chapter.id, json(dependencies), json(before), json(after), json(saved.range),
      json(step), json(beforeCitations), json(citations), json(beforeAppendix), json(topicDeltas), json(beforePosition),
      json(afterPosition), json(anchors.deltas), now)
    writeAnchorMigrations(db, groupId, anchors.deltas, now)
    savePosition(db, group, beforePosition, afterPosition)
    db.prepare('UPDATE rewrite_preview SET applied_revision_id = ? WHERE group_id = ? AND id = ?').run(id, groupId, id)
    return { revisionId: id, group }
  }

  function undo(bundle: ReadingBundle, id: string, now: number): { revisionId: string; group: ReaderGroup } {
    const groupId = bundle.group.id
    const row = db.prepare('SELECT * FROM rewrite_revision WHERE group_id = ? AND id = ?').get(groupId, id) as RevisionRow | undefined
    if (!row) throw missingRevision()
    if (row.undone_at !== null) throw new AgentProblem(409, '该改写已经撤销。')
    const dependent = db.prepare(
      `SELECT 1 FROM rewrite_revision r, json_each(r.depends_on_json) d
        WHERE r.group_id = ? AND r.undone_at IS NULL AND d.value = ? LIMIT 1`,
    ).get(groupId, id)
    if (dependent) throw new AgentProblem(409, '请先撤销与此版本重叠的后续改写。')

    const before: Paragraph[] = JSON.parse(row.before_blocks_json)
    const after: Paragraph[] = JSON.parse(row.after_blocks_json)
    const beforeCitations: Citation[] = JSON.parse(row.before_citations_json)
    const step: RewriteStep = JSON.parse(row.step_map_json)
    const savedAnchors: AnchorDelta[] = JSON.parse(row.anchor_deltas_json)
    const group = nextGroup(bundle.group, row.chapter_id, after, before, beforeCitations, after.flatMap(block => block.citations),
      JSON.parse(row.topic_deltas_json), true, JSON.parse(row.before_appendix_json))
    const anchors = planAnchors(db, groupId, row.chapter_id, after, before, step, savedAnchors)
    const current = readPosition(db, bundle.group)
    const sameAsAfter = json(current) === row.after_position_json
    const position = sameAsAfter ? JSON.parse(row.before_position_json ?? 'null') as StoredReadingPosition | null
      : mapReadingPosition(current, row.chapter_id, after, before, step, true)
    writeAnchorMigrations(db, groupId, anchors.deltas, now)
    savePosition(db, group, current, fitPosition(position, group, row.chapter_id, before.at(-1)!))
    db.prepare('UPDATE rewrite_revision SET undone_at = ? WHERE group_id = ? AND id = ?').run(now, groupId, id)
    return { revisionId: id, group }
  }

  function mutate(groupId: string, action: Mutation, id: string, raw: unknown): RewriteResult {
    const bundle = requireBundle(groupId)
    const op = rewriteOpSchema.safeParse(raw)
    if (!op.success) throw new AgentProblem(422, '改写操作需要有效的 UUID 操作编号。')
    const opId = op.data.opId.toLowerCase()
    const requestHash = digestText(json([action, id]))
    const result = withTransaction(db, () => {
      const prior = db.prepare(
        'SELECT request_hash, revision_id FROM rewrite_operation WHERE group_id = ? AND op_id = ?',
      ).get(groupId, opId)
      if (prior) {
        if (prior.request_hash !== requestHash) throw new AgentProblem(409, '操作编号与之前的请求不一致。')
        return { revisionId: String(prior.revision_id), group: bundle.group }
      }
      const now = Date.now()
      const updated = action === 'apply' ? apply(bundle, id, now) : undo(bundle, id, now)
      db.prepare(
        `INSERT INTO rewrite_operation (group_id, op_id, action, target_id, request_hash, revision_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(groupId, opId, action, id, requestHash, updated.revisionId, now)
      return updated
    })
    bundle.group = result.group
    return result
  }

  app.post<{ Params: { groupId: string }; Body: RewriteCandidate }>('/api/groups/:groupId/rewrites/preview', async (req, res) => {
    try {
      return preview(req.params.groupId, req.body)
    } catch (error) {
      if (error instanceof AgentProblem) return res.code(error.status).send({ error: error.message })
      throw error
    }
  })
  const operations = [['apply', 'previewId'], ['undo', 'revisionId']] as const
  for (const [action, param] of operations) {
    app.post<{ Params: { groupId: string; previewId: string; revisionId: string } }>(
      `/api/groups/:groupId/rewrites/:${param}/${action}`, async (req, res) => {
        try {
          return mutate(req.params.groupId, action, req.params[param], req.body)
        } catch (error) {
          if (error instanceof AgentProblem) return res.code(error.status).send({ error: error.message })
          throw error
        }
      },
    )
  }
  return preview
}
