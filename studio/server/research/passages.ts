import type { Manuscript } from '../../shared/commission.js'

export interface Span { sourceId: string; block: number; from: number; to: number }
export type Passage = Span & { text: string; label?: string }

const navigation = /^(?:目\s*[录錄]|索引|(?:人名|地名|主题|主題|术语|術語|事项|事項|名目|文献|文獻|报刊|報刊)索引|(?:table of )?contents|(?:author |subject |name |general )?index|inhaltsverzeichnis|sachregister|table des matières|índice|sumário|目次|索\s*引|оглавление)$/iu
const navigationRow = /(?:\.{2,}|[·…⋯]{2,}|\s)\s*(?:\d+|[ivxlcdm]+)\s*$|^\s*\[.+\]\(#.+\)\s*$/iu
const sectionBoundary = /^(?:第\s*[一二三四五六七八九十百零\d]+\s*[卷篇章部]|(?:chapter|part|volume)\s+\w+)/iu

export function readingBlocks(source: Manuscript) {
  let nav = false
  return source.blocks.map(({ text, label, href }) => {
    const lines = text.trim().split(/\r?\n/u)
    const heading = lines[0].replace(/^#+\s+/u, '').trim()
    const startsNav = navigation.test(heading)
    const structuredNav = !!href && !!label && navigation.test(label.trim())
    if (startsNav) nav = true
    if (!startsNav && (label === text || sectionBoundary.test(heading))) nav = false
    const rows = startsNav ? lines.slice(1) : lines
    const excluded = !text.trim() || structuredNav || (nav && rows.every(line => navigationRow.test(line)))
    if (nav && !excluded) nav = false
    return !excluded
  })
}

function boundary(text: string, from: number, limit: number) {
  if (limit >= text.length) return text.length
  const start = from + Math.floor((limit - from) * 0.65)
  const tail = text.slice(start, limit)
  const paragraph = tail.lastIndexOf('\n\n')
  if (paragraph >= 0) return start + paragraph + 2
  const sentence = /[。！？.!?؛؟](?:[”’」』»])?(?:\s+|$)|[。！？；！？؛؟]|\n/gu
  const matches = [...tail.matchAll(sentence)]
  const last = matches.at(-1)
  if (last) return start + last.index + last[0].length
  const space = tail.search(/\s\S*$/u)
  if (space >= 0) return start + space + 1
  // Source offsets are UTF-16, but do not cut an astral character in half.
  const code = text.charCodeAt(limit)
  return code >= 0xdc00 && code <= 0xdfff ? limit - 1 : limit
}

export function passage(source: Manuscript, block: number, from: number, to: number): Passage {
  const item = source.blocks[block]
  return { sourceId: source.id, block, from, to, label: item.label?.slice(0, 120), text: item.text.slice(from, to) }
}

/** Each substantive source character is assigned once. A chunk never straddles physical files. */
export function partition(source: Manuscript, limit: number) {
  const chunks: Passage[][] = []
  let current: Passage[] = []
  let size = 0
  let excluded = 0
  const flags = readingBlocks(source)
  for (const [block, item] of source.blocks.entries()) {
    if (!flags[block]) {
      excluded += item.text.length
      continue
    }
    if (block > 0 && current.length && (item.label === item.text ||
      (item.href && source.blocks[block - 1].href !== item.href))) {
      chunks.push(current)
      current = []
      size = 0
    }
    for (let from = 0; from < item.text.length;) {
      let to = boundary(item.text, from, from + Math.min(6000, limit - 140))
      let row = passage(source, block, from, to)
      let length = JSON.stringify(row).length + 1
      while (length > limit && to - from > 2) {
        to = boundary(item.text, from, from + Math.max(2, Math.floor((to - from) / 2)))
        row = passage(source, block, from, to)
        length = JSON.stringify(row).length + 1
      }
      if (length > limit) throw new Error('模型上下文不足以容纳书稿的最小原文区间。')
      if (current.length && size + length > limit) {
        chunks.push(current)
        current = []
        size = 0
      }
      current.push(row)
      size += length
      from = to
    }
  }
  if (current.length) chunks.push(current)
  const total = source.blocks.reduce((sum, item) => sum + item.text.length, 0) - excluded
  return { chunks, excluded, flags, total }
}

export function subdivide(rows: Passage[]): Passage[][] {
  if (rows.length > 1) {
    const half = Math.ceil(rows.length / 2)
    return [rows.slice(0, half), rows.slice(half)]
  }
  const [row] = rows
  if (row.text.length < 160) return []
  const cut = boundary(row.text, 0, Math.ceil(row.text.length / 2))
  return [[{ ...row, to: row.from + cut, text: row.text.slice(0, cut) }],
    [{ ...row, from: row.from + cut, text: row.text.slice(cut) }]]
}

export function spanOf({ sourceId, block, from, to }: Span): Span {
  return { sourceId, block, from, to }
}

export class SpanCoverage {
  private ranges = new Map<string, Map<number, Span[]>>()
  private count = 0

  get length() { return this.count }

  missing(span: Span): Span[] {
    const missing: Span[] = []
    let from = span.from
    for (const range of this.ranges.get(span.sourceId)?.get(span.block) ?? []) {
      if (range.to <= from) continue
      if (range.from >= span.to) break
      if (range.from > from) missing.push({ ...span, from, to: range.from })
      from = Math.max(from, range.to)
    }
    if (from < span.to) missing.push({ ...span, from })
    return missing
  }

  add(spans: Span[]) {
    for (const span of spans) {
      const blocks = this.ranges.get(span.sourceId) ?? new Map<number, Span[]>()
      this.ranges.set(span.sourceId, blocks)
      const ranges = blocks.get(span.block) ?? []
      const merged = { ...span }
      const kept = ranges.filter(range => {
        if (range.to < merged.from || range.from > merged.to) return true
        merged.from = Math.min(merged.from, range.from)
        merged.to = Math.max(merged.to, range.to)
        this.count -= range.to - range.from
        return false
      })
      const index = kept.findIndex(range => range.from > merged.to)
      kept.splice(index < 0 ? kept.length : index, 0, merged)
      blocks.set(span.block, kept)
      this.count += merged.to - merged.from
    }
  }
}
