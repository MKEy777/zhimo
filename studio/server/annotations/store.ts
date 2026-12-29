import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { NoteSearchRow, ReaderMark } from '../../shared/location.js'
import type { ReadingBundle } from '../../shared/types.js'
import {
  normalizeAnnotationColor,
  safeSliceText,
  type AnnotationCounts,
  type AnnotationDeleteResponse,
  type AnnotationEmptyTrashResponse,
  type AnnotationListFilter,
  type AnnotationListResponse,
  type AnnotationMutationResponse,
  type AnnotationRecord,
  type AnnotationScope,
  type CreateAnnotationInput,
  type EmptyTrashInput,
  type ReattachAnnotationInput,
  type RevisionOpInput,
  type UpdateAnnotationInput,
} from '../../shared/annotations.js'
import { ANNOTATION_TABLES, hasTable, withTransaction } from './schema.js'
import {
  AnnotationProblem,
  buildAnchorView,
  buildReaderMarks,
  compareReadingOrder,
  createOrderIndex,
  isAnchorLiveVerified,
  validateAndBuildAnchor,
  type PreparedAnchor,
  type StoredAnchorRow,
} from './verify.js'

interface AnnotationRow {
  group_id: string
  id: string
  kind: 'highlight' | 'note'
  body: string
  color: string
  private: number
  revision: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}

interface OperationRow {
  group_id: string
  op_id: string
  request_hash: string
  annotation_id: string
  result_revision: number
  status_code: number
  created_at: number
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

function hashRequest(action: string, payload: unknown): string {
  return createHash('sha256').update(`${action}\0${stableJson(payload)}`).digest('hex')
}

export function normalizeTags(tags?: string[]): string[] {
  if (!tags) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of tags) {
    const cleaned = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim()
    if (!cleaned) continue
    const bounded = safeSliceText(cleaned, 40)
    if (!seen.has(bounded)) {
      seen.add(bounded)
      result.push(bounded)
    }
    if (result.length >= 20) break
  }
  return result
}

function getContentRevision(db: DatabaseSync, groupId: string): number {
  if (!hasTable(db, 'annotation_revision')) return 0
  const row = db
    .prepare('SELECT revision FROM annotation_revision WHERE group_id = ?')
    .get(groupId) as { revision: number } | undefined
  return row ? Number(row.revision) : 0
}

function bumpContentRevision(db: DatabaseSync, groupId: string, now: number): number {
  db.prepare(
    `INSERT INTO annotation_revision (group_id, revision, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(group_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`,
  ).run(groupId, now)
  return getContentRevision(db, groupId)
}

function findOperation(db: DatabaseSync, groupId: string, opId?: string): OperationRow | undefined {
  if (!opId) return undefined
  return db
    .prepare('SELECT * FROM annotation_operation WHERE group_id = ? AND op_id = ?')
    .get(groupId, opId) as OperationRow | undefined
}

function saveOperation(
  db: DatabaseSync,
  groupId: string,
  opId: string | undefined,
  requestHash: string,
  annotationId: string,
  resultRevision: number,
  statusCode: number,
  now: number,
): void {
  if (!opId) return
  db.prepare(
    `INSERT OR IGNORE INTO annotation_operation
      (group_id, op_id, request_hash, annotation_id, result_revision, status_code, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(groupId, opId, requestHash, annotationId, resultRevision, statusCode, now)
}

function loadRawAnnotation(db: DatabaseSync, groupId: string, id: string): AnnotationRow | undefined {
  return db
    .prepare('SELECT * FROM annotation WHERE group_id = ? AND id = ?')
    .get(groupId, id) as AnnotationRow | undefined
}

function loadAnchorMap(db: DatabaseSync, groupId: string, ids?: string[]): Map<string, StoredAnchorRow> {
  const map = new Map<string, StoredAnchorRow>()
  if (!hasTable(db, 'annotation_anchor')) return map
  const rows = (
    ids && ids.length === 1
      ? db
          .prepare('SELECT * FROM annotation_anchor WHERE group_id = ? AND annotation_id = ? AND seq = 0')
          .all(groupId, ids[0])
      : db.prepare('SELECT * FROM annotation_anchor WHERE group_id = ? AND seq = 0').all(groupId)
  ) as unknown as StoredAnchorRow[]
  for (const row of rows) {
    if (!ids || ids.includes(row.annotation_id)) map.set(row.annotation_id, row)
  }
  return map
}

function loadTagMap(db: DatabaseSync, groupId: string, ids?: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (!hasTable(db, 'annotation_tag')) return map
  const rows = (
    ids && ids.length === 1
      ? db
          .prepare('SELECT annotation_id, tag FROM annotation_tag WHERE group_id = ? AND annotation_id = ? ORDER BY tag ASC')
          .all(groupId, ids[0])
      : db.prepare('SELECT annotation_id, tag FROM annotation_tag WHERE group_id = ? ORDER BY tag ASC').all(groupId)
  ) as unknown as { annotation_id: string; tag: string }[]
  for (const row of rows) {
    if (ids && !ids.includes(row.annotation_id)) continue
    let list = map.get(row.annotation_id)
    if (!list) {
      list = []
      map.set(row.annotation_id, list)
    }
    list.push(row.tag)
  }
  return map
}

function hydrateRecord(
  bundle: ReadingBundle,
  row: AnnotationRow,
  anchorRow: StoredAnchorRow | undefined,
  tags: string[],
): AnnotationRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    kind: row.kind,
    body: row.body,
    color: row.color,
    private: row.private === 1,
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
    tags,
    anchor: anchorRow ? buildAnchorView(bundle, anchorRow) : null,
  }
}

function loadRecordById(db: DatabaseSync, bundle: ReadingBundle, id: string): AnnotationRecord | undefined {
  const groupId = bundle.group.id
  const row = loadRawAnnotation(db, groupId, id)
  if (!row) return undefined
  const anchors = loadAnchorMap(db, groupId, [id])
  const tags = loadTagMap(db, groupId, [id])
  return hydrateRecord(bundle, row, anchors.get(id), tags.get(id) || [])
}

function loadScopeRecords(db: DatabaseSync, bundle: ReadingBundle, scope: AnnotationScope): AnnotationRecord[] {
  const groupId = bundle.group.id
  const where =
    scope === 'normal'
      ? 'group_id = ? AND private = 0 AND deleted_at IS NULL'
      : scope === 'private'
        ? 'group_id = ? AND private = 1 AND deleted_at IS NULL'
        : scope === 'trash'
          ? 'group_id = ? AND private = 0 AND deleted_at IS NOT NULL'
          : 'group_id = ? AND private = 1 AND deleted_at IS NOT NULL'
  const rows = db
    .prepare(`SELECT * FROM annotation WHERE ${where} ORDER BY updated_at DESC, id ASC`)
    .all(groupId) as unknown as AnnotationRow[]
  if (!rows.length) return []
  const anchors = loadAnchorMap(db, groupId)
  const tags = loadTagMap(db, groupId)
  return rows.map(row => hydrateRecord(bundle, row, anchors.get(row.id), tags.get(row.id) || []))
}

export function listVerifiedMarks(db: DatabaseSync, bundle: ReadingBundle): { marks: ReaderMark[]; contentRevision: number } {
  const normalRecords = loadScopeRecords(db, bundle, 'normal')
  return {
    marks: buildReaderMarks(normalRecords, bundle),
    contentRevision: getContentRevision(db, bundle.group.id),
  }
}

export function applyAnnotationFilters(
  records: AnnotationRecord[],
  bundle: ReadingBundle,
  filter: AnnotationListFilter,
): AnnotationRecord[] {
  let list = records

  if (filter.ids && filter.ids.length > 0) {
    const wanted = new Set(filter.ids)
    list = list.filter(item => wanted.has(item.id))
  }
  if (filter.kind && filter.kind !== 'all') {
    list = list.filter(item => item.kind === filter.kind)
  }
  if (filter.bookId) {
    list = list.filter(item => item.anchor && (item.anchor.bookId === filter.bookId || item.anchor.bookIds.includes(filter.bookId!)))
  }
  if (filter.chapterId) {
    list = list.filter(
      item =>
        item.anchor &&
        (item.anchor.target.kind === 'reader' || item.anchor.target.kind === 'block') &&
        item.anchor.target.chapterId === filter.chapterId,
    )
  }
  if (filter.tag) {
    const wantedTag = filter.tag.trim()
    list = list.filter(item => item.tags.includes(wantedTag))
  }
  if (filter.color) {
    const normalized = normalizeAnnotationColor(filter.color, 'highlight') || filter.color.trim().toLowerCase()
    list = list.filter(item => item.color.toLowerCase() === normalized)
  }
  if (filter.status && filter.status !== 'all') {
    list = list.filter(item => item.anchor?.status === filter.status)
  }
  const now = Date.now()
  let sinceMs = filter.since
  if (!sinceMs && filter.timeRange && filter.timeRange !== 'all') {
    const day = 24 * 60 * 60 * 1000
    sinceMs =
      filter.timeRange === 'today'
        ? now - day
        : filter.timeRange === '7d'
          ? now - 7 * day
          : now - 30 * day
  }
  if (sinceMs !== undefined && Number.isFinite(sinceMs)) {
    list = list.filter(item => item.updatedAt >= sinceMs! || item.createdAt >= sinceMs!)
  }
  if (filter.q && filter.q.trim()) {
    const needle = filter.q.trim().toLowerCase()
    list = list.filter(item => {
      if (item.body.toLowerCase().includes(needle)) return true
      if (item.anchor?.excerpt.toLowerCase().includes(needle)) return true
      if (item.anchor?.locationLabel.toLowerCase().includes(needle)) return true
      if (item.tags.some(tag => tag.toLowerCase().includes(needle))) return true
      return false
    })
  }

  const sort = filter.sort || 'updated'
  const sorted = [...list]
  if (sort === 'reading') {
    const orderIndex = createOrderIndex(bundle)
    sorted.sort((a, b) => compareReadingOrder(orderIndex, a, b))
  } else {
    sorted.sort((a, b) => (b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : a.id.localeCompare(b.id)))
  }
  return sorted
}

export function listAnnotations(
  db: DatabaseSync,
  bundle: ReadingBundle,
  filter: AnnotationListFilter = {},
): AnnotationListResponse {
  const scope: AnnotationScope = filter.scope || 'normal'
  const scopeRecords = loadScopeRecords(db, bundle, scope)
  const normalRecords = scope === 'normal' ? scopeRecords : loadScopeRecords(db, bundle, 'normal')
  // Tags autocomplete strictly stays inside the requested scope — never leaks private/trashed tags into normal scope.
  const scopeTags = Array.from(new Set(scopeRecords.flatMap(item => item.tags))).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const filtered = applyAnnotationFilters(scopeRecords, bundle, filter)
  return {
    items: filtered,
    marks: buildReaderMarks(normalRecords, bundle),
    tags: scopeTags,
    contentRevision: getContentRevision(db, bundle.group.id),
    total: scopeRecords.length,
  }
}

export function getAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
): { item: AnnotationRecord; contentRevision: number } {
  const item = loadRecordById(db, bundle, id)
  if (!item) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
  return { item, contentRevision: getContentRevision(db, bundle.group.id) }
}

function upsertAnchor(db: DatabaseSync, groupId: string, annotationId: string, anchor: PreparedAnchor): void {
  db.prepare(
    `INSERT INTO annotation_anchor
      (group_id, annotation_id, seq, target_kind, book_id, chapter_id, block_id, source_id, source_block, concept_id,
       start_offset, end_offset, excerpt, content_hash, status)
     VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attached')
     ON CONFLICT(group_id, annotation_id, seq) DO UPDATE SET
       target_kind = excluded.target_kind,
       book_id = excluded.book_id,
       chapter_id = excluded.chapter_id,
       block_id = excluded.block_id,
       source_id = excluded.source_id,
       source_block = excluded.source_block,
       concept_id = excluded.concept_id,
       start_offset = excluded.start_offset,
       end_offset = excluded.end_offset,
       excerpt = excluded.excerpt,
       content_hash = excluded.content_hash,
       status = 'attached'`,
  ).run(
    groupId,
    annotationId,
    anchor.targetKind,
    anchor.bookId,
    anchor.chapterId,
    anchor.blockId,
    anchor.sourceId,
    anchor.sourceBlock,
    anchor.conceptId,
    anchor.startOffset,
    anchor.endOffset,
    anchor.excerpt,
    anchor.contentHash,
  )
}

function replaceTags(db: DatabaseSync, groupId: string, annotationId: string, tags: string[]): void {
  db.prepare('DELETE FROM annotation_tag WHERE group_id = ? AND annotation_id = ?').run(groupId, annotationId)
  if (!tags.length) return
  const insert = db.prepare('INSERT INTO annotation_tag (group_id, annotation_id, tag) VALUES (?, ?, ?)')
  for (const tag of tags) insert.run(groupId, annotationId, tag)
}

function findDuplicateHighlight(
  db: DatabaseSync,
  groupId: string,
  color: string,
  isPrivate: boolean,
  anchor: PreparedAnchor,
): string | undefined {
  if (anchor.targetKind === 'reader') {
    const row = db
      .prepare(
        `SELECT a.id FROM annotation a
         JOIN annotation_anchor an ON an.group_id = a.group_id AND an.annotation_id = a.id AND an.seq = 0
         WHERE a.group_id = ? AND a.kind = 'highlight' AND a.deleted_at IS NULL
           AND a.color = ? AND a.private = ?
           AND an.status = 'attached' AND an.target_kind = 'reader'
           AND an.chapter_id = ? AND an.block_id = ?
           AND an.start_offset = ? AND an.end_offset = ? AND an.content_hash = ?
         LIMIT 1`,
      )
      .get(
        groupId,
        color,
        isPrivate ? 1 : 0,
        anchor.chapterId,
        anchor.blockId,
        anchor.startOffset,
        anchor.endOffset,
        anchor.contentHash,
      ) as { id: string } | undefined
    return row?.id
  }
  if (anchor.targetKind === 'source') {
    const row = db
      .prepare(
        `SELECT a.id FROM annotation a
         JOIN annotation_anchor an ON an.group_id = a.group_id AND an.annotation_id = a.id AND an.seq = 0
         WHERE a.group_id = ? AND a.kind = 'highlight' AND a.deleted_at IS NULL
           AND a.color = ? AND a.private = ?
           AND an.status = 'attached' AND an.target_kind = 'source'
           AND an.source_id = ? AND an.source_block = ?
           AND an.start_offset = ? AND an.end_offset = ? AND an.content_hash = ?
         LIMIT 1`,
      )
      .get(
        groupId,
        color,
        isPrivate ? 1 : 0,
        anchor.sourceId,
        anchor.sourceBlock,
        anchor.startOffset,
        anchor.endOffset,
        anchor.contentHash,
      ) as { id: string } | undefined
    return row?.id
  }
  return undefined
}

export function createAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  input: CreateAnnotationInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  const color = normalizeAnnotationColor(input.color, input.kind)
  if (!color) throw new AnnotationProblem(422, '不支持的标注颜色。')
  const body = input.body ?? ''
  if (body.length > 50_000) throw new AnnotationProblem(422, '笔记内容过长。')
  const isPrivate = Boolean(input.private)
  const tags = normalizeTags(input.tags)
  const target = input.target ?? null

  if (input.kind === 'highlight') {
    if (!target || (target.kind !== 'reader' && target.kind !== 'source')) {
      throw new AnnotationProblem(422, '划线必须关联读本或原著中的一段文字。')
    }
  } else if (!target && !body.trim()) {
    throw new AnnotationProblem(422, '独立笔记内容不能为空。')
  }

  const requestHash = hashRequest('create', {
    kind: input.kind,
    body,
    color,
    private: isPrivate,
    tags,
    target,
  })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const preparedAnchor = target ? validateAndBuildAnchor(bundle, target) : null
    const now = Date.now()

    if (input.kind === 'highlight' && preparedAnchor) {
      const duplicateId = findDuplicateHighlight(db, groupId, color, isPrivate, preparedAnchor)
      if (duplicateId) {
        const existing = loadRecordById(db, bundle, duplicateId)!
        saveOperation(db, groupId, input.opId, requestHash, duplicateId, existing.revision, 200, now)
        const { marks, contentRevision } = listVerifiedMarks(db, bundle)
        return { item: existing, marks, contentRevision, deduplicated: true }
      }
    }

    const id = randomUUID()
    db.prepare(
      `INSERT INTO annotation (group_id, id, kind, body, color, private, revision, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
    ).run(groupId, id, input.kind, body, color, isPrivate ? 1 : 0, now, now)

    if (preparedAnchor) upsertAnchor(db, groupId, id, preparedAnchor)
    replaceTags(db, groupId, id, tags)

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, 1, 201, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function updateAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: UpdateAnnotationInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  if (input.body !== undefined && input.body.length > 50_000) {
    throw new AnnotationProblem(422, '笔记内容过长。')
  }
  const normalizedTags = input.tags !== undefined ? normalizeTags(input.tags) : undefined

  const requestHash = hashRequest('update', {
    id,
    revision: input.revision,
    body: input.body,
    color: input.color?.trim().toLowerCase(),
    private: input.private,
    tags: normalizedTags,
  })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.deleted_at !== null) {
      throw new AnnotationProblem(409, '回收站中的笔记需先还原后才能编辑。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被其他操作更新，请先对比内容后再决定。', 'CONFLICT', current)
    }

    const nextBody = input.body !== undefined ? input.body : row.body
    const nextColor =
      input.color !== undefined ? normalizeAnnotationColor(input.color, row.kind) : row.color
    if (!nextColor) throw new AnnotationProblem(422, '不支持的标注颜色。')
    const nextPrivate = input.private !== undefined ? (input.private ? 1 : 0) : row.private

    const anchors = loadAnchorMap(db, groupId, [id])
    if (row.kind === 'note' && !anchors.has(id) && !nextBody.trim()) {
      throw new AnnotationProblem(422, '独立笔记内容不能为空。')
    }

    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    db.prepare(
      `UPDATE annotation
       SET body = ?, color = ?, private = ?, revision = ?, updated_at = ?
       WHERE group_id = ? AND id = ?`,
    ).run(nextBody, nextColor, nextPrivate, nextRevision, now, groupId, id)

    if (normalizedTags !== undefined) replaceTags(db, groupId, id, normalizedTags)

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, nextRevision, 200, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function trashAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: RevisionOpInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  const requestHash = hashRequest('trash', { id, revision: input.revision })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.kind === 'highlight') {
      throw new AnnotationProblem(422, '划线请直接移除，无需移入回收站。')
    }
    if (row.deleted_at !== null) {
      throw new AnnotationProblem(409, '该笔记已在回收站中。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该笔记已被更新，请刷新后再移入回收站。', 'CONFLICT', current)
    }

    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    db.prepare(
      `UPDATE annotation SET deleted_at = ?, revision = ?, updated_at = ? WHERE group_id = ? AND id = ?`,
    ).run(now, nextRevision, now, groupId, id)

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, nextRevision, 200, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function restoreAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: RevisionOpInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  const requestHash = hashRequest('restore', { id, revision: input.revision })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.deleted_at === null) {
      throw new AnnotationProblem(409, '该记录不在回收站中。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被更新，请刷新后再还原。', 'CONFLICT', current)
    }

    // Re-verify anchor on restore; if original text changed, transition to stale while keeping excerpt.
    const anchorRow = loadAnchorMap(db, groupId, [id]).get(id)
    if (anchorRow && anchorRow.status === 'attached' && !isAnchorLiveVerified(bundle, anchorRow)) {
      db.prepare(
        `UPDATE annotation_anchor SET status = 'stale' WHERE group_id = ? AND annotation_id = ? AND seq = 0`,
      ).run(groupId, id)
    }

    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    db.prepare(
      `UPDATE annotation SET deleted_at = NULL, revision = ?, updated_at = ? WHERE group_id = ? AND id = ?`,
    ).run(nextRevision, now, groupId, id)

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, nextRevision, 200, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function detachAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: RevisionOpInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  const requestHash = hashRequest('detach', { id, revision: input.revision })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.deleted_at !== null) {
      throw new AnnotationProblem(409, '回收站中的记录无法解除关联。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被更新，请刷新后重试。', 'CONFLICT', current)
    }

    const anchorRow = loadAnchorMap(db, groupId, [id]).get(id)
    if (!anchorRow) {
      throw new AnnotationProblem(422, '独立笔记没有可解除的出处关联。')
    }

    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    db.prepare(
      `UPDATE annotation_anchor SET status = 'detached' WHERE group_id = ? AND annotation_id = ? AND seq = 0`,
    ).run(groupId, id)
    db.prepare(`UPDATE annotation SET revision = ?, updated_at = ? WHERE group_id = ? AND id = ?`).run(
      nextRevision,
      now,
      groupId,
      id,
    )

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, nextRevision, 200, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function reattachAnnotation(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: ReattachAnnotationInput,
): AnnotationMutationResponse {
  const groupId = bundle.group.id
  const requestHash = hashRequest('reattach', { id, revision: input.revision, target: input.target })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const existing = loadRecordById(db, bundle, prior.annotation_id)
      if (!existing) throw new AnnotationProblem(404, '该记录已不存在。')
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { item: existing, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.deleted_at !== null) {
      throw new AnnotationProblem(409, '回收站中的记录需先还原后再重新关联。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被更新，请刷新后重试。', 'CONFLICT', current)
    }
    if (row.kind === 'highlight' && input.target.kind !== 'reader' && input.target.kind !== 'source') {
      throw new AnnotationProblem(422, '划线只能关联读本或原著文字区间。')
    }

    const prepared = validateAndBuildAnchor(bundle, input.target)
    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    upsertAnchor(db, groupId, id, prepared)
    db.prepare(`UPDATE annotation SET revision = ?, updated_at = ? WHERE group_id = ? AND id = ?`).run(
      nextRevision,
      now,
      groupId,
      id,
    )

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, nextRevision, 200, now)
    const item = loadRecordById(db, bundle, id)!
    const { marks } = listVerifiedMarks(db, bundle)
    return { item, marks, contentRevision }
  })
}

export function deleteAnnotationPermanently(
  db: DatabaseSync,
  bundle: ReadingBundle,
  id: string,
  input: { opId?: string; revision?: number } = {},
): AnnotationDeleteResponse {
  const groupId = bundle.group.id
  const requestHash = hashRequest('delete', { id, revision: input.revision })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return { ok: true, deletedId: id, marks, contentRevision, replayed: true }
    }

    const row = loadRawAnnotation(db, groupId, id)
    if (!row) throw new AnnotationProblem(404, '找不到该笔记或划线记录。')
    if (row.kind === 'note' && row.deleted_at === null) {
      throw new AnnotationProblem(409, '请先将笔记移入回收站，再永久删除。')
    }
    if (input.revision !== undefined && Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被更新，请刷新后再删除。', 'CONFLICT', current)
    }

    const now = Date.now()
    db.prepare('DELETE FROM annotation_tag WHERE group_id = ? AND annotation_id = ?').run(groupId, id)
    db.prepare('DELETE FROM annotation_anchor WHERE group_id = ? AND annotation_id = ?').run(groupId, id)
    db.prepare('DELETE FROM annotation WHERE group_id = ? AND id = ?').run(groupId, id)

    const contentRevision = bumpContentRevision(db, groupId, now)
    saveOperation(db, groupId, input.opId, requestHash, id, Number(row.revision), 200, now)
    const { marks } = listVerifiedMarks(db, bundle)
    return { ok: true, deletedId: id, marks, contentRevision }
  })
}

export function emptyTrash(
  db: DatabaseSync,
  bundle: ReadingBundle,
  input: EmptyTrashInput = {},
): AnnotationEmptyTrashResponse {
  const groupId = bundle.group.id
  const scope = input.scope === 'private_trash' ? 'private_trash' : 'trash'
  const isPrivate = scope === 'private_trash' ? 1 : 0
  const requestHash = hashRequest('empty_trash', { scope })

  return withTransaction(db, () => {
    const prior = findOperation(db, groupId, input.opId)
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AnnotationProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
      }
      const { marks, contentRevision } = listVerifiedMarks(db, bundle)
      return {
        ok: true,
        deletedCount: Number(prior.result_revision),
        marks,
        contentRevision,
        replayed: true,
      }
    }

    const targets = db
      .prepare('SELECT id FROM annotation WHERE group_id = ? AND deleted_at IS NOT NULL AND private = ?')
      .all(groupId, isPrivate) as unknown as { id: string }[]
    const now = Date.now()
    if (targets.length > 0) {
      const delTag = db.prepare('DELETE FROM annotation_tag WHERE group_id = ? AND annotation_id = ?')
      const delAnchor = db.prepare('DELETE FROM annotation_anchor WHERE group_id = ? AND annotation_id = ?')
      const delAnn = db.prepare('DELETE FROM annotation WHERE group_id = ? AND id = ?')
      for (const { id } of targets) {
        delTag.run(groupId, id)
        delAnchor.run(groupId, id)
        delAnn.run(groupId, id)
      }
      bumpContentRevision(db, groupId, now)
    }

    saveOperation(db, groupId, input.opId, requestHash, scope, targets.length, 200, now)
    const { marks, contentRevision } = listVerifiedMarks(db, bundle)
    return { ok: true, deletedCount: targets.length, marks, contentRevision }
  })
}

// ---------------------------------------------------------------------------
// Standalone exported helpers (table-safe on legacy DBs, NEVER start transactions)
// ---------------------------------------------------------------------------

/** Returns ONLY ordinary visible notes (kind='note', private=0, deleted_at IS NULL). */
export function noteSearchRows(db: DatabaseSync, groupId: string): NoteSearchRow[] {
  if (!hasTable(db, 'annotation')) return []
  const rows = db
    .prepare(
      `SELECT id, body, revision FROM annotation
       WHERE group_id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(groupId) as unknown as { id: string; body: string; revision: number }[]
  if (!rows.length) return []

  const excerpts = new Map<string, string>()
  if (hasTable(db, 'annotation_anchor')) {
    const anchorRows = db
      .prepare('SELECT annotation_id, excerpt FROM annotation_anchor WHERE group_id = ? AND seq = 0')
      .all(groupId) as unknown as { annotation_id: string; excerpt: string }[]
    for (const row of anchorRows) excerpts.set(row.annotation_id, row.excerpt)
  }

  const tagsById = loadTagMap(db, groupId)
  return rows.map(row => ({
    id: row.id,
    body: row.body,
    excerpt: excerpts.get(row.id) || '',
    tags: tagsById.get(row.id) || [],
    revision: Number(row.revision),
  }))
}

/** True when any active, attached annotation anchors to the given reader chapter/block. */
export function hasAnnotations(db: DatabaseSync, groupId: string, chapterId: string, blockId: string): boolean {
  if (!hasTable(db, 'annotation') || !hasTable(db, 'annotation_anchor')) return false
  const row = db
    .prepare(
      `SELECT 1 FROM annotation a
       JOIN annotation_anchor an ON an.group_id = a.group_id AND an.annotation_id = a.id
       WHERE a.group_id = ?
         AND a.deleted_at IS NULL
         AND an.target_kind IN ('reader', 'block')
         AND an.chapter_id = ?
         AND an.block_id = ?
         AND an.status = 'attached'
       LIMIT 1`,
    )
    .get(groupId, chapterId, blockId)
  return Boolean(row)
}

/** Deletes all annotation data for a group. Caller manages any surrounding transaction. */
export function deleteAnnotations(db: DatabaseSync, groupId: string): void {
  const ordered = [
    'annotation_tag',
    'annotation_anchor',
    'annotation_operation',
    'annotation_revision',
    'annotation',
  ] as const
  for (const table of ordered) {
    if (!ANNOTATION_TABLES.includes(table) || !hasTable(db, table)) continue
    db.prepare(`DELETE FROM ${table} WHERE group_id = ?`).run(groupId)
  }
}

/** Counts active notes, active highlights, and trashed items for group deletion summary. */
export function annotationCounts(db: DatabaseSync, groupId: string): AnnotationCounts {
  if (!hasTable(db, 'annotation')) return { notes: 0, highlights: 0, trashed: 0 }
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN deleted_at IS NULL AND kind = 'note' THEN 1 ELSE 0 END) AS notes,
         SUM(CASE WHEN deleted_at IS NULL AND kind = 'highlight' THEN 1 ELSE 0 END) AS highlights,
         SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed
       FROM annotation
       WHERE group_id = ?`,
    )
    .get(groupId) as { notes: number | null; highlights: number | null; trashed: number | null } | undefined
  return {
    notes: Number(row?.notes || 0),
    highlights: Number(row?.highlights || 0),
    trashed: Number(row?.trashed || 0),
  }
}
