import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { safeSliceText, type AnnotationRecord } from '../../shared/annotations.js'
import type { NoteTarget, ReadingTarget } from '../../shared/location.js'
import type { Message, ReadingBundle, Thread } from '../../shared/types.js'
import type { AgentAction, PersonalChange, SaveArtifact } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'
import {
  createAnnotation,
  deleteAnnotationPermanently,
  getAnnotation,
  normalizeTags,
  restoreAnnotation,
  trashAnnotation,
  updateAnnotation,
} from '../annotations/store.js'
import { AnnotationProblem, validateAndBuildAnchor } from '../annotations/verify.js'
import {
  extractValidRangeTargets,
  formatArtifactForConcept,
  formatArtifactForNote,
  getArtifact,
  isOrdinaryActiveNote,
  scrubArtifactOnRead,
} from './artifacts.js'
import {
  deletePersonalConceptRow,
  insertPersonalConceptRow,
  installPersonalConcepts,
  isAnchoredCitation,
  validatePersonalConceptInput,
} from './concepts.js'
import {
  LEGACY_PREFERENCE_ID,
  applyPreferenceDelete,
  applyPreferenceUpdate,
  assertVisiblePreference,
  insertPreferenceRow,
  loadPreferenceRow,
  normalizePreferenceText,
  restoreDeletedPreferenceRow,
  syncLegacyInstructionsIn,
  syncLegacyInstructionsOut,
  type PreferenceRow,
} from './preferences.js'
import {
  assertNoControlChars,
  assertNoRawSecret,
  derivedAnnotationOpId,
  hashPayload,
  hasTable,
  withTransaction,
} from './schema.js'

interface ActionRow {
  group_id: string
  id: string
  request_id: string
  op_id: string
  kind: PersonalChange['kind']
  status: AgentAction['status']
  label: string
  description: string
  can_undo: number
  target_json: string | null
  payload_json: string
  undo_json: string | null
  created_at: number
  updated_at: number
}

interface OperationRow {
  group_id: string
  op_id: string
  op_kind: 'change' | 'confirm' | 'undo'
  request_hash: string
  action_id: string
  created_at: number
}

interface NoteStateRow {
  id: string
  kind: 'highlight' | 'note'
  private: number
  deleted_at: number | null
  revision: number
}

type UndoRecord =
  | { kind: 'create_note'; noteId: string; expectedRevision: number }
  | {
      kind: 'append_note'
      noteId: string
      prevBody: string
      prevArtifactIds: string[]
      hadArtifactChange: boolean
      expectedRevision: number
    }
  | {
      kind: 'organize_notes'
      trash: boolean
      updatedBody: boolean
      updatedTags: boolean
      items: {
        noteId: string
        prevBody: string
        prevTags: string[]
        afterRevision: number
      }[]
    }
  | { kind: 'save_concept'; conceptId: string; expectedRevision: number }
  | { kind: 'save_preference'; entryId: string; scope: 'group' | 'global'; expectedRevision: number }
  | {
      kind: 'manage_preferences'
      mode: 'update' | 'remove'
      before: PreferenceRow
      afterRevision?: number
    }

function wrapAnnotationError(error: unknown): never {
  if (error instanceof AgentProblem) throw error
  if (error instanceof AnnotationProblem) {
    throw new AgentProblem(error.status, error.message)
  }
  throw error
}

export function normalizeOpId(raw: string): string {
  const opId = raw.trim()
  if (!opId || opId.length > 256) {
    throw new AgentProblem(422, '缺少有效的操作编号（opId）。')
  }
  assertNoControlChars(opId, '操作编号包含无效字符。')
  assertNoRawSecret(opId, '操作编号')
  return opId
}

export function extractRequestId(opId: string): string {
  const sep = opId.lastIndexOf(':')
  if (sep > 0 && sep < opId.length - 1) return opId.slice(0, sep)
  return ''
}

function findOperation(db: DatabaseSync, groupId: string, opId: string): OperationRow | undefined {
  return db
    .prepare('SELECT * FROM workbench_operation WHERE group_id = ? AND op_id = ?')
    .get(groupId, opId) as OperationRow | undefined
}

function saveOperation(
  db: DatabaseSync,
  groupId: string,
  opId: string,
  opKind: OperationRow['op_kind'],
  requestHash: string,
  actionId: string,
  now: number,
): void {
  db.prepare(
    `INSERT INTO workbench_operation (group_id, op_id, op_kind, request_hash, action_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(groupId, opId, opKind, requestHash, actionId, now)
}

function loadActionRow(db: DatabaseSync, groupId: string, actionId: string): ActionRow | undefined {
  return db
    .prepare('SELECT * FROM workbench_action WHERE group_id = ? AND id = ?')
    .get(groupId, actionId) as ActionRow | undefined
}

function loadNoteStates(db: DatabaseSync, groupId: string, noteIds: string[]): Map<string, NoteStateRow> {
  const map = new Map<string, NoteStateRow>()
  if (!noteIds.length || !hasTable(db, 'annotation')) return map
  const stmt = db.prepare(
    'SELECT id, kind, private, deleted_at, revision FROM annotation WHERE group_id = ? AND id = ?',
  )
  for (const id of new Set(noteIds)) {
    const row = stmt.get(groupId, id) as NoteStateRow | undefined
    if (row) map.set(id, row)
  }
  return map
}

function referencedNoteIds(row: ActionRow): { ids: string[]; isTrashAction: boolean } {
  const ids = new Set<string>()
  let isTrashAction = false
  try {
    const payload = JSON.parse(row.payload_json) as PersonalChange
    if (payload.kind === 'append_note') ids.add(payload.noteId)
    if (payload.kind === 'organize_notes') {
      isTrashAction = Boolean(payload.trash)
      for (const note of payload.notes) ids.add(note.id)
    }
  } catch {
    // Ignore malformed payload.
  }
  if (row.undo_json) {
    try {
      const undo = JSON.parse(row.undo_json) as UndoRecord
      if (undo.kind === 'create_note' || undo.kind === 'append_note') ids.add(undo.noteId)
      if (undo.kind === 'organize_notes') {
        isTrashAction = undo.trash
        for (const item of undo.items) ids.add(item.noteId)
      }
    } catch {
      // Ignore malformed undo payload.
    }
  }
  if (row.target_json) {
    try {
      const target = JSON.parse(row.target_json) as ReadingTarget
      if (target.kind === 'note') ids.add(target.id)
    } catch {
      // Ignore malformed target.
    }
  }
  return { ids: [...ids], isTrashAction }
}

/**
 * Projects a stored workbench_action row into an external AgentAction while
 * enforcing privacy & trash isolation so old receipts never leak private or
 * trashed note content, tags, or links.
 */
function projectActionView(db: DatabaseSync, row: ActionRow): AgentAction {
  const baseTarget = row.target_json ? (JSON.parse(row.target_json) as ReadingTarget) : undefined
  const { ids: noteIds, isTrashAction } = referencedNoteIds(row)

  if (noteIds.length > 0) {
    const states = loadNoteStates(db, row.group_id, noteIds)
    const anyPrivate = noteIds.some(id => states.get(id)?.private === 1)
    if (anyPrivate) {
      return {
        id: row.id,
        label: '笔记操作（关联内容已隐藏）',
        status: row.status,
        canUndo: false,
      }
    }

    if (row.status === 'undone') {
      return {
        id: row.id,
        label: row.label,
        status: 'undone',
        ...(row.description ? { description: row.description } : {}),
        canUndo: false,
      }
    }

    if (isTrashAction && row.status === 'applied') {
      const allStillTrashed = noteIds.every(id => {
        const st = states.get(id)
        return Boolean(st && st.private === 0 && st.deleted_at !== null)
      })
      return {
        id: row.id,
        label: row.label,
        status: 'applied',
        ...(row.description ? { description: row.description } : {}),
        canUndo: row.can_undo === 1 && allStillTrashed,
      }
    }

    const anyTrashedOrMissing = noteIds.some(id => {
      const st = states.get(id)
      return !st || st.deleted_at !== null
    })
    if (anyTrashedOrMissing) {
      return {
        id: row.id,
        label: '笔记操作（关联内容已隐藏）',
        status: row.status,
        canUndo: false,
      }
    }
  }

  if (row.kind === 'save_concept' && row.status === 'applied' && baseTarget?.kind === 'concept') {
    const exists =
      hasTable(db, 'workbench_concept') &&
      Boolean(
        db
          .prepare('SELECT 1 FROM workbench_concept WHERE group_id = ? AND id = ?')
          .get(row.group_id, baseTarget.conceptId),
      )
    if (!exists) {
      return {
        id: row.id,
        label: row.label,
        status: row.status,
        ...(row.description ? { description: row.description } : {}),
        canUndo: false,
      }
    }
  }

  return {
    id: row.id,
    label: row.label,
    status: row.status,
    ...(row.description ? { description: row.description } : {}),
    canUndo: row.can_undo === 1,
    ...(baseTarget ? { target: baseTarget } : {}),
  }
}

function replayOperationIfPresent(
  db: DatabaseSync,
  groupId: string,
  opId: string,
  expectedKind: OperationRow['op_kind'],
  requestHash: string,
): AgentAction | undefined {
  const prior = findOperation(db, groupId, opId)
  if (!prior) return undefined
  if (prior.op_kind !== expectedKind || prior.request_hash !== requestHash) {
    throw new AgentProblem(409, '操作编号与之前的请求不一致，请刷新后重试。')
  }
  const actionRow = loadActionRow(db, groupId, prior.action_id)
  if (!actionRow) {
    throw new AgentProblem(404, '找不到对应的操作回执。')
  }
  return projectActionView(db, actionRow)
}

function assertOrdinaryNote(
  db: DatabaseSync,
  bundle: ReadingBundle,
  noteId: string,
  expectedRevision?: number,
): AnnotationRecord {
  let record: AnnotationRecord
  try {
    record = getAnnotation(db, bundle, noteId).item
  } catch (error) {
    if (error instanceof AnnotationProblem && error.status === 404) {
      throw new AgentProblem(404, '找不到可操作的普通笔记。')
    }
    wrapAnnotationError(error)
  }
  if (record.private || record.deletedAt !== null) {
    // Do not disclose existence of private or trashed records.
    throw new AgentProblem(404, '找不到可操作的普通笔记。')
  }
  if (record.kind !== 'note') {
    throw new AgentProblem(422, '该操作仅支持普通笔记，不支持直接修改划线。')
  }
  if (expectedRevision !== undefined && record.revision !== expectedRevision) {
    throw new AgentProblem(409, '该笔记已被其他操作更新，请刷新后重试。')
  }
  return record
}

function assertArtifactInGroup(db: DatabaseSync, groupId: string, artifactId: string): void {
  if (!getArtifact(db, groupId, artifactId)) {
    throw new AgentProblem(404, '关联的展示对象不存在于当前书组。')
  }
}

function insertActionAndOperation(
  db: DatabaseSync,
  params: {
    groupId: string
    id: string
    requestId: string
    opId: string
    requestHash: string
    kind: PersonalChange['kind']
    status: AgentAction['status']
    label: string
    description: string
    canUndo: boolean
    target?: ReadingTarget
    payload: PersonalChange
    undo?: UndoRecord
    now: number
  },
): ActionRow {
  db.prepare(
    `INSERT INTO workbench_action
      (group_id, id, request_id, op_id, kind, status, label, description, can_undo,
       target_json, payload_json, undo_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.groupId,
    params.id,
    params.requestId,
    params.opId,
    params.kind,
    params.status,
    params.label,
    params.description,
    params.canUndo ? 1 : 0,
    params.target ? JSON.stringify(params.target) : null,
    JSON.stringify(params.payload),
    params.undo ? JSON.stringify(params.undo) : null,
    params.now,
    params.now,
  )
  saveOperation(db, params.groupId, params.opId, 'change', params.requestHash, params.id, params.now)
  return loadActionRow(db, params.groupId, params.id)!
}

function validateTargetsList(bundle: ReadingBundle, targets?: NoteTarget[]): NoteTarget[] | undefined {
  if (!targets || targets.length === 0) return undefined
  if (targets.length > 50) throw new AgentProblem(422, '关联位置数量过多。')
  for (const target of targets) {
    assertNoRawSecret(JSON.stringify(target), '笔记关联位置')
    try {
      validateAndBuildAnchor(bundle, target)
    } catch (error) {
      wrapAnnotationError(error)
    }
  }
  return targets
}

function checkTextListNoSecret(values: string[] | undefined, context: string): void {
  if (!values) return
  for (const item of values) {
    assertNoControlChars(item, `${context}包含无效字符。`)
    assertNoRawSecret(item, context)
  }
}

function normalizeChange(change: PersonalChange): PersonalChange {
  switch (change.kind) {
    case 'create_note':
      return {
        kind: 'create_note',
        body: change.body,
        ...(change.tags !== undefined ? { tags: normalizeTags(change.tags) } : {}),
        ...(change.targets !== undefined && change.targets.length > 0 ? { targets: change.targets } : {}),
        ...(change.artifactId?.trim() ? { artifactId: change.artifactId.trim() } : {}),
      }
    case 'append_note':
      return {
        kind: 'append_note',
        noteId: change.noteId.trim(),
        revision: change.revision,
        body: change.body,
        ...(change.artifactId?.trim() ? { artifactId: change.artifactId.trim() } : {}),
      }
    case 'organize_notes':
      return {
        kind: 'organize_notes',
        notes: change.notes.map(item => ({ id: item.id.trim(), revision: item.revision })),
        ...(change.tags !== undefined ? { tags: normalizeTags(change.tags) } : {}),
        ...(change.body !== undefined ? { body: change.body } : {}),
        ...(change.trash ? { trash: true } : {}),
      }
    case 'save_concept':
      return {
        kind: 'save_concept',
        title: change.title.trim(),
        definition: change.definition.trim(),
        ...(change.bookId?.trim() ? { bookId: change.bookId.trim() } : {}),
        ...(change.citations !== undefined
          ? { citations: Array.from(new Set(change.citations.map(c => c.trim()).filter(Boolean))) }
          : {}),
        ...(change.artifactId?.trim() ? { artifactId: change.artifactId.trim() } : {}),
      }
    case 'save_preference':
      return {
        kind: 'save_preference',
        text: change.text.trim(),
        scope: change.scope === 'global' ? 'global' : 'group',
      }
    case 'manage_preferences':
      return {
        kind: 'manage_preferences',
        id: change.id.trim(),
        revision: change.revision,
        ...(change.text !== undefined ? { text: change.text.trim() } : {}),
        ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
        ...(change.remove ? { remove: true } : {}),
      }
  }
}

export function executePersonalChange(
  db: DatabaseSync,
  bundle: ReadingBundle,
  rawOpId: string,
  rawChange: PersonalChange,
  saveHash?: string,
): AgentAction {
  const groupId = bundle.group.id
  const opId = normalizeOpId(rawOpId)
  const requestId = extractRequestId(opId)
  const change = normalizeChange(rawChange)
  const requestHash = saveHash ?? hashPayload('change', change)

  const replayed = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
  if (replayed) return replayed

  // 1. Direct apply: save_preference
  if (change.kind === 'save_preference') {
    return withTransaction(db, () => {
      const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
      if (innerReplay) return innerReplay
      syncLegacyInstructionsIn(db)
      const entry = insertPreferenceRow(db, groupId, { text: change.text, scope: change.scope })
      const row = insertActionAndOperation(db, {
        groupId,
        id: randomUUID(),
        requestId,
        opId,
        requestHash,
        kind: 'save_preference',
        status: 'applied',
        label: entry.scope === 'global' ? '已记住全局偏好' : '已记住本组偏好',
        description: safeSliceText(entry.text, 120),
        canUndo: true,
        payload: change,
        undo: {
          kind: 'save_preference',
          entryId: entry.id,
          scope: entry.scope,
          expectedRevision: entry.revision,
        },
        now: Date.now(),
      })
      return projectActionView(db, row)
    })
  }

  // 2. Pending confirmation: manage_preferences
  if (change.kind === 'manage_preferences') {
    if (!change.remove && change.text === undefined && change.enabled === undefined) {
      throw new AgentProblem(422, '请提供要修改、切换状态或删除的偏好变更。')
    }
    if (change.remove && (change.text !== undefined || change.enabled !== undefined)) {
      throw new AgentProblem(422, '删除偏好操作不能同时附带文本或启用状态修改。')
    }
    if (change.text !== undefined) normalizePreferenceText(change.text)

    return withTransaction(db, () => {
      const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
      if (innerReplay) return innerReplay
      syncLegacyInstructionsIn(db)
      const existing = assertVisiblePreference(loadPreferenceRow(db, change.id), groupId)
      if (Number(existing.revision) !== change.revision) {
        throw new AgentProblem(409, '该偏好已被其他操作更新，请刷新后重试。')
      }

      const scopeLabel = existing.scope === 'global' ? '全局偏好' : '本组偏好'
      const label = change.remove
        ? '待确认：删除偏好'
        : change.text !== undefined
          ? '待确认：修改偏好'
          : change.enabled
            ? '待确认：启用偏好'
            : '待确认：停用偏好'
      const summary = change.remove
        ? `将删除 1 条${scopeLabel}：「${safeSliceText(existing.text, 60)}」。确认后可撤销。`
        : change.text !== undefined
          ? `将更新 1 条${scopeLabel}为：「${safeSliceText(change.text, 60)}」。确认后可撤销。`
          : `将${change.enabled ? '启用' : '停用'} 1 条${scopeLabel}：「${safeSliceText(existing.text, 60)}」。确认后可撤销。`

      const row = insertActionAndOperation(db, {
        groupId,
        id: randomUUID(),
        requestId,
        opId,
        requestHash,
        kind: 'manage_preferences',
        status: 'pending',
        label,
        description: summary,
        canUndo: false,
        payload: change,
        now: Date.now(),
      })
      return projectActionView(db, row)
    })
  }

  // 3. Direct apply: save_concept
  if (change.kind === 'save_concept') {
    const nested = db.isTransaction
    const action = withTransaction(db, () => {
      const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
      if (innerReplay) return innerReplay
      const validated = validatePersonalConceptInput(db, bundle, change)
      const inserted = insertPersonalConceptRow(db, groupId, validated)
      const row = insertActionAndOperation(db, {
        groupId,
        id: randomUUID(),
        requestId,
        opId,
        requestHash,
        kind: 'save_concept',
        status: 'applied',
        label: '已补充个人词卡',
        description: `「${safeSliceText(inserted.title, 60)}」`,
        canUndo: true,
        target: { kind: 'concept', conceptId: inserted.id },
        payload: change,
        undo: { kind: 'save_concept', conceptId: inserted.id, expectedRevision: inserted.revision },
        now: Date.now(),
      })
      return projectActionView(db, row)
    })
    // An enclosing transaction can still roll back. Its owner can call install after commit.
    if (!nested) installPersonalConcepts(db, bundle)
    return action
  }

  // 4. Direct apply: create_note
  if (change.kind === 'create_note') {
    assertNoControlChars(change.body, '笔记内容包含无效控制字符。')
    assertNoRawSecret(change.body, '笔记内容')
    checkTextListNoSecret(change.tags, '笔记标签')
    const targets = validateTargetsList(bundle, change.targets)

    return withTransaction(db, () => {
      const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
      if (innerReplay) return innerReplay

      let effectiveBody = change.body
      if (change.artifactId) {
        const artifact = getArtifact(db, groupId, change.artifactId)
        if (!artifact) throw new AgentProblem(404, '关联的展示对象不存在于当前书组。')
        if (!effectiveBody.trim()) {
          effectiveBody = formatArtifactForNote(bundle, artifact)
        }
      }
      if (!targets?.length && !effectiveBody.trim()) {
        throw new AgentProblem(422, '独立笔记内容不能为空。')
      }
      assertNoRawSecret(effectiveBody, '笔记内容')
      if (effectiveBody.length > 50_000) {
        throw new AgentProblem(422, '笔记内容过长。')
      }

      let created: AnnotationRecord
      try {
        created = createAnnotation(db, bundle, {
          opId: derivedAnnotationOpId(opId, 'create'),
          kind: 'note',
          body: effectiveBody,
          private: false,
          ...(change.tags?.length ? { tags: change.tags } : {}),
          target: targets?.[0] ?? null,
          ...(targets?.length ? { targets } : {}),
          ...(change.artifactId ? { artifactIds: [change.artifactId] } : {}),
        }).item
      } catch (error) {
        wrapAnnotationError(error)
      }

      const descParts: string[] = []
      if (targets?.length) descParts.push(`关联 ${targets.length} 处位置`)
      if (change.artifactId) descParts.push('附展示对象副本')
      const description = descParts.length ? descParts.join('，') : '已保存为普通笔记，可随时撤销。'

      const row = insertActionAndOperation(db, {
        groupId,
        id: randomUUID(),
        requestId,
        opId,
        requestHash,
        kind: 'create_note',
        status: 'applied',
        label: '已保存笔记',
        description,
        canUndo: true,
        target: { kind: 'note', id: created.id },
        payload: change,
        undo: { kind: 'create_note', noteId: created.id, expectedRevision: created.revision },
        now: Date.now(),
      })
      return projectActionView(db, row)
    })
  }

  // 5. Direct apply: append_note
  if (change.kind === 'append_note') {
    if (!change.noteId) throw new AgentProblem(422, '缺少要追加的笔记编号。')
    if (!Number.isSafeInteger(change.revision) || change.revision <= 0) {
      throw new AgentProblem(422, '缺少有效的笔记版本号。')
    }
    if (!change.body.trim()) throw new AgentProblem(422, '追加内容不能为空。')
    assertNoControlChars(change.body, '追加内容包含无效控制字符。')
    assertNoRawSecret(change.body, '追加内容')

    return withTransaction(db, () => {
      const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
      if (innerReplay) return innerReplay
      if (change.artifactId) assertArtifactInGroup(db, groupId, change.artifactId)

      const existing = assertOrdinaryNote(db, bundle, change.noteId, change.revision)
      const nextBody = existing.body ? `${existing.body}\n\n${change.body}` : change.body
      assertNoRawSecret(nextBody, '追加后笔记内容')
      if (nextBody.length > 50_000) {
        throw new AgentProblem(422, '追加后笔记内容超过最大长度限制。')
      }
      const prevArtifactIds = existing.artifactIds ? [...existing.artifactIds] : []
      const hadArtifactChange = Boolean(change.artifactId)
      const nextArtifactIds = change.artifactId
        ? Array.from(new Set([...prevArtifactIds, change.artifactId]))
        : undefined

      let updated: AnnotationRecord
      try {
        updated = updateAnnotation(db, bundle, change.noteId, {
          opId: derivedAnnotationOpId(opId, 'append'),
          revision: change.revision,
          body: nextBody,
          ...(nextArtifactIds ? { artifactIds: nextArtifactIds } : {}),
        }).item
      } catch (error) {
        wrapAnnotationError(error)
      }

      const row = insertActionAndOperation(db, {
        groupId,
        id: randomUUID(),
        requestId,
        opId,
        requestHash,
        kind: 'append_note',
        status: 'applied',
        label: '已追加到笔记',
        description: change.artifactId ? '已追加内容并附展示对象引用，可撤销。' : '已追加内容到普通笔记，可撤销。',
        canUndo: true,
        target: { kind: 'note', id: updated.id },
        payload: change,
        undo: {
          kind: 'append_note',
          noteId: updated.id,
          prevBody: existing.body,
          prevArtifactIds,
          hadArtifactChange,
          expectedRevision: updated.revision,
        },
        now: Date.now(),
      })
      return projectActionView(db, row)
    })
  }

  // 6. Pending confirmation: organize_notes (overwrite / delete-to-trash / batch tag)
  if (!change.notes.length || change.notes.length > 100) {
    throw new AgentProblem(422, '批量整理笔记至少需要 1 条且不超过 100 条普通笔记。')
  }
  const seenNoteIds = new Set<string>()
  for (const ref of change.notes) {
    if (!ref.id || !Number.isSafeInteger(ref.revision) || ref.revision <= 0) {
      throw new AgentProblem(422, '待整理笔记缺少有效编号或版本号。')
    }
    if (seenNoteIds.has(ref.id)) {
      throw new AgentProblem(422, '同一次批量操作中不能重复指定同一条笔记。')
    }
    seenNoteIds.add(ref.id)
  }
  if (!change.trash && change.tags === undefined && change.body === undefined) {
    throw new AgentProblem(422, '请指定要更新的标签、覆盖正文或移入回收站操作。')
  }
  if (change.trash && (change.tags !== undefined || change.body !== undefined)) {
    throw new AgentProblem(422, '移入回收站操作不能与正文覆盖或标签修改合并执行。')
  }
  if (change.body !== undefined) {
    if (change.body.length > 50_000) throw new AgentProblem(422, '笔记内容过长。')
    assertNoControlChars(change.body, '笔记内容包含无效控制字符。')
    assertNoRawSecret(change.body, '笔记内容')
  }
  checkTextListNoSecret(change.tags, '笔记标签')

  return withTransaction(db, () => {
    const innerReplay = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
    if (innerReplay) return innerReplay

    for (const ref of change.notes) {
      const current = assertOrdinaryNote(db, bundle, ref.id, ref.revision)
      if (!change.trash && change.body !== undefined && !current.anchor && !current.artifactIds?.length && !change.body.trim()) {
        throw new AgentProblem(422, '独立笔记覆盖后的内容不能为空。')
      }
    }

    const actionsText: string[] = []
    if (change.trash) actionsText.push('移入回收站')
    if (change.body !== undefined) actionsText.push('覆盖正文')
    if (change.tags !== undefined) {
      actionsText.push(change.tags.length ? `更新标签（${change.tags.join('、')}）` : '清空标签')
    }
    const label = change.trash
      ? '待确认：移入回收站'
      : change.body !== undefined
        ? '待确认：覆盖笔记内容'
        : '待确认：批量整理笔记'
    const description = `将影响 ${change.notes.length} 条普通笔记（${actionsText.join('、')}），确认后生效并可撤销。`
    const target: ReadingTarget | undefined =
      change.notes.length === 1 ? { kind: 'note', id: change.notes[0].id } : undefined

    const row = insertActionAndOperation(db, {
      groupId,
      id: randomUUID(),
      requestId,
      opId,
      requestHash,
      kind: 'organize_notes',
      status: 'pending',
      label,
      description,
      canUndo: false,
      target,
      payload: change,
      now: Date.now(),
    })
    return projectActionView(db, row)
  })
}

export function confirmAction(
  db: DatabaseSync,
  bundle: ReadingBundle,
  actionId: string,
  rawOpId: string,
): AgentAction {
  const groupId = bundle.group.id
  const opId = normalizeOpId(rawOpId)
  const requestHash = hashPayload('confirm', { actionId })

  return withTransaction(db, () => {
    const replayed = replayOperationIfPresent(db, groupId, opId, 'confirm', requestHash)
    if (replayed) return replayed

    const row = loadActionRow(db, groupId, actionId)
    if (!row) throw new AgentProblem(404, '找不到该待确认操作。')
    if (row.status !== 'pending') {
      throw new AgentProblem(409, '该操作已处理，无法重复确认。')
    }

    const payload = JSON.parse(row.payload_json) as PersonalChange

    if (payload.kind === 'manage_preferences') {
      let undo: UndoRecord
      let label: string
      let description: string
      if (payload.remove) {
        const before = applyPreferenceDelete(db, groupId, payload.id, payload.revision)
        undo = { kind: 'manage_preferences', mode: 'remove', before }
        label = '已删除偏好'
        description = `已删除 1 条${before.scope === 'global' ? '全局偏好' : '本组偏好'}，可撤销。`
      } else {
        const { entry, before } = applyPreferenceUpdate(db, groupId, payload.id, {
          revision: payload.revision,
          text: payload.text,
          enabled: payload.enabled,
        })
        undo = {
          kind: 'manage_preferences',
          mode: 'update',
          before,
          afterRevision: entry.revision,
        }
        label = payload.text !== undefined ? '已修改偏好' : entry.enabled ? '已启用偏好' : '已停用偏好'
        description = safeSliceText(entry.text, 120)
      }

      const now = Date.now()
      db.prepare(
        `UPDATE workbench_action
         SET status = 'applied', label = ?, description = ?, can_undo = 1, undo_json = ?, updated_at = ?
         WHERE group_id = ? AND id = ?`,
      ).run(label, description, JSON.stringify(undo), now, groupId, actionId)
      saveOperation(db, groupId, opId, 'confirm', requestHash, actionId, now)
      return projectActionView(db, loadActionRow(db, groupId, actionId)!)
    }

    if (payload.kind !== 'organize_notes') {
      throw new AgentProblem(409, '该操作无需确认。')
    }

    const snapshots = payload.notes.map(ref => {
      let current: AnnotationRecord
      try {
        current = getAnnotation(db, bundle, ref.id).item
      } catch {
        throw new AgentProblem(409, '部分关联笔记状态已变化，无法确认本次操作，请刷新后重试。')
      }
      if (current.private || current.deletedAt !== null || current.kind !== 'note' || current.revision !== ref.revision) {
        throw new AgentProblem(409, '部分关联笔记状态或版本已变化，无法确认本次操作，请刷新后重试。')
      }
      if (!payload.trash && payload.body !== undefined && !current.anchor && !current.artifactIds?.length && !payload.body.trim()) {
        throw new AgentProblem(422, '独立笔记覆盖后的内容不能为空。')
      }
      if (payload.body !== undefined) assertNoRawSecret(current.body, '待保留的笔记原文')
      if (payload.tags !== undefined) checkTextListNoSecret(current.tags, '待保留的笔记标签')
      return { ref, current }
    })

    const appliedItems: {
      noteId: string
      prevBody: string
      prevTags: string[]
      afterRevision: number
    }[] = []

    try {
      snapshots.forEach(({ ref, current }, index) => {
        const annOpId = derivedAnnotationOpId(opId, `confirm:${index}`)
        const res = payload.trash
          ? trashAnnotation(db, bundle, ref.id, { opId: annOpId, revision: ref.revision })
          : updateAnnotation(db, bundle, ref.id, {
              opId: annOpId,
              revision: ref.revision,
              ...(payload.body !== undefined ? { body: payload.body } : {}),
              ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
            })
        appliedItems.push({
          noteId: ref.id,
          prevBody: payload.body !== undefined ? current.body : '',
          prevTags: payload.tags !== undefined ? [...current.tags] : [],
          afterRevision: res.item.revision,
        })
      })
    } catch (error) {
      wrapAnnotationError(error)
    }

    const undo: UndoRecord = {
      kind: 'organize_notes',
      trash: Boolean(payload.trash),
      updatedBody: payload.body !== undefined,
      updatedTags: payload.tags !== undefined,
      items: appliedItems,
    }
    const label = payload.trash ? '已移入回收站' : payload.body !== undefined ? '已覆盖笔记内容' : '已整理笔记'
    const description = payload.trash
      ? `已将 ${appliedItems.length} 条普通笔记移入回收站，可撤销还原。`
      : `已更新 ${appliedItems.length} 条普通笔记，可撤销恢复。`

    const now = Date.now()
    db.prepare(
      `UPDATE workbench_action
       SET status = 'applied', label = ?, description = ?, can_undo = 1,
           target_json = ?, undo_json = ?, updated_at = ?
       WHERE group_id = ? AND id = ?`,
    ).run(
      label,
      description,
      payload.trash ? null : row.target_json,
      JSON.stringify(undo),
      now,
      groupId,
      actionId,
    )
    saveOperation(db, groupId, opId, 'confirm', requestHash, actionId, now)
    return projectActionView(db, loadActionRow(db, groupId, actionId)!)
  })
}

export function undoAction(
  db: DatabaseSync,
  bundle: ReadingBundle,
  actionId: string,
  rawOpId: string,
): AgentAction {
  const groupId = bundle.group.id
  const opId = normalizeOpId(rawOpId)
  const requestHash = hashPayload('undo', { actionId })

  let refreshConcepts = false

  const result = withTransaction(db, () => {
    const replayed = replayOperationIfPresent(db, groupId, opId, 'undo', requestHash)
    if (replayed) return replayed

    const row = loadActionRow(db, groupId, actionId)
    if (!row) throw new AgentProblem(404, '找不到该操作回执。')
    if (row.status !== 'applied' || row.can_undo !== 1 || !row.undo_json) {
      throw new AgentProblem(409, '该操作当前状态无法撤销。')
    }

    const undo = JSON.parse(row.undo_json) as UndoRecord

    const markUndone = (label: string, description: string): AgentAction => {
      const now = Date.now()
      db.prepare(
        `UPDATE workbench_action
         SET status = 'undone', label = ?, description = ?, can_undo = 0, target_json = NULL, updated_at = ?
         WHERE group_id = ? AND id = ?`,
      ).run(label, description, now, groupId, actionId)
      saveOperation(db, groupId, opId, 'undo', requestHash, actionId, now)
      return projectActionView(db, loadActionRow(db, groupId, actionId)!)
    }

    // 1. Undo save_preference
    if (undo.kind === 'save_preference') {
      syncLegacyInstructionsIn(db)
      const current = loadPreferenceRow(db, undo.entryId)
      if (
        !current ||
        current.scope !== undo.scope ||
        (undo.scope === 'group' && current.group_id !== groupId) ||
        Number(current.revision) !== undo.expectedRevision
      ) {
        throw new AgentProblem(409, '该偏好在保存后已被修改或删除，无法自动撤销。')
      }
      db.prepare('DELETE FROM workbench_preference WHERE id = ?').run(undo.entryId)
      return markUndone('已撤销保存偏好', '已移除本次新增的偏好记录。')
    }

    // 2. Undo manage_preferences
    if (undo.kind === 'manage_preferences') {
      syncLegacyInstructionsIn(db)
      if (undo.mode === 'remove') {
        restoreDeletedPreferenceRow(db, undo.before)
        return markUndone('已撤销删除偏好', '已恢复被删除的偏好记录。')
      }

      const current = loadPreferenceRow(db, undo.before.id)
      if (
        !current ||
        current.scope !== undo.before.scope ||
        (undo.before.scope === 'group' && current.group_id !== groupId) ||
        Number(current.revision) !== undo.afterRevision
      ) {
        throw new AgentProblem(409, '该偏好在修改后已被再次编辑，无法自动撤销。')
      }
      const nextRev = Number(current.revision) + 1
      db.prepare(
        `UPDATE workbench_preference
         SET text = ?, enabled = ?, revision = ?, updated_at = ?
         WHERE id = ?`,
      ).run(undo.before.text, undo.before.enabled, nextRev, Date.now(), undo.before.id)
      if (undo.before.id === LEGACY_PREFERENCE_ID) {
        syncLegacyInstructionsOut(db, undo.before.enabled === 1 ? undo.before.text : '')
      }
      return markUndone('已撤销修改偏好', '已恢复之前的偏好内容与状态。')
    }

    // 3. Undo save_concept
    if (undo.kind === 'save_concept') {
      deletePersonalConceptRow(db, groupId, undo.conceptId, undo.expectedRevision)
      refreshConcepts = true
      return markUndone('已撤销个人词卡', '已移除本次补充的个人词卡，出版词卡与既有笔记均不受影响。')
    }

    // 4. Undo create_note
    if (undo.kind === 'create_note') {
      let current: AnnotationRecord
      try {
        current = getAnnotation(db, bundle, undo.noteId).item
      } catch {
        throw new AgentProblem(409, '该笔记状态已变化或已移除，无法自动撤销。')
      }
      if (current.private || current.deletedAt !== null || current.revision !== undo.expectedRevision) {
        throw new AgentProblem(409, '该笔记在保存后已被修改、移入回收站或设为私密，无法自动撤销。')
      }
      try {
        const trashed = trashAnnotation(db, bundle, undo.noteId, {
          opId: derivedAnnotationOpId(opId, 'undo-create:trash'),
          revision: undo.expectedRevision,
        })
        deleteAnnotationPermanently(db, bundle, undo.noteId, {
          opId: derivedAnnotationOpId(opId, 'undo-create:delete'),
          revision: trashed.item.revision,
        })
      } catch (error) {
        wrapAnnotationError(error)
      }
      return markUndone('已撤销保存笔记', '已移除本次新建的笔记。')
    }

    // 5. Undo append_note
    if (undo.kind === 'append_note') {
      let current: AnnotationRecord
      try {
        current = getAnnotation(db, bundle, undo.noteId).item
      } catch {
        throw new AgentProblem(409, '该笔记状态已变化或已移除，无法自动撤销。')
      }
      if (current.private || current.deletedAt !== null || current.revision !== undo.expectedRevision) {
        throw new AgentProblem(409, '该笔记在追加后已被再次修改或转移，无法自动撤销。')
      }
      try {
        updateAnnotation(db, bundle, undo.noteId, {
          opId: derivedAnnotationOpId(opId, 'undo-append'),
          revision: undo.expectedRevision,
          body: undo.prevBody,
          ...(undo.hadArtifactChange ? { artifactIds: undo.prevArtifactIds } : {}),
        })
      } catch (error) {
        wrapAnnotationError(error)
      }
      return markUndone('已撤销追加笔记', '已恢复追加前的笔记内容。')
    }

    // 6. Undo organize_notes
    const verified = undo.items.map(item => {
      let current: AnnotationRecord
      try {
        current = getAnnotation(db, bundle, item.noteId).item
      } catch {
        throw new AgentProblem(409, '部分笔记已不存在，无法自动撤销本次批量操作。')
      }
      if (current.private) {
        throw new AgentProblem(409, '关联笔记状态已变化，无法自动撤销本次操作。')
      }
      if (undo.trash) {
        if (current.deletedAt === null || current.revision !== item.afterRevision) {
          throw new AgentProblem(409, '部分笔记已被还原或再次变更，无法自动撤销。')
        }
      } else {
        if (current.deletedAt !== null || current.revision !== item.afterRevision) {
          throw new AgentProblem(409, '部分笔记在整理后已被再次编辑或移入回收站，无法自动撤销。')
        }
      }
      return item
    })

    try {
      verified.forEach((item, index) => {
        const annOpId = derivedAnnotationOpId(opId, `undo-org:${index}`)
        if (undo.trash) {
          restoreAnnotation(db, bundle, item.noteId, { opId: annOpId, revision: item.afterRevision })
        } else {
          updateAnnotation(db, bundle, item.noteId, {
            opId: annOpId,
            revision: item.afterRevision,
            ...(undo.updatedBody ? { body: item.prevBody } : {}),
            ...(undo.updatedTags ? { tags: item.prevTags } : {}),
          })
        }
      })
    } catch (error) {
      wrapAnnotationError(error)
    }

    const label = undo.trash ? '已撤销移入回收站' : '已撤销批量整理'
    const description = undo.trash
      ? `已将 ${verified.length} 条笔记还原。`
      : `已恢复 ${verified.length} 条笔记修改前的内容与标签。`
    return markUndone(label, description)
  })

  if (refreshConcepts && !db.isTransaction) installPersonalConcepts(db, bundle)
  return result
}

export function saveArtifactAs(
  db: DatabaseSync,
  bundle: ReadingBundle,
  artifactId: string,
  input: SaveArtifact,
): AgentAction {
  const groupId = bundle.group.id
  const opId = normalizeOpId(input.opId)
  if ((input.as !== 'note' && input.targets !== undefined) ||
      (input.as !== 'append' && (input.noteId !== undefined || input.revision !== undefined))) {
    throw new AgentProblem(422, '保存参数与目标类型不符。')
  }
  const requestHash = hashPayload('save_artifact', { artifactId, ...input })
  const replayed = replayOperationIfPresent(db, groupId, opId, 'change', requestHash)
  if (replayed) return replayed
  const artifact = getArtifact(db, groupId, artifactId)
  if (!artifact) {
    throw new AgentProblem(404, '找不到要保存的展示对象。')
  }
  if (input.title !== undefined) {
    assertNoControlChars(input.title, '标题包含无效控制字符。')
    assertNoRawSecret(input.title, '标题')
  }

  if (input.as === 'note') {
    const body = formatArtifactForNote(bundle, artifact, input.title)
    const targets = input.targets ?? extractValidRangeTargets(bundle, artifact)
    return executePersonalChange(db, bundle, opId, {
      kind: 'create_note',
      body,
      ...(targets.length ? { targets } : {}),
      artifactId: artifact.id,
    }, requestHash)
  }

  if (input.as === 'append') {
    if (!input.noteId?.trim() || !Number.isSafeInteger(input.revision) || (input.revision ?? 0) <= 0) {
      throw new AgentProblem(422, '追加到已有笔记时必须提供有效的笔记编号与版本号。')
    }
    const body = formatArtifactForNote(bundle, artifact, input.title)
    return executePersonalChange(db, bundle, opId, {
      kind: 'append_note',
      noteId: input.noteId.trim(),
      revision: input.revision!,
      body,
      artifactId: artifact.id,
    }, requestHash)
  }

  // input.as === 'concept'
  const title = input.title?.trim() || artifact.title
  const definition = formatArtifactForConcept(bundle, artifact)
  const citations = artifact.citations.filter(cid => isAnchoredCitation(bundle, cid))
  return executePersonalChange(db, bundle, opId, {
    kind: 'save_concept',
    title,
    definition,
    ...(citations.length ? { citations } : {}),
    artifactId: artifact.id,
  }, requestHash)
}

export function listActionsByRequest(
  db: DatabaseSync,
  groupId: string,
  rawRequestId: string,
): AgentAction[] {
  const requestId = rawRequestId.trim()
  if (!requestId || !hasTable(db, 'workbench_action')) return []
  const rows = db
    .prepare(
      `SELECT * FROM workbench_action
       WHERE group_id = ? AND request_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(groupId, requestId) as unknown as ActionRow[]
  return rows.map(row => projectActionView(db, row))
}

/** Refresh the UI copy only. Saves made in the canvas happen after the original answer. */
export function refreshThreadActions(db: DatabaseSync, groupId: string, threads: Thread[]): Thread[] {
  if (!threads.length) return threads
  const byThread = new Map<string, Map<string, Message>>()
  for (const thread of threads) {
    const messages = new Map<string, Message>()
    byThread.set(thread.id, messages)
    for (const message of thread.messages) {
      if (message.role !== 'assistant') continue
      messages.set(message.id, message)
      if (message.artifacts) {
        message.artifacts = message.artifacts.map(item => scrubArtifactOnRead(db, groupId, item))
      }
      if (message.evidence) {
        message.evidence = message.evidence.filter(({ target }) =>
          target.kind !== 'note' || isOrdinaryActiveNote(db, groupId, target.id))
      }
      if (message.actions) {
        message.actions = message.actions.flatMap(action => {
          if (action.id.startsWith('nav:')) {
            const target = action.target
            return target?.kind === 'note' && !isOrdinaryActiveNote(db, groupId, target.id) ? [] : [action]
          }
          const current = loadActionRow(db, groupId, action.id)
          return current ? [projectActionView(db, current)] : []
        })
      }
    }
  }
  const saves = db.prepare(`
    SELECT a.*, f.thread_id, f.message_id
    FROM workbench_action a JOIN agent_artifact f
      ON f.group_id = a.group_id AND f.id = json_extract(a.payload_json, '$.artifactId')
    WHERE a.group_id = ? AND a.request_id = ''
    ORDER BY a.created_at, a.rowid`)
  for (const row of saves.iterate(groupId)) {
    const message = byThread.get(String(row.thread_id))?.get(String(row.message_id))
    if (!message || message.actions?.some(action => action.id === row.id)) continue
    const actions = message.actions ??= []
    actions.push(projectActionView(db, row as unknown as ActionRow))
  }
  return threads
}

export function deleteGroupActions(db: DatabaseSync, groupId: string): void {
  if (hasTable(db, 'workbench_operation')) {
    db.prepare('DELETE FROM workbench_operation WHERE group_id = ?').run(groupId)
  }
  if (hasTable(db, 'workbench_action')) {
    db.prepare('DELETE FROM workbench_action WHERE group_id = ?').run(groupId)
  }
}
