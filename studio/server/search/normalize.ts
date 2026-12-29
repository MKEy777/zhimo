import { Locale, type DictGroup } from 'opencc-js'
import { validRange } from '../../shared/location.js'
import { SEARCH_MAX_MATCHES_PER_BLOCK, type SearchMatchOptions } from '../../shared/search.js'

export interface NormalizedOptions {
  ignoreCase: boolean
  zhVariant: boolean
}

export interface NormalizedSpanMap {
  norm: string
  starts: Int32Array
  ends: Int32Array
}

export interface RawMatch {
  from: number
  to: number
  text: string
  mapped: boolean
  snippet: string
  highlightFrom: number
  highlightTo: number
}

export interface BlockMatchResult {
  totalCount: number
  truncated: boolean
  matches: RawMatch[]
}

interface ZhTables {
  bmp: (string | undefined)[]
  astral: Map<number, string>
}

let cachedZhTables: ZhTables | null = null

function extractSingleCodePointDict(groups: readonly DictGroup[] | undefined): Map<number, number> {
  const result = new Map<number, number>()
  if (!groups) return result
  for (const group of groups) {
    // OpenCC loadDictGroup applies entries from back to front so earlier dicts take precedence.
    for (let g = group.length - 1; g >= 0; g--) {
      const dict = group[g]
      if (typeof dict === 'string') {
        if (!dict) continue
        for (const entry of dict.split('|')) {
          const space = entry.indexOf(' ')
          if (space <= 0) continue
          const left = entry.slice(0, space)
          const right = entry.slice(space + 1)
          const leftCp = singleCodePoint(left)
          const rightCp = singleCodePoint(right)
          if (leftCp !== -1 && rightCp !== -1) result.set(leftCp, rightCp)
        }
      } else {
        for (const [left, right] of dict) {
          const leftCp = singleCodePoint(left)
          const rightCp = singleCodePoint(right)
          if (leftCp !== -1 && rightCp !== -1) result.set(leftCp, rightCp)
        }
      }
    }
  }
  return result
}

function singleCodePoint(value: string): number {
  if (!value) return -1
  const cp = value.codePointAt(0)!
  const len = cp > 0xffff ? 2 : 1
  return value.length === len ? cp : -1
}

function getZhTables(): ZhTables {
  if (cachedZhTables) return cachedZhTables
  const ts = extractSingleCodePointDict(Locale.to.cn)
  const tw = extractSingleCodePointDict(Locale.from.tw)
  const hk = extractSingleCodePointDict(Locale.from.hk)

  // Values in ts are already simplified canonical forms; avoid folding them back via TW/HK reverse tables.
  const simplifiedTargets = new Set<number>(ts.values())
  const combined = new Map<number, number>(ts)
  for (const variantMap of [tw, hk]) {
    for (const [fromCp, midCp] of variantMap) {
      if (combined.has(fromCp) || simplifiedTargets.has(fromCp)) continue
      combined.set(fromCp, ts.get(midCp) ?? midCp)
    }
  }

  // Resolve transitive chains (e.g. 薴 -> 苧 -> 苎) so canonicalization is strictly idempotent.
  const resolved = new Map<number, number>()
  for (const start of combined.keys()) {
    let cur = start
    const seen = new Set<number>([cur])
    while (combined.has(cur)) {
      const next = combined.get(cur)!
      if (seen.has(next)) break
      seen.add(next)
      cur = next
    }
    if (cur !== start) resolved.set(start, cur)
  }

  const bmp = new Array<string | undefined>(65536)
  const astral = new Map<number, string>()
  for (const [fromCp, toCp] of resolved) {
    const replacement = String.fromCodePoint(toCp)
    if (fromCp <= 0xffff) bmp[fromCp] = replacement
    else astral.set(fromCp, replacement)
  }

  cachedZhTables = { bmp, astral }
  return cachedZhTables
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

export function isValidUtf16Boundary(text: string, pos: number): boolean {
  if (!Number.isSafeInteger(pos) || pos < 0 || pos > text.length) return false
  if (pos === 0 || pos === text.length) return true
  return !(isHighSurrogate(text.charCodeAt(pos - 1)) && isLowSurrogate(text.charCodeAt(pos)))
}

export function codePointCount(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) i++
    count++
  }
  return count
}

export function isAsciiString(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

export function normalizeOptions(options?: SearchMatchOptions): NormalizedOptions {
  return {
    ignoreCase: Boolean(options?.ignoreCase),
    zhVariant: Boolean(options?.zhVariant),
  }
}

/**
 * Deterministic, substring-preserving, code-point-wise text normalizer.
 * Guaranteed invariant: normalizeText(s, opts) === normalizeWithMap(s, opts).norm.
 */
export function normalizeText(text: string, options: NormalizedOptions): string {
  const { ignoreCase, zhVariant } = options
  if (!ignoreCase && !zhVariant) return text

  const zh = zhVariant ? getZhTables() : null
  const n = text.length
  let out = ''
  let last = 0

  for (let i = 0; i < n; ) {
    const code = text.charCodeAt(i)
    let cp = code
    let cpLen = 1
    if (isHighSurrogate(code) && i + 1 < n && isLowSurrogate(text.charCodeAt(i + 1))) {
      cp = ((code - 0xd800) << 10) + (text.charCodeAt(i + 1) - 0xdc00) + 0x10000
      cpLen = 2
    }

    let rep: string | undefined
    if (zh) {
      rep = cpLen === 1 ? zh.bmp[cp] : zh.astral.get(cp)
    }

    if (ignoreCase) {
      if (rep !== undefined) {
        const lower = rep.toLowerCase()
        if (lower !== rep) rep = lower
      } else if (cpLen === 1 && code >= 0x41 && code <= 0x5a) {
        rep = String.fromCharCode(code + 32)
      } else if (code >= 0x80) {
        const raw = cpLen === 2 ? text.slice(i, i + 2) : text[i]
        const lower = raw.toLowerCase()
        if (lower !== raw) rep = lower
      }
    }

    if (rep !== undefined) {
      out += text.slice(last, i) + rep
      last = i + cpLen
    }
    i += cpLen
  }

  return last === 0 ? text : out + text.slice(last)
}

/**
 * Normalizes text while recording exact UTF-16 [origStart, origEnd) for every
 * UTF-16 code unit in the normalized string.
 */
export function normalizeWithMap(text: string, options: NormalizedOptions): NormalizedSpanMap {
  const n = text.length
  if (!options.ignoreCase && !options.zhVariant) {
    const starts = new Int32Array(n + 1)
    const ends = new Int32Array(n)
    for (let i = 0; i < n; ) {
      const code = text.charCodeAt(i)
      const cpLen = isHighSurrogate(code) && i + 1 < n && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1
      for (let k = 0; k < cpLen; k++) {
        starts[i + k] = i
        ends[i + k] = i + cpLen
      }
      i += cpLen
    }
    starts[n] = n
    return { norm: text, starts, ends }
  }

  const zh = options.zhVariant ? getZhTables() : null
  const pieces: string[] = []
  const startList: number[] = []
  const endList: number[] = []

  for (let i = 0; i < n; ) {
    const code = text.charCodeAt(i)
    let cp = code
    let cpLen = 1
    if (isHighSurrogate(code) && i + 1 < n && isLowSurrogate(text.charCodeAt(i + 1))) {
      cp = ((code - 0xd800) << 10) + (text.charCodeAt(i + 1) - 0xdc00) + 0x10000
      cpLen = 2
    }

    let piece = zh ? (cpLen === 1 ? zh.bmp[cp] : zh.astral.get(cp)) : undefined
    if (piece === undefined) piece = cpLen === 2 ? text.slice(i, i + 2) : text[i]
    if (options.ignoreCase) {
      if (piece.length === 1) {
        const c = piece.charCodeAt(0)
        if (c >= 0x41 && c <= 0x5a) piece = String.fromCharCode(c + 32)
        else if (c >= 0x80) piece = piece.toLowerCase()
      } else {
        piece = piece.toLowerCase()
      }
    }

    pieces.push(piece)
    const origEnd = i + cpLen
    for (let k = 0; k < piece.length; k++) {
      startList.push(i)
      endList.push(origEnd)
    }
    i = origEnd
  }

  const norm = pieces.join('')
  const starts = new Int32Array(norm.length + 1)
  const ends = new Int32Array(norm.length)
  for (let k = 0; k < norm.length; k++) {
    starts[k] = startList[k]
    ends[k] = endList[k]
  }
  starts[norm.length] = n
  return { norm, starts, ends }
}

export function buildSnippet(text: string, from: number, to: number, radius = 36): {
  snippet: string
  highlightFrom: number
  highlightTo: number
} {
  let start = Math.max(0, from - radius)
  let end = Math.min(text.length, to + radius)

  // Never split a UTF-16 surrogate pair at snippet edges.
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start -= 1
  }
  if (end < text.length && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
    end += 1
  }

  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  const core = text.slice(start, end)
  const snippet = prefix + core + suffix
  const highlightFrom = prefix.length + (from - start)
  const highlightTo = prefix.length + (to - start)
  return { snippet, highlightFrom, highlightTo }
}

/**
 * Finds all non-overlapping occurrences of normalizedQuery in original text,
 * returning exact original UTF-16 ranges, mapping validity, and snippets.
 */
export function findBlockMatches(
  original: string,
  preNormalized: string | null,
  normalizedQuery: string,
  options: NormalizedOptions,
  maxMatches = SEARCH_MAX_MATCHES_PER_BLOCK,
): BlockMatchResult {
  if (!original || !normalizedQuery) {
    return { totalCount: 0, truncated: false, matches: [] }
  }

  const isExact = !options.ignoreCase && !options.zhVariant
  if (isExact) {
    let idx = original.indexOf(normalizedQuery)
    if (idx === -1) return { totalCount: 0, truncated: false, matches: [] }

    const matches: RawMatch[] = []
    let totalCount = 0
    const step = normalizedQuery.length

    while (idx !== -1) {
      const end = idx + step
      const slice = original.slice(idx, end)
      if (validRange(original, idx, end, slice)) {
        totalCount++
        if (matches.length < maxMatches) {
          const { snippet, highlightFrom, highlightTo } = buildSnippet(original, idx, end)
          matches.push({ from: idx, to: end, text: slice, mapped: true, snippet, highlightFrom, highlightTo })
        }
        idx = original.indexOf(normalizedQuery, end)
      } else {
        idx = original.indexOf(normalizedQuery, idx + 1)
      }
    }

    return { totalCount, truncated: totalCount > matches.length, matches }
  }

  const haystack = preNormalized ?? normalizeText(original, options)
  let first = haystack.indexOf(normalizedQuery)
  if (first === -1) return { totalCount: 0, truncated: false, matches: [] }

  const { norm, starts, ends } = normalizeWithMap(original, options)
  const matches: RawMatch[] = []
  let totalCount = 0
  const step = normalizedQuery.length
  let pos = first

  // If preNormalized matches norm (always true by invariant), scan norm from first hit.
  if (norm !== haystack) pos = norm.indexOf(normalizedQuery)

  while (pos !== -1) {
    const normEnd = pos + step
    const startClean = pos === 0 || starts[pos] >= ends[pos - 1]
    const endClean = normEnd === norm.length || starts[normEnd] >= ends[normEnd - 1]
    const origFrom = starts[pos]
    const origTo = ends[normEnd - 1]
    const slice = original.slice(origFrom, origTo)
    const mapped = startClean && endClean && validRange(original, origFrom, origTo, slice)

    totalCount++
    if (matches.length < maxMatches) {
      const { snippet, highlightFrom, highlightTo } = buildSnippet(original, origFrom, origTo)
      matches.push({ from: origFrom, to: origTo, text: slice, mapped, snippet, highlightFrom, highlightTo })
    }
    pos = norm.indexOf(normalizedQuery, normEnd)
  }

  return { totalCount, truncated: totalCount > matches.length, matches }
}

/** Fast count-only check for total occurrences in a block without allocating snippets or span maps. */
export function countOccurrencesInText(haystack: string, needle: string, exactOriginal: boolean): number {
  if (!haystack || !needle) return 0
  let idx = haystack.indexOf(needle)
  if (idx === -1) return 0
  let count = 0
  const step = needle.length
  while (idx !== -1) {
    if (!exactOriginal || (isValidUtf16Boundary(haystack, idx) && isValidUtf16Boundary(haystack, idx + step))) {
      count++
      idx = haystack.indexOf(needle, idx + step)
    } else {
      idx = haystack.indexOf(needle, idx + 1)
    }
  }
  return count
}
