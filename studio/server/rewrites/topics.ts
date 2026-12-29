import type { Chapter, Paragraph, ReaderGroup } from '../../shared/types.js'

export interface TopicDelta {
  index: number
  removed: string[]
  inserted: string[]
  before: string[]
  after: string[]
}

export function planTopics(group: ReaderGroup, chapter: Chapter, beforeBlocks: Paragraph[], afterBlocks: Paragraph[]) {
  const touched = new Set(beforeBlocks.map(block => block.id))
  const first = chapter.blocks.findIndex(block => touched.has(block.id))
  const after = [
    ...chapter.blocks.slice(0, first), ...afterBlocks, ...chapter.blocks.slice(first + beforeBlocks.length),
  ]
  const heading = chapter.blocks.slice(0, first).findLast(block => block.kind === 'h2' || block.kind === 'h3')
  const argumentsAdded = afterBlocks.filter(block => block.citations.length > 0).map(block => block.id)
  const deltas: TopicDelta[] = []
  group.topics?.forEach((topic, index) => {
    if (topic.chapterId !== chapter.id) return
    const removed = topic.argumentIds.filter(id => touched.has(id))
    const inserted = removed.length || heading?.id === topic.headingId ? argumentsAdded : []
    if (!removed.length && !inserted.length) return
    const keep = new Set(topic.argumentIds.filter(id => !touched.has(id)))
    for (const id of inserted) keep.add(id)
    const ordered = after.map(block => block.id).filter(id => keep.delete(id))
    deltas.push({ index, removed, inserted, before: topic.argumentIds, after: [...ordered, ...keep] })
  })
  return deltas
}

export function rewriteTopics(group: ReaderGroup, chapter: Chapter, deltas: TopicDelta[], undo = false) {
  const indexed = new Map(deltas.map(delta => [delta.index, delta]))
  return group.topics?.map((topic, index) => {
    const delta = indexed.get(index)
    if (!delta || topic.chapterId !== chapter.id) return topic
    const expected = undo ? delta.after : delta.before
    const next = undo ? delta.before : delta.after
    if (JSON.stringify(topic.argumentIds) === JSON.stringify(expected)) return { ...topic, argumentIds: next }

    // A disjoint revision may have updated another argument in the same topic.
    const remove = new Set(undo ? delta.inserted : delta.removed)
    const add = undo ? delta.removed : delta.inserted
    const keep = new Set([...topic.argumentIds.filter(id => !remove.has(id)), ...add])
    const ordered = chapter.blocks.map(block => block.id).filter(id => keep.delete(id))
    return { ...topic, argumentIds: [...ordered, ...keep] }
  })
}
