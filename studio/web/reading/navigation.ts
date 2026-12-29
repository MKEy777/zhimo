import type { Passage, ReaderGroup, ReadingPosition } from '../../shared/types'
import type { NoteTarget } from '../../shared/location'
import { validRange } from '../../shared/location'

function withinText(element: HTMLElement, node: Node, offset: number) {
  const range = document.createRange()
  range.setStart(element, 0)
  range.setEnd(node, offset)
  return range.toString().length
}

function charRect(element: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node) {
    const length = node.textContent?.length ?? 0
    if (offset < length) {
      const range = document.createRange()
      range.setStart(node, offset)
      range.setEnd(node, Math.min(length, offset + 1))
      return range.getBoundingClientRect()
    }
    offset -= length
    node = walker.nextNode()
  }
  return element.getBoundingClientRect()
}

export function align(scroller: HTMLElement, target: HTMLElement, offset: number, relativeTop = 24) {
  const text = target.querySelector<HTMLElement>('[data-reading-text]')
  const rect = text && offset > 0 ? charRect(text, offset) : target.getBoundingClientRect()
  // A font or viewport change may have made the stored offset unreachable.
  if (relativeTop >= scroller.clientHeight || relativeTop + rect.height <= 0) relativeTop = 24
  scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - relativeTop
}

export function readingAnchor(box: HTMLElement, previous?: ReadingPosition) {
  const blocks = box.querySelectorAll<HTMLElement>('[data-reading-block]')
  if (!blocks.length) return
  const frame = box.getBoundingClientRect()
  const top = frame.top + 25
  let low = 0
  let high = blocks.length - 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (blocks[middle].getBoundingClientRect().bottom <= top) low = middle + 1
    else high = middle
  }
  const maximum = Math.max(0, box.scrollHeight - box.clientHeight)
  const atEnd = maximum > 2 && maximum - box.scrollTop < 1
  const percent = atEnd ? 100 : Math.min(99, Math.max(0, Math.floor(box.scrollTop / Math.max(maximum, 1) * 100)))
  const block = atEnd ? blocks[blocks.length - 1] : blocks[low]
  const text = block.querySelector<HTMLElement>('[data-reading-text]')
  const textRect = text?.getBoundingClientRect()
  let offset = atEnd ? text?.textContent?.length || 0 : 0
  if (!atEnd && text && textRect && textRect.top < top && top < textRect.bottom) {
    const caret = document.caretRangeFromPoint?.(textRect.left + 2, top)
    if (caret && text.contains(caret.startContainer)) {
      offset = withinText(text, caret.startContainer, caret.startOffset)
    } else if (previous && previous.blockId === block.dataset.readingBlock && previous.chapterId === block.dataset.chapter) {
      // A modal or the workbench prevents hit testing the text behind it.
      offset = Math.min(previous.offset, text.textContent?.length ?? 0)
    }
  }
  const rect = text && offset ? charRect(text, offset) : block.getBoundingClientRect()
  const relativeTop = rect.top - frame.top
  return { position: { chapterId: block.dataset.chapter || '', blockId: block.dataset.readingBlock || '', offset, percent, relativeTop },
    relativeTop, scrollTop: box.scrollTop }
}

export function selectionIn(scroller: HTMLElement, group: ReaderGroup) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  if (!scroller.contains(range.commonAncestorContainer)) return
  const closestBlock = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-reading-block]')
  const first = closestBlock(range.startContainer)
  const last = closestBlock(range.endContainer)
  if (!first || !last || (!group.workbench && first !== last)) return
  const blocks = first === last ? [first] : Array.from(scroller.querySelectorAll<HTMLElement>('[data-reading-block]'))
  const start = blocks.indexOf(first)
  const end = blocks.indexOf(last)
  if (start < 0 || end < start) return
  const parts: Passage[] = []
  const targets: NoteTarget[] = []
  let length = 0
  for (const block of blocks.slice(start, end + 1)) {
    const { chapter: chapterId, readingBlock: blockId, kind } = block.dataset
    if (!chapterId || !blockId || !kind) return
    if (!group.workbench && !['p', 'quote', 'list'].includes(kind)) return
    const element = block.querySelector<HTMLElement>('[data-reading-text]')
    // Markdown may render the same substring more than once. Use the whole source block in that case.
    if (!element && kind === 'rich') {
      const source = group.chapters.find(ch => ch.id === chapterId)?.blocks.find(row => row.id === blockId)
      if (!source?.text || !range.intersectsNode(block.querySelector('.markdown') ?? block)) return
      parts.push({ chapterId, blockId, from: 0, to: source.text.length, text: source.text })
      targets.push({ kind: 'block', chapterId, blockId })
      length += source.text.length
      continue
    }
    if (!element || !range.intersectsNode(element)) continue
    const value = element.textContent ?? ''
    const from = element.contains(range.startContainer) ? withinText(element, range.startContainer, range.startOffset) : 0
    const to = element.contains(range.endContainer) ? withinText(element, range.endContainer, range.endOffset) : value.length
    if (from === to) continue
    const text = value.slice(from, to)
    if (!validRange(value, from, to, text)) return
    const part = { chapterId, blockId, from, to, text }
    parts.push(part)
    targets.push({ kind: 'reader', ...part })
    length += text.length
  }
  if (!parts.some(part => part.text.trim())) return
  const rect = range.getBoundingClientRect()
  return { passage: parts[0], parts, targets, length, rect, canSend: group.workbench || first.dataset.kind === 'p' }
}
