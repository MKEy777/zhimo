import type { ReadingPosition } from '../../shared/types'

function readingText(node: Node | null) {
  return (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-reading-text]')
}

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
  return { position: { chapterId: block.dataset.chapter || '', blockId: block.dataset.readingBlock || '', offset, percent },
    relativeTop: rect.top - frame.top, scrollTop: box.scrollTop }
}

export function selectionIn(scroller: HTMLElement) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  const text = readingText(range.startContainer)
  if (!text || text !== readingText(range.endContainer) || !scroller.contains(text)) return
  const block = text.closest<HTMLElement>('[data-reading-block]')
  if (!block?.dataset.chapter || !block.dataset.readingBlock || !['p', 'quote', 'list'].includes(block.dataset.kind || '')) return
  const from = withinText(text, range.startContainer, range.startOffset)
  const to = withinText(text, range.endContainer, range.endOffset)
  const fragment = text.textContent?.slice(from, to) || ''
  if (!fragment.trim()) return
  const rect = range.getBoundingClientRect()
  return { canSend: block.dataset.kind === 'p', passage: { chapterId: block.dataset.chapter, blockId: block.dataset.readingBlock, from, to, text: fragment }, rect }
}
