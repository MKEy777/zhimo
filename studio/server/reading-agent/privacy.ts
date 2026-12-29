import type { DatabaseSync } from 'node:sqlite'
import type { NoteSearchRow } from '../../shared/location.js'
import type { AgentPreferences, TurnContext } from '../../shared/types.js'

export interface OrdinaryNote extends NoteSearchRow {
  updatedAt: number
}

export interface TurnNotePermission {
  /** True when lookup is off (global or turn) OR context.includeNotes === false. */
  disabled: boolean
  /** True ONLY when !disabled AND user explicitly requested reading/searching notes in this turn. */
  canSearch: boolean
  /** Verified ordinary non-private non-trashed notes in THIS group explicitly attached via noteIds. */
  attachedNotes: OrdinaryNote[]
  /** Set of IDs in attachedNotes. */
  attachedIds: Set<string>
}

export interface PrivacyTurnTracker {
  readonly noteIds: Set<string>
  readonly hasNotes: boolean
  recordNoteAccess(ids: string[]): void
}

export function createPrivacyTracker(initialAttachedIds: string[]): PrivacyTurnTracker {
  const noteIds = new Set(initialAttachedIds)
  return {
    noteIds,
    get hasNotes() { return noteIds.size > 0 },
    recordNoteAccess(ids) { for (const id of ids) noteIds.add(id) },
  }
}

export function hasSqlTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
}

/**
 * Live SQLite read of ordinary active notes in THIS group ONLY (`kind='note' AND private=0 AND deleted_at IS NULL`).
 * Never returns private notes, trashed notes, highlights, or notes from any other group.
 */
export function loadLiveOrdinaryNotes(db: DatabaseSync, groupId: string, onlyIds?: Iterable<string>): OrdinaryNote[] {
  if (!hasSqlTable(db, 'annotation')) return []
  const filterSet = onlyIds ? new Set(onlyIds) : undefined
  if (filterSet && filterSet.size === 0) return []

  const rows = db
    .prepare(
      `SELECT id, body, revision, updated_at FROM annotation
       WHERE group_id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(groupId) as { id: string; body: string; revision: number; updated_at: number }[]
  const filtered = filterSet ? rows.filter(row => filterSet.has(row.id)) : rows
  if (!filtered.length) return []

  const idSet = new Set(filtered.map(r => r.id))
  const excerpts = new Map<string, string>()
  if (hasSqlTable(db, 'annotation_anchor')) {
    const anchorRows = db
      .prepare('SELECT annotation_id, excerpt FROM annotation_anchor WHERE group_id = ? AND seq = 0')
      .all(groupId) as { annotation_id: string; excerpt: string }[]
    for (const row of anchorRows) {
      if (idSet.has(row.annotation_id)) excerpts.set(row.annotation_id, String(row.excerpt))
    }
  }

  const tagsById = new Map<string, string[]>()
  if (hasSqlTable(db, 'annotation_tag')) {
    const tagRows = db
      .prepare('SELECT annotation_id, tag FROM annotation_tag WHERE group_id = ? ORDER BY tag ASC')
      .all(groupId) as { annotation_id: string; tag: string }[]
    for (const row of tagRows) {
      if (!idSet.has(row.annotation_id)) continue
      let list = tagsById.get(row.annotation_id)
      if (!list) {
        list = []
        tagsById.set(row.annotation_id, list)
      }
      list.push(String(row.tag))
    }
  }

  return filtered.map(row => ({
    id: String(row.id),
    body: String(row.body),
    excerpt: excerpts.get(String(row.id)) ?? '',
    tags: tagsById.get(String(row.id)) ?? [],
    revision: Number(row.revision),
    updatedAt: Number(row.updated_at),
  }))
}

/**
 * Checks whether a single noteId is STILL an ordinary, active, non-private note in THIS group right now.
 */
export function isLiveOrdinaryNote(db: DatabaseSync, groupId: string, noteId: string): boolean {
  if (!hasSqlTable(db, 'annotation')) return false
  const row = db
    .prepare(
      `SELECT 1 FROM annotation
       WHERE group_id = ? AND id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL
       LIMIT 1`,
    )
    .get(groupId, noteId)
  return Boolean(row)
}

/**
 * Double-narrowing server permission resolver:
 * 1. Global setting `saved.lookup` AND per-turn `context.lookup` AND `context.includeNotes !== false`.
 * 2. When disabled, ALL note access (search AND manual noteIds) is blocked.
 * 3. General note search is allowed ONLY when user explicitly requested notes in this turn.
 * 4. Manual noteIds authorize ONLY those verified ordinary active notes in this group.
 */
export function resolveTurnNotePermission(input: {
  db: DatabaseSync
  groupId: string
  savedPrefs: AgentPreferences
  context?: TurnContext | { lookup: boolean; includeNotes?: boolean; includePreferences: boolean; includeHistory?: boolean; historyTurns?: number }
  explicitNoteRead: boolean
  requestedNoteIds?: string[]
}): TurnNotePermission {
  const { db, groupId, savedPrefs, context, explicitNoteRead, requestedNoteIds } = input
  const turnLookup = context ? context.lookup : true
  const effectiveLookup = savedPrefs.lookup && turnLookup
  const turnIncludeNotes = context && 'includeNotes' in context ? context.includeNotes : undefined
  const disabled = !effectiveLookup || turnIncludeNotes === false

  if (disabled) {
    return { disabled: true, canSearch: false, attachedNotes: [], attachedIds: new Set() }
  }

  const attachedNotes = requestedNoteIds?.length
    ? loadLiveOrdinaryNotes(db, groupId, requestedNoteIds)
    : []
  const attachedIds = new Set(attachedNotes.map(n => n.id))

  return {
    disabled: false,
    canSearch: explicitNoteRead,
    attachedNotes,
    attachedIds,
  }
}
