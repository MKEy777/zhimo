import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { defaultAgentPreferences, type AgentPreferences } from '../../shared/types.js'
import type { PreferenceEntry } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'
import {
  assertNoControlChars,
  assertNoRawSecret,
  containsRawSecret,
  hasTable,
  withTransaction,
} from './schema.js'

export const LEGACY_PREFERENCE_ID = 'legacy-instructions'
export const MAX_PREFERENCE_LENGTH = 600
const LEGACY_SYNC_META_KEY = 'legacy_instructions_synced'
const LEGACY_REVISION_KEY = 'legacy_instructions_last_deleted_revision'

export interface PreferenceRow {
  id: string
  scope: 'group' | 'global'
  group_id: string
  text: string
  enabled: number
  revision: number
  created_at: number
  updated_at: number
}

function toEntry(row: PreferenceRow): PreferenceEntry {
  return {
    id: row.id,
    scope: row.scope,
    text: row.text,
    enabled: row.enabled === 1,
    revision: Number(row.revision),
  }
}

export function normalizePreferenceText(raw: string): string {
  const text = raw.trim()
  if (!text) throw new AgentProblem(422, '偏好内容不能为空。')
  if (text.length > MAX_PREFERENCE_LENGTH) {
    throw new AgentProblem(422, `单条偏好不能超过 ${MAX_PREFERENCE_LENGTH} 个字符。`)
  }
  assertNoControlChars(text, '偏好内容包含无效控制字符。')
  assertNoRawSecret(text, '偏好内容')
  return text
}

function readLegacyPreferences(db: DatabaseSync): AgentPreferences | undefined {
  if (!hasTable(db, 'agent_preferences')) return undefined
  const row = db
    .prepare('SELECT value FROM agent_preferences WHERE singleton = 1')
    .get() as { value: string } | undefined
  if (!row) {
    return { ...defaultAgentPreferences }
  }
  try {
    const raw = JSON.parse(String(row.value)) as Record<string, unknown>
    const style =
      raw.style === 'example' || raw.style === 'steps' ? raw.style : defaultAgentPreferences.style
    const lookup = typeof raw.lookup === 'boolean' ? raw.lookup : defaultAgentPreferences.lookup
    const memory =
      raw.memory === 'auto' || raw.memory === 'manual' || raw.memory === 'off'
        ? raw.memory
        : typeof raw.historyTurns === 'number'
          ? raw.historyTurns === 0
            ? 'off'
            : 'auto'
          : defaultAgentPreferences.memory
    const original = typeof raw.instructions === 'string' ? raw.instructions.trim() : ''
    const instructions = containsRawSecret(original) ? '' : original.slice(0, MAX_PREFERENCE_LENGTH)
    return { style, lookup, memory, instructions }
  } catch {
    return { ...defaultAgentPreferences }
  }
}

function readSyncedLegacyText(db: DatabaseSync): string | undefined {
  const row = db
    .prepare('SELECT value FROM workbench_meta WHERE key = ?')
    .get(LEGACY_SYNC_META_KEY) as { value: string } | undefined
  return row ? String(row.value) : undefined
}

function writeSyncedLegacyText(db: DatabaseSync, text: string): void {
  writeMeta(db, LEGACY_SYNC_META_KEY, text)
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO workbench_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value)
}

function lastDeletedRevision(db: DatabaseSync): number {
  const row = db.prepare('SELECT value FROM workbench_meta WHERE key = ?').get(LEGACY_REVISION_KEY)
  return Number(row?.value ?? 0)
}

function removeInheritedPreference(db: DatabaseSync, revision: number): void {
  writeMeta(db, LEGACY_REVISION_KEY, String(revision))
  db.prepare('DELETE FROM workbench_preference WHERE id = ?').run(LEGACY_PREFERENCE_ID)
}

/**
 * Writes the inherited global preference text back into legacy agent_preferences
 * when that table exists (owned by Agent A), preserving style/lookup/memory.
 */
export function syncLegacyInstructionsOut(db: DatabaseSync, nextInstructions: string): void {
  const clean = nextInstructions.trim().slice(0, MAX_PREFERENCE_LENGTH)
  const legacy = readLegacyPreferences(db)
  if (legacy) {
    const updated: AgentPreferences = { ...legacy, instructions: clean }
    db.prepare('INSERT OR REPLACE INTO agent_preferences (singleton, value) VALUES (1, ?)').run(
      JSON.stringify(updated),
    )
  }
  writeSyncedLegacyText(db, clean)
}

/**
 * Reconciles legacy agent_preferences.instructions with the editable global
 * PreferenceEntry ('legacy-instructions'). Safe when agent_preferences does not exist.
 */
export function syncLegacyInstructionsIn(db: DatabaseSync): void {
  if (!hasTable(db, 'workbench_preference') || !hasTable(db, 'workbench_meta')) return
  const legacy = readLegacyPreferences(db)
  if (!legacy) return

  const currentLegacy = legacy.instructions
  const lastSynced = readSyncedLegacyText(db)
  const existing = db
    .prepare('SELECT * FROM workbench_preference WHERE id = ?')
    .get(LEGACY_PREFERENCE_ID) as PreferenceRow | undefined

  // Already in sync with what we last imported or wrote back.
  if (lastSynced !== undefined && lastSynced === currentLegacy) return

  const now = Date.now()
  if (currentLegacy) {
    if (!existing) {
      db.prepare(
        `INSERT INTO workbench_preference
          (id, scope, group_id, text, enabled, revision, created_at, updated_at)
         VALUES (?, 'global', '', ?, 1, ?, ?, ?)`,
      ).run(LEGACY_PREFERENCE_ID, currentLegacy, lastDeletedRevision(db) + 1, now, now)
    } else if (existing.text !== currentLegacy || existing.enabled !== 1) {
      db.prepare(
        `UPDATE workbench_preference
         SET text = ?, enabled = 1, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      ).run(currentLegacy, now, LEGACY_PREFERENCE_ID)
    }
  } else if (existing && lastSynced !== undefined) {
    // Legacy instructions was explicitly cleared in old Settings UI.
    removeInheritedPreference(db, existing.revision)
  }

  writeSyncedLegacyText(db, currentLegacy)
}

export function loadPreferenceRow(db: DatabaseSync, entryId: string): PreferenceRow | undefined {
  return db
    .prepare('SELECT * FROM workbench_preference WHERE id = ?')
    .get(entryId) as PreferenceRow | undefined
}

export function assertVisiblePreference(
  row: PreferenceRow | undefined,
  groupId: string,
): PreferenceRow {
  if (!row) throw new AgentProblem(404, '找不到该偏好记录。')
  if (row.scope === 'group' && row.group_id !== groupId) {
    throw new AgentProblem(404, '找不到该偏好记录。')
  }
  return row
}

function needsLegacySync(db: DatabaseSync): boolean {
  if (!hasTable(db, 'workbench_preference') || !hasTable(db, 'workbench_meta')) return false
  const legacy = readLegacyPreferences(db)
  if (!legacy) return false
  const lastSynced = readSyncedLegacyText(db)
  return lastSynced === undefined || lastSynced !== legacy.instructions
}

export function listPreferences(db: DatabaseSync, groupId: string): PreferenceEntry[] {
  if (!hasTable(db, 'workbench_preference')) return []
  if (needsLegacySync(db)) {
    withTransaction(db, () => {
      syncLegacyInstructionsIn(db)
    })
  }
  const rows = db
    .prepare(
      `SELECT * FROM workbench_preference
       WHERE (scope = 'group' AND group_id = ?) OR scope = 'global'
       ORDER BY CASE WHEN scope = 'group' THEN 0 ELSE 1 END, created_at ASC, id ASC`,
    )
    .all(groupId) as unknown as PreferenceRow[]
  return rows.map(toEntry)
}

export function insertPreferenceRow(
  db: DatabaseSync,
  groupId: string,
  input: { text: string; scope?: 'group' | 'global' },
): PreferenceEntry {
  const scope: 'group' | 'global' = input.scope ?? 'group'
  const text = normalizePreferenceText(input.text)
  const id = randomUUID()
  const now = Date.now()
  const targetGroupId = scope === 'group' ? groupId : ''

  db.prepare(
    `INSERT INTO workbench_preference
      (id, scope, group_id, text, enabled, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1, ?, ?)`,
  ).run(id, scope, targetGroupId, text, now, now)

  return { id, scope, text, enabled: true, revision: 1 }
}

export function createPreference(
  db: DatabaseSync,
  groupId: string,
  input: { text: string; scope?: 'group' | 'global' },
): PreferenceEntry {
  return withTransaction(db, () => {
    syncLegacyInstructionsIn(db)
    return insertPreferenceRow(db, groupId, input)
  })
}

export function applyPreferenceUpdate(
  db: DatabaseSync,
  groupId: string,
  entryId: string,
  input: { revision: number; text?: string; enabled?: boolean },
): { entry: PreferenceEntry; before: PreferenceRow } {
  if (input.text === undefined && input.enabled === undefined) {
    throw new AgentProblem(422, '请提供要更新的偏好内容或启用状态。')
  }
  const nextText = input.text !== undefined ? normalizePreferenceText(input.text) : undefined

  syncLegacyInstructionsIn(db)
  const existing = assertVisiblePreference(loadPreferenceRow(db, entryId), groupId)
  if (Number(existing.revision) !== input.revision) {
    throw new AgentProblem(409, '该偏好已被其他操作更新，请刷新后重试。')
  }

  const finalText = nextText ?? existing.text
  const finalEnabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled
  const nextRevision = Number(existing.revision) + 1
  const now = Date.now()

  db.prepare(
    `UPDATE workbench_preference
     SET text = ?, enabled = ?, revision = ?, updated_at = ?
     WHERE id = ?`,
  ).run(finalText, finalEnabled, nextRevision, now, entryId)

  if (entryId === LEGACY_PREFERENCE_ID) {
    syncLegacyInstructionsOut(db, finalEnabled === 1 ? finalText : '')
  }

  return {
    before: existing,
    entry: {
      id: existing.id,
      scope: existing.scope,
      text: finalText,
      enabled: finalEnabled === 1,
      revision: nextRevision,
    },
  }
}

export function updatePreference(
  db: DatabaseSync,
  groupId: string,
  entryId: string,
  input: { revision: number; text?: string; enabled?: boolean },
): PreferenceEntry {
  return withTransaction(db, () => applyPreferenceUpdate(db, groupId, entryId, input).entry)
}

export function applyPreferenceDelete(
  db: DatabaseSync,
  groupId: string,
  entryId: string,
  revision: number,
): PreferenceRow {
  syncLegacyInstructionsIn(db)
  const existing = assertVisiblePreference(loadPreferenceRow(db, entryId), groupId)
  if (Number(existing.revision) !== revision) {
    throw new AgentProblem(409, '该偏好已被其他操作更新，请刷新后再删除。')
  }

  if (entryId === LEGACY_PREFERENCE_ID) {
    removeInheritedPreference(db, existing.revision)
    syncLegacyInstructionsOut(db, '')
  } else {
    db.prepare('DELETE FROM workbench_preference WHERE id = ?').run(entryId)
  }
  return existing
}

export function deletePreference(
  db: DatabaseSync,
  groupId: string,
  entryId: string,
  revision: number,
): { ok: true } {
  withTransaction(db, () => {
    applyPreferenceDelete(db, groupId, entryId, revision)
  })
  return { ok: true }
}

export function restoreDeletedPreferenceRow(db: DatabaseSync, before: PreferenceRow): void {
  syncLegacyInstructionsIn(db)
  const conflict = loadPreferenceRow(db, before.id)
  if (conflict || (before.id === LEGACY_PREFERENCE_ID && lastDeletedRevision(db) !== before.revision)) {
    throw new AgentProblem(409, '该偏好已被重新创建或修改，无法自动撤销删除。')
  }
  const now = Date.now()
  const restoredRevision = Number(before.revision) + 1
  db.prepare(
    `INSERT INTO workbench_preference
      (id, scope, group_id, text, enabled, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    before.id,
    before.scope,
    before.group_id,
    before.text,
    before.enabled,
    restoredRevision,
    before.created_at,
    now,
  )
  if (before.id === LEGACY_PREFERENCE_ID) {
    syncLegacyInstructionsOut(db, before.enabled === 1 ? before.text : '')
  }
}

export function deleteGroupPreferences(db: DatabaseSync, groupId: string): void {
  if (!hasTable(db, 'workbench_preference')) return
  db.prepare("DELETE FROM workbench_preference WHERE scope = 'group' AND group_id = ?").run(groupId)
}
