import { StepMap } from 'prosemirror-transform'
import type { DatabaseSync } from 'node:sqlite'
import { validRange } from '../../shared/location.js'
import type { Paragraph, Passage, ReadingPosition } from '../../shared/types.js'
import { blockDigest, digestText, type StoredAnchorRow } from '../annotations/verify.js'
import { bumpContentRevision } from '../annotations/store.js'

export type RewriteStep = [start: number, oldSize: number, newSize: number]

export interface StoredReadingPosition extends ReadingPosition {
  sampledAt?: number
}

interface ChapterAnchor extends StoredAnchorRow {
  annotation_kind: 'highlight' | 'note'
  annotation_revision: number
  annotation_private: number
  annotation_deleted: number | null
}

export interface AnchorDelta {
  before: StoredAnchorRow
  after: StoredAnchorRow
}

export function rewriteStep(parts: readonly Passage[], replacement: readonly {text: string}[]): RewriteStep {
  const size = (rows: readonly {text: string}[]) =>
    rows.reduce((sum, row) => sum + row.text.length, rows.length - 1)
  return [parts[0].from, size(parts), size(replacement)]
}

function layout(blocks: readonly Paragraph[]) {
  let cursor = 0
  return blocks.map(block => {
    const slot = { block, start: cursor, end: cursor + block.text.length }
    cursor = slot.end + 1
    return slot
  })
}

type Layout = ReturnType<typeof layout>

function decode(slots: Layout, position: number) {
  const match = slots.find(slot => position >= slot.start && position <= slot.end)
  return match && { block: match.block, offset: position - match.start }
}

function mapper(before: Paragraph[], after: Paragraph[], step: RewriteStep, undo = false) {
  const oldSlots = new Map(layout(before).map(slot => [slot.block.id, slot]))
  const newSlots = layout(after)
  const [start, oldSize, newSize] = step
  const end = start + (undo ? newSize : oldSize)
  const forward = new StepMap(step)
  const map = undo ? forward.invert() : forward
  const last = after.at(-1)!
  return { oldSlots, newSlots, start, end, map, last }
}

function readChapterAnchors(db: DatabaseSync, groupId: string, chapterId: string): ChapterAnchor[] {
  return db.prepare(
    `SELECT an.*, a.kind AS annotation_kind, a.revision AS annotation_revision,
            a.private AS annotation_private, a.deleted_at AS annotation_deleted
       FROM annotation_anchor an JOIN annotation a
         ON a.group_id = an.group_id AND a.id = an.annotation_id
      WHERE an.group_id = ? AND an.chapter_id = ? AND an.status = 'attached'
        AND an.target_kind IN ('reader', 'block')
      ORDER BY an.annotation_id, an.seq`,
  ).all(groupId, chapterId) as unknown as ChapterAnchor[]
}

function anchorKey(row: StoredAnchorRow) {
  return JSON.stringify([row.annotation_id, row.seq])
}

function sameBinding(a: StoredAnchorRow, b: StoredAnchorRow) {
  return a.binding_id === b.binding_id && a.status === b.status &&
    a.target_kind === b.target_kind && a.block_id === b.block_id &&
    a.start_offset === b.start_offset && a.end_offset === b.end_offset &&
    a.at_end === b.at_end && a.excerpt === b.excerpt && a.content_hash === b.content_hash
}

function atEnd(row: StoredAnchorRow, block: Paragraph): StoredAnchorRow {
  return {
    ...row, target_kind: 'block', block_id: block.id, start_offset: null, end_offset: null,
    content_hash: blockDigest(block), at_end: 1,
  }
}

function liveSpan(row: StoredAnchorRow, block: Paragraph): row is StoredAnchorRow &
  { start_offset: number; end_offset: number } {
  return row.start_offset !== null && row.end_offset !== null &&
    row.content_hash === digestText(block.text) &&
    validRange(block.text, row.start_offset, row.end_offset, row.excerpt)
}

function mapAnchor(row: StoredAnchorRow, positions: ReturnType<typeof mapper>):
  { target: StoredAnchorRow; movedToEnd?: true } | undefined {
  const slot = positions.oldSlots.get(row.block_id)
  if (!slot) return
  const { start, end, map, last, newSlots } = positions
  if (row.target_kind === 'block') {
    if (row.content_hash !== blockDigest(slot.block)) return
    if (!row.at_end || (slot.end > start && slot.end <= end)) return { target: atEnd(row, last), movedToEnd: true }
    const point = decode(newSlots, map.map(slot.end, slot.end >= end ? 1 : -1))
    return point ? { target: atEnd(row, point.block) } : { target: atEnd(row, last), movedToEnd: true }
  }
  if (!liveSpan(row, slot.block)) return
  const from = slot.start + row.start_offset
  const to = slot.start + row.end_offset
  if (from < end && to > start) return { target: atEnd(row, last), movedToEnd: true }
  const mappedFrom = decode(newSlots, map.map(from, 1))
  const mappedTo = decode(newSlots, map.map(to, -1))
  if (mappedFrom && mappedTo && mappedFrom.block === mappedTo.block &&
      validRange(mappedFrom.block.text, mappedFrom.offset, mappedTo.offset, row.excerpt)) {
    return { target: {
      ...row, block_id: mappedFrom.block.id, start_offset: mappedFrom.offset, end_offset: mappedTo.offset,
      content_hash: digestText(mappedFrom.block.text),
    } }
  }
  return { target: atEnd(row, last), movedToEnd: true }
}

export function planAnchors(db: DatabaseSync, groupId: string, chapterId: string,
  before: Paragraph[], after: Paragraph[], step: RewriteStep, originalDeltas?: AnchorDelta[]) {
  const positions = mapper(before, after, step, Boolean(originalDeltas))
  const restore = new Map(originalDeltas?.map(delta => [anchorKey(delta.after), delta]))
  const deltas: AnchorDelta[] = []
  const versions: [string, number][] = []
  const notes = new Set<string>()
  const highlights = new Set<string>()
  for (const { annotation_kind, annotation_revision, annotation_private, annotation_deleted, ...row }
    of readChapterAnchors(db, groupId, chapterId)) {
    const prior = restore.get(anchorKey(row))
    // A user reattachment gets a new binding identity, even at the same address.
    const mapped = prior && sameBinding(row, prior.after) ? { target: prior.before } : mapAnchor(row, positions)
    if (!mapped || sameBinding(row, mapped.target)) continue
    deltas.push({ before: row, after: mapped.target })
    versions.push([row.annotation_id, annotation_revision])
    if (mapped.movedToEnd && !annotation_private && annotation_deleted === null) {
      const affected = annotation_kind === 'note' ? notes : highlights
      affected.add(row.annotation_id)
    }
  }
  return { deltas, versions, notes: notes.size, highlights: highlights.size }
}

export function countPreviewAnchors(db: DatabaseSync, groupId: string, parts: readonly Passage[]) {
  const byChapter = new Map<string, Map<string, Passage>>()
  for (const part of parts) {
    const index = byChapter.get(part.chapterId) ?? new Map<string, Passage>()
    index.set(part.blockId, part)
    byChapter.set(part.chapterId, index)
  }
  const notes = new Set<string>()
  const highlights = new Set<string>()
  for (const [chapterId, index] of byChapter) {
    for (const row of readChapterAnchors(db, groupId, chapterId)) {
      if (row.annotation_private || row.annotation_deleted !== null) continue
      const part = index.get(row.block_id)
      if (!part) continue
      if (row.target_kind === 'block' ||
          (row.start_offset !== null && row.end_offset !== null &&
            row.start_offset < part.to && row.end_offset > part.from)) {
        const affected = row.annotation_kind === 'note' ? notes : highlights
        affected.add(row.annotation_id)
      }
    }
  }
  return { notes: notes.size, highlights: highlights.size }
}

export function writeAnchorMigrations(db: DatabaseSync, groupId: string, deltas: AnchorDelta[], now: number) {
  if (!deltas.length) return
  const write = db.prepare(
    `UPDATE annotation_anchor
        SET target_kind = ?, block_id = ?, start_offset = ?, end_offset = ?, content_hash = ?, at_end = ?
      WHERE group_id = ? AND annotation_id = ? AND seq = ?`,
  )
  const touched = new Set<string>()
  for (const { after } of deltas) {
    write.run(after.target_kind, after.block_id, after.start_offset, after.end_offset,
      after.content_hash, after.at_end ?? 0, groupId, after.annotation_id, after.seq)
    touched.add(after.annotation_id)
  }
  const bump = db.prepare('UPDATE annotation SET revision = revision + 1, updated_at = ? WHERE group_id = ? AND id = ?')
  for (const id of touched) bump.run(now, groupId, id)
  bumpContentRevision(db, groupId, now)
}

export function mapReadingPosition(position: StoredReadingPosition | null, chapterId: string,
  before: Paragraph[], after: Paragraph[], step: RewriteStep, undo = false): StoredReadingPosition | null {
  if (!position || position.chapterId !== chapterId) return position
  const { oldSlots, newSlots, start, end, map, last } = mapper(before, after, step, undo)
  const slot = oldSlots.get(position.blockId)
  if (!slot) return position
  const point = slot.start + Math.min(slot.block.text.length, position.offset)
  if (point >= start && point < end) return { ...position, blockId: last.id, offset: last.text.length }
  const mapped = decode(newSlots, map.map(point, point >= end ? 1 : -1))
  return { ...position, blockId: mapped?.block.id ?? last.id, offset: mapped?.offset ?? last.text.length }
}
