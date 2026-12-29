import type { NoteTarget } from '../../shared/location'
import type { AnnotationKind } from '../../shared/annotations'
import { libraryId } from '../library'

export interface NoteDraft {
  key: string
  annotationId: string | null
  baseRevision: number
  kind: AnnotationKind
  body: string
  color: string
  private: boolean
  tags: string[]
  target: NoteTarget | null
  targets?: NoteTarget[]
  excerpt: string
  locationLabel: string
  dirty: boolean
  pendingOpId: string | null
  updatedAt: number
}

const PREFIX = 'zhimo:ann:draft:v1:'

function groupPrefix(groupId: string): string | undefined {
  const library = libraryId()
  if (library) return `${PREFIX}${encodeURIComponent(library)}:${encodeURIComponent(groupId)}:`
}

function storageKey(groupId: string, key: string): string | undefined {
  const prefix = groupPrefix(groupId)
  if (prefix) return `${prefix}${encodeURIComponent(key)}`
}

export function makeOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function targetDraftKey(target: NoteTarget | null): string {
  if (!target) return 'new:independent'
  if (target.kind === 'reader') return `new:reader:${target.chapterId}:${target.blockId}:${target.from}-${target.to}`
  if (target.kind === 'source') return `new:source:${target.sourceId}:${target.block}:${target.from}-${target.to}`
  if (target.kind === 'block') return `new:block:${target.chapterId}:${target.blockId}`
  return `new:concept:${target.conceptId}`
}

/**
 * Persist non-private dirty drafts to localStorage for crash/retry recovery.
 * Private drafts are NEVER stored in browser persistent storage; switching a draft to private
 * immediately purges any prior localStorage entry.
 */
export function syncPublicDraft(groupId: string, draft: NoteDraft): void {
  try {
    const key = storageKey(groupId, draft.key)
    if (!key) return
    if (draft.private || !draft.dirty) {
      window.localStorage.removeItem(key)
      return
    }
    window.localStorage.setItem(key, JSON.stringify(draft))
  } catch {
    // Ignore storage quota or disabled-storage errors.
  }
}

export function removePublicDraft(groupId: string, draftKey: string): void {
  try {
    const key = storageKey(groupId, draftKey)
    if (key) window.localStorage.removeItem(key)
  } catch {
    // Ignore storage errors.
  }
}

export function loadPublicDrafts(groupId: string): Map<string, NoteDraft> {
  const result = new Map<string, NoteDraft>()
  try {
    const prefix = groupPrefix(groupId)
    if (!prefix) return result
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const fullKey = window.localStorage.key(i)
      if (!fullKey || !fullKey.startsWith(prefix)) continue
      const raw = window.localStorage.getItem(fullKey)
      if (!raw) continue
      const parsed = JSON.parse(raw) as NoteDraft
      if (!parsed || typeof parsed.key !== 'string' || parsed.private) {
        window.localStorage.removeItem(fullKey)
        continue
      }
      result.set(parsed.key, parsed)
    }
  } catch {
    // Ignore malformed or unavailable storage.
  }
  return result
}

export function clearPublicDrafts(groupId: string) {
  const prefix = groupPrefix(groupId)
  if (!prefix) return
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix)) localStorage.removeItem(key)
    }
  } catch { /* Storage may be unavailable in a restricted browser. */ }
}
