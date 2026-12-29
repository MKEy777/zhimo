import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { NoteSearchRow, NoteTarget, ReaderMark } from '../../shared/location.js'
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
  targetKey,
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

export function normalizeArtifactIds(artifactIds?: string[]): string[] {
  if (!artifactIds) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of artifactIds) {
    if (typeof raw !== 'string') throw new AnnotationProblem(422, '展示对象编号格式不正确。')
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 256) throw new AnnotationProblem(422, '展示对象编号格式不正确。')
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
    if (result.length > 50) throw new AnnotationProblem(422, '单条笔记关联的展示对象过多。')
  }
  return result
}

function validateArtifactIds(
  db: DatabaseSync,
  groupId: string,
  kind: 'highlight' | 'note',
  artifactIds: string[],
): void {
  if (!artifactIds.length) return
  if (kind !== 'note') {
    throw new AnnotationProblem(422, '只有笔记可以关联展示对象。')
  }
  if (!hasTable(db, 'agent_artifact')) {
    throw new AnnotationProblem(422, '找不到要关联的展示对象。')
  }
  const check = db.prepare('SELECT 1 FROM agent_artifact WHERE group_id = ? AND id = ? LIMIT 1')
  for (const artifactId of artifactIds) {
    if (!check.get(groupId, artifactId)) {
      throw new AnnotationProblem(422, '找不到要关联的展示对象，或该展示对象不属于当前书组。')
    }
  }
}

function resolveTargets(targets?: NoteTarget[], target?: NoteTarget | null): NoteTarget[] {
  const raw = targets !== undefined ? targets : target ? [target] : []
  if (raw.length > 64) throw new AnnotationProblem(422, '单条记录关联的位置过多。')
  const seen = new Set<string>()
  const result: NoteTarget[] = []
  for (const item of raw) {
    const key = targetKey(item)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(item)
    }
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

export function bumpContentRevision(db: DatabaseSync, groupId: string, now: number): number {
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

function loadAnchorMap(db: DatabaseSync, groupId: string, ids?: string[]): Map<string, StoredAnchorRow[]> {
  const map = new Map<string, StoredAnchorRow[]>()
  if (!hasTable(db, 'annotation_anchor')) return map
  const rows = (
    ids && ids.length === 1
      ? db
          .prepare('SELECT * FROM annotation_anchor WHERE group_id = ? AND annotation_id = ? ORDER BY seq ASC')
          .all(groupId, ids[0])
      : db.prepare('SELECT * FROM annotation_anchor WHERE group_id = ? ORDER BY annotation_id ASC, seq ASC').all(groupId)
  ) as unknown as StoredAnchorRow[]
  const idSet = ids ? new Set(ids) : null
  for (const row of rows) {
    if (idSet && !idSet.has(row.annotation_id)) continue
    let list = map.get(row.annotation_id)
    if (!list) {
      list = []
      map.set(row.annotation_id, list)
    }
    list.push(row)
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
  const idSet = ids ? new Set(ids) : null
  for (const row of rows) {
    if (idSet && !idSet.has(row.annotation_id)) continue
    let list = map.get(row.annotation_id)
    if (!list) {
      list = []
      map.set(row.annotation_id, list)
    }
    list.push(row.tag)
  }
  return map
}

function loadArtifactMap(db: DatabaseSync, groupId: string, ids?: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (!hasTable(db, 'annotation_artifact')) return map
  const rows = (
    ids && ids.length === 1
      ? db
          .prepare('SELECT annotation_id, artifact_id FROM annotation_artifact WHERE group_id = ? AND annotation_id = ? ORDER BY seq ASC')
          .all(groupId, ids[0])
      : db
          .prepare('SELECT annotation_id, artifact_id FROM annotation_artifact WHERE group_id = ? ORDER BY annotation_id ASC, seq ASC')
          .all(groupId)
  ) as unknown as { annotation_id: string; artifact_id: string }[]
  const idSet = ids ? new Set(ids) : null
  for (const row of rows) {
    if (idSet && !idSet.has(row.annotation_id)) continue
    let list = map.get(row.annotation_id)
    if (!list) {
      list = []
      map.set(row.annotation_id, list)
    }
    list.push(row.artifact_id)
  }
  return map
}

function hydrateRecord(
  bundle: ReadingBundle,
  row: AnnotationRow,
  anchorRows: StoredAnchorRow[],
  tags: string[],
  artifactIds: string[],
): AnnotationRecord {
  const anchors = anchorRows.map(item => buildAnchorView(bundle, item))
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
    anchor: anchors[0] ?? null,
    anchors,
    ...(artifactIds.length ? { artifactIds } : {}),
  }
}

function loadRecordById(db: DatabaseSync, bundle: ReadingBundle, id: string): AnnotationRecord | undefined {
  const groupId = bundle.group.id
  const row = loadRawAnnotation(db, groupId, id)
  if (!row) return undefined
  const anchors = loadAnchorMap(db, groupId, [id])
  const tags = loadTagMap(db, groupId, [id])
  const artifacts = loadArtifactMap(db, groupId, [id])
  return hydrateRecord(bundle, row, anchors.get(id) || [], tags.get(id) || [], artifacts.get(id) || [])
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
  const artifacts = loadArtifactMap(db, groupId)
  return rows.map(row =>
    hydrateRecord(bundle, row, anchors.get(row.id) || [], tags.get(row.id) || [], artifacts.get(row.id) || []),
  )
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
  const anchorsOf = (item: AnnotationRecord) =>
    item.anchors?.length ? item.anchors : item.anchor ? [item.anchor] : []

  if (filter.ids && filter.ids.length > 0) {
    const wanted = new Set(filter.ids)
    list = list.filter(item => wanted.has(item.id))
  }
  if (filter.kind && filter.kind !== 'all') {
    list = list.filter(item => item.kind === filter.kind)
  }
  if (filter.bookId) {
    list = list.filter(item =>
      anchorsOf(item).some(anchor => anchor.bookId === filter.bookId || anchor.bookIds.includes(filter.bookId!)),
    )
  }
  if (filter.chapterId) {
    list = list.filter(item =>
      anchorsOf(item).some(
        anchor =>
          (anchor.target.kind === 'reader' || anchor.target.kind === 'block') &&
          anchor.target.chapterId === filter.chapterId,
      ),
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
    list = list.filter(item => anchorsOf(item).some(anchor => anchor.status === filter.status))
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
      if (anchorsOf(item).some(anchor => anchor.excerpt.toLowerCase().includes(needle))) return true
      if (anchorsOf(item).some(anchor => anchor.locationLabel.toLowerCase().includes(needle))) return true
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

function replaceAnchors(
  db: DatabaseSync,
  groupId: string,
  annotationId: string,
  anchors: PreparedAnchor[],
): void {
  db.prepare('DELETE FROM annotation_anchor WHERE group_id = ? AND annotation_id = ?').run(groupId, annotationId)
  if (!anchors.length) return
  const bindingId = randomUUID()
  const insert = db.prepare(
    `INSERT INTO annotation_anchor
      (group_id, annotation_id, seq, target_kind, book_id, chapter_id, block_id, source_id, source_block, concept_id,
       start_offset, end_offset, excerpt, content_hash, status, at_end, binding_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attached', ?, ?)`,
  )
  for (let seq = 0; seq < anchors.length; seq++) {
    const anchor = anchors[seq]
    insert.run(
      groupId,
      annotationId,
      seq,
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
      anchor.atEnd ? 1 : 0,
      bindingId,
    )
  }
}

function replaceTags(db: DatabaseSync, groupId: string, annotationId: string, tags: string[]): void {
  db.prepare('DELETE FROM annotation_tag WHERE group_id = ? AND annotation_id = ?').run(groupId, annotationId)
  if (!tags.length) return
  const insert = db.prepare('INSERT INTO annotation_tag (group_id, annotation_id, tag) VALUES (?, ?, ?)')
  for (const tag of tags) insert.run(groupId, annotationId, tag)
}

function replaceArtifacts(db: DatabaseSync, groupId: string, annotationId: string, artifactIds: string[]): void {
  if (!hasTable(db, 'annotation_artifact')) return
  db.prepare('DELETE FROM annotation_artifact WHERE group_id = ? AND annotation_id = ?').run(groupId, annotationId)
  if (!artifactIds.length) return
  const insert = db.prepare(
    'INSERT INTO annotation_artifact (group_id, annotation_id, seq, artifact_id) VALUES (?, ?, ?, ?)',
  )
  for (let seq = 0; seq < artifactIds.length; seq++) {
    insert.run(groupId, annotationId, seq, artifactIds[seq])
  }
}

function preparedHighlightKey(anchor: PreparedAnchor): string {
  return JSON.stringify([
    anchor.targetKind,
    anchor.chapterId,
    anchor.blockId,
    anchor.sourceId,
    anchor.sourceBlock,
    anchor.startOffset,
    anchor.endOffset,
    anchor.contentHash,
  ])
}

function storedHighlightKey(row: StoredAnchorRow): string {
  return JSON.stringify([
    row.target_kind,
    row.chapter_id,
    row.block_id,
    row.source_id,
    row.source_block,
    row.start_offset,
    row.end_offset,
    row.content_hash,
  ])
}

function findDuplicateHighlight(
  db: DatabaseSync,
  groupId: string,
  color: string,
  isPrivate: boolean,
  anchors: PreparedAnchor[],
): string | undefined {
  if (!anchors.length) return undefined
  const wanted = anchors.map(preparedHighlightKey).sort()
  const candidates = db
    .prepare(
      `SELECT id FROM annotation
       WHERE group_id = ? AND kind = 'highlight' AND deleted_at IS NULL
         AND color = ? AND private = ?`,
    )
    .all(groupId, color, isPrivate ? 1 : 0) as unknown as { id: string }[]
  if (!candidates.length) return undefined
  const candidateIds = candidates.map(c => c.id)
  const anchorMap = loadAnchorMap(db, groupId, candidateIds)
  for (const id of candidateIds) {
    const rows = anchorMap.get(id) || []
    if (rows.length !== wanted.length) continue
    if (rows.some(r => r.status !== 'attached' || Number(r.at_end ?? 0) === 1)) continue
    const existing = rows.map(storedHighlightKey).sort()
    if (existing.every((val, i) => val === wanted[i])) return id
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
  const rawTargets = resolveTargets(input.targets, input.target)
  const artifactIds = normalizeArtifactIds(input.artifactIds)

  if (input.kind === 'highlight') {
    if (artifactIds.length > 0) {
      throw new AnnotationProblem(422, '只有笔记可以关联展示对象。')
    }
    if (!rawTargets.length || rawTargets.some(t => t.kind !== 'reader' && t.kind !== 'source')) {
      throw new AnnotationProblem(422, '划线必须关联读本或原著中的一段文字。')
    }
  } else if (!rawTargets.length && !body.trim() && !artifactIds.length) {
    throw new AnnotationProblem(422, '独立笔记内容不能为空。')
  }

  const requestHash = hashRequest('create', {
    kind: input.kind,
    body,
    color,
    private: isPrivate,
    tags,
    ...(rawTargets.length > 1 ? { targets: rawTargets } : { target: rawTargets[0] ?? null }),
    artifactIds: artifactIds.length ? artifactIds : undefined,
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

    validateArtifactIds(db, groupId, input.kind, artifactIds)
    const preparedAnchors = rawTargets.map(t => validateAndBuildAnchor(bundle, t))
    const now = Date.now()

    if (input.kind === 'highlight' && preparedAnchors.length) {
      const duplicateId = findDuplicateHighlight(db, groupId, color, isPrivate, preparedAnchors)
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

    if (preparedAnchors.length) replaceAnchors(db, groupId, id, preparedAnchors)
    replaceTags(db, groupId, id, tags)
    replaceArtifacts(db, groupId, id, artifactIds)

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
  const normalizedArtifactIds = input.artifactIds !== undefined ? normalizeArtifactIds(input.artifactIds) : undefined

  const requestHash = hashRequest('update', {
    id,
    revision: input.revision,
    body: input.body,
    color: input.color?.trim().toLowerCase(),
    private: input.private,
    tags: normalizedTags,
    artifactIds: normalizedArtifactIds,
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

    if (normalizedArtifactIds !== undefined) {
      validateArtifactIds(db, groupId, row.kind, normalizedArtifactIds)
    }

    const nextBody = input.body !== undefined ? input.body : row.body
    const nextColor =
      input.color !== undefined ? normalizeAnnotationColor(input.color, row.kind) : row.color
    if (!nextColor) throw new AnnotationProblem(422, '不支持的标注颜色。')
    const nextPrivate = input.private !== undefined ? (input.private ? 1 : 0) : row.private

    const anchors = loadAnchorMap(db, groupId, [id]).get(id) || []
    const nextArtifactIds =
      normalizedArtifactIds !== undefined ? normalizedArtifactIds : (loadArtifactMap(db, groupId, [id]).get(id) || [])
    if (row.kind === 'note' && !anchors.length && !nextBody.trim() && !nextArtifactIds.length) {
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
    if (normalizedArtifactIds !== undefined) replaceArtifacts(db, groupId, id, normalizedArtifactIds)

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

    // Re-verify every anchor on restore; if original text changed, transition to stale while keeping excerpt.
    const anchorRows = loadAnchorMap(db, groupId, [id]).get(id) || []
    const markStale = db.prepare(
      `UPDATE annotation_anchor SET status = 'stale' WHERE group_id = ? AND annotation_id = ? AND seq = ?`,
    )
    for (const anchorRow of anchorRows) {
      if (anchorRow.status === 'attached' && !isAnchorLiveVerified(bundle, anchorRow)) {
        markStale.run(groupId, id, anchorRow.seq)
      }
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

    const anchorRows = loadAnchorMap(db, groupId, [id]).get(id) || []
    if (!anchorRows.length) {
      throw new AnnotationProblem(422, '独立笔记没有可解除的出处关联。')
    }

    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    db.prepare(
      `UPDATE annotation_anchor SET status = 'detached' WHERE group_id = ? AND annotation_id = ?`,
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
  const rawTargets = resolveTargets(input.targets, input.target)
  if (!rawTargets.length) {
    throw new AnnotationProblem(422, '请至少选择一个关联位置。')
  }
  const requestHash = hashRequest('reattach', {
    id, revision: input.revision,
    ...(rawTargets.length > 1 ? { targets: rawTargets } : { target: rawTargets[0] }),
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
      throw new AnnotationProblem(409, '回收站中的记录需先还原后再重新关联。')
    }
    if (Number(row.revision) !== input.revision) {
      const current = loadRecordById(db, bundle, id)
      throw new AnnotationProblem(409, '该记录已被更新，请刷新后重试。', 'CONFLICT', current)
    }
    if (row.kind === 'highlight' && rawTargets.some(t => t.kind !== 'reader' && t.kind !== 'source')) {
      throw new AnnotationProblem(422, '划线只能关联读本或原著文字区间。')
    }

    const prepared = rawTargets.map(t => validateAndBuildAnchor(bundle, t))
    const now = Date.now()
    const nextRevision = Number(row.revision) + 1
    replaceAnchors(db, groupId, id, prepared)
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
    if (hasTable(db, 'annotation_artifact')) {
      db.prepare('DELETE FROM annotation_artifact WHERE group_id = ? AND annotation_id = ?').run(groupId, id)
    }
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
      const delArtifact = hasTable(db, 'annotation_artifact')
        ? db.prepare('DELETE FROM annotation_artifact WHERE group_id = ? AND annotation_id = ?')
        : undefined
      const delTag = db.prepare('DELETE FROM annotation_tag WHERE group_id = ? AND annotation_id = ?')
      const delAnchor = db.prepare('DELETE FROM annotation_anchor WHERE group_id = ? AND annotation_id = ?')
      const delAnn = db.prepare('DELETE FROM annotation WHERE group_id = ? AND id = ?')
      for (const { id } of targets) {
        delArtifact?.run(groupId, id)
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

  const excerpts = new Map<string, string[]>()
  if (hasTable(db, 'annotation_anchor')) {
    const anchorRows = db
      .prepare('SELECT annotation_id, excerpt FROM annotation_anchor WHERE group_id = ? ORDER BY annotation_id ASC, seq ASC')
      .all(groupId) as unknown as { annotation_id: string; excerpt: string }[]
    for (const row of anchorRows) {
      if (!row.excerpt) continue
      let list = excerpts.get(row.annotation_id)
      if (!list) {
        list = []
        excerpts.set(row.annotation_id, list)
      }
      if (!list.includes(row.excerpt)) list.push(row.excerpt)
    }
  }

  const tagsById = loadTagMap(db, groupId)
  return rows.map(row => ({
    id: row.id,
    body: row.body,
    excerpt: (excerpts.get(row.id) || []).join('\n'),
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
    'annotation_artifact',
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
