import type { ReaderMark } from '../../shared/location'

export type Hit = { from: number; to: number }

export function blockKey(chapterId: string, blockId: string) {
  return JSON.stringify([chapterId, blockId])
}

export function indexMarks(marks: ReaderMark[]) {
  const byBlock = new Map<string, ReaderMark[]>()
  for (const mark of marks) {
    const key = blockKey(mark.chapterId, mark.blockId)
    const entries = byBlock.get(key) ?? []
    entries.push(mark)
    byBlock.set(key, entries)
  }
  return byBlock
}

/** Intersect marks with each text run without splitting an interactive concept into separate buttons. */
export function fragments(from: number, to: number, marks: ReaderMark[], hit?: Hit) {
  const boundaries = new Set([from, to])
  for (const span of hit ? [...marks, hit] : marks) {
    if (span.from > from && span.from < to) boundaries.add(span.from)
    if (span.to > from && span.to < to) boundaries.add(span.to)
  }
  const points = [...boundaries].sort((a, b) => a - b)
  return points.slice(1).map((end, i) => ({
    from: points[i], to: end,
    found: !!hit && hit.from <= points[i] && end <= hit.to,
    marks: marks.filter(mark => mark.from <= points[i] && end <= mark.to),
  }))
}
