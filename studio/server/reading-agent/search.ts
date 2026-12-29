import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { validRange } from '../../shared/location.js'
import type { Commission } from '../../shared/commission.js'
import type { Citation, ReadingBundle, SourceDocument } from '../../shared/types.js'
import type { EvidenceLink, SourceImageRef } from '../../shared/workbench.js'
import { EvidenceIndex } from '../commission/search.js'
import { digest } from '../commission/store.js'
import { readIllustration } from '../ingest/index.js'
import { listZip, openZip, readZipEntry } from '../ingest/zip.js'
import { decodeText } from '../ingest/decode.js'
import { SearchEngine } from '../search/engine.js'
import { normalizeOptions } from '../search/normalize.js'
import { buildFacets, computeContentRevision, computeDynamicRevision, computeSourceRevision } from '../search/revision.js'
import { hasSqlTable } from './privacy.js'

export interface SourceSearchResultItem {
  sourceId: string
  sourceTitle: string
  bookId: string
  bookTitle?: string
  block: number
  page?: number
  label?: string
  ocr?: boolean
  snippet: string
  from: number
  to: number
  matchText: string
  citedByIds: string[]
  engine: 'search_engine' | 'qmd'
}

export interface VerifiedCitationResult {
  verified: boolean
  citation?: Citation
  evidence?: EvidenceLink
  context?: string
  reason?: string
}

export interface LocalSourceImageListing {
  sourceId: string
  sourceTitle: string
  format: 'pdf' | 'epub' | 'text'
  totalPages?: number
  items: {
    ref: SourceImageRef
    label: string
  }[]
}

const snippet = (text: string, index = 0, size = 500) => {
  const start = Math.max(0, index - Math.floor(size / 4))
  const end = Math.min(start + size, text.length)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function citedIdsBySourceBlock(bundle: ReadingBundle): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const cite of Object.values(bundle.group.citations)) {
    const key = `${cite.sourceId}\0${cite.block}`
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(cite.id)
  }
  return map
}

function materialMetaOf(db: DatabaseSync, groupId: string, sourceId: string, bookId: string) {
  if (!hasSqlTable(db, 'commission')) return undefined
  const row = db.prepare('SELECT state FROM commission WHERE id = ?').get(groupId) as { state: string } | undefined
  if (!row) return undefined
  try {
    const job = JSON.parse(String(row.state)) as Commission
    return job.materials?.find(item => item.id === sourceId) ?? job.materials?.find(item => item.id === bookId)
  } catch {
    return undefined
  }
}

export function createReadingSearchEngine(): SearchEngine {
  return new SearchEngine({ ftsMode: 'memory', maxCachedGroups: 6 })
}

/**
 * Full-text search across ALL primary source blocks of THIS group (including materials
 * not cited by the reader), prioritizing the existing `SearchEngine` and falling back
 * to QMD (`EvidenceIndex`) + Chinese word segmentation when literal matches are empty.
 */
export async function searchAllSources(input: {
  engine: SearchEngine
  bundle: ReadingBundle
  dataDir: string
  query: string
  bookId?: string
  sourceId?: string
  ignoreCase?: boolean
  zhVariant?: boolean
  limit?: number
  signal?: AbortSignal
}): Promise<SourceSearchResultItem[]> {
  const { engine, bundle, dataDir, bookId, sourceId, signal } = input
  const query = input.query.trim()
  if (!query) return []
  signal?.throwIfAborted()

  const limit = Math.max(1, Math.min(10, input.limit ?? 6))
  const groupId = bundle.group.id
  const sourceRevision = computeSourceRevision(bundle.sources)
  if (!engine.hasSources(groupId, sourceRevision)) {
    engine.syncSources(groupId, sourceRevision, bundle.sources)
  }

  const citedMap = citedIdsBySourceBlock(bundle)
  const bookMap = new Map(bundle.group.books.map(b => [b.id, b]))
  const options = normalizeOptions({
    ignoreCase: input.ignoreCase ?? true,
    zhVariant: input.zhVariant ?? false,
  })
  const dynamicRevision = computeDynamicRevision(bundle, [])
  const revision = computeContentRevision(sourceRevision, dynamicRevision)
  const facets = buildFacets(bundle, [])

  const response = engine.search({
    groupId,
    query,
    scope: 'source',
    filters: {
      ...(bookId ? { bookId } : {}),
      ...(sourceId ? { sourceId } : {}),
    },
    options,
    offset: 0,
    limit,
    dynamic: {
      groupId,
      books: bundle.group.books,
      chapters: bundle.group.chapters,
      concepts: bundle.group.concepts,
      notes: [],
      facets,
      revision,
    },
    isCancelled: () => Boolean(signal?.aborted),
  })

  if (response.items.length > 0) {
    return response.items.map(hit => {
      const primary = hit.matches[0]
      const sId = hit.sourceId!
      const blkIdx = hit.blockIndex ?? 0
      const src = bundle.sources.find(s => s.id === sId)
      const blk = src?.blocks[blkIdx]
      return {
        sourceId: sId,
        sourceTitle: hit.title,
        bookId: hit.bookId ?? src?.bookId ?? '',
        bookTitle: hit.bookTitle ?? bookMap.get(hit.bookId ?? '')?.title,
        block: blkIdx,
        ...(blk?.page !== undefined ? { page: blk.page } : {}),
        ...(blk?.label ? { label: blk.label } : {}),
        ...(blk?.ocr ? { ocr: true } : {}),
        snippet: hit.snippet,
        from: primary?.from ?? 0,
        to: primary?.to ?? 0,
        matchText: primary?.text ?? '',
        citedByIds: citedMap.get(`${sId}\0${blkIdx}`) ?? [],
        engine: 'search_engine' as const,
      }
    })
  }

  // Fallback: QMD (EvidenceIndex) / multi-term recall across all matching primary sources
  const candidateSources = bundle.sources.filter(src => {
    if (sourceId && src.id !== sourceId) return false
    if (bookId && src.bookId !== bookId) return false
    return src.blocks.length > 0
  })
  if (!candidateSources.length) return []

  const flatRows = candidateSources.flatMap(src =>
    src.blocks.map((blk, blockIndex) => ({ src, blk, blockIndex })),
  )
  const useDiskQmd = Boolean(dataDir && dataDir !== '.' && existsSync(dataDir))
  let hitIndices: number[] = []
  if (useDiskQmd) {
    const searchRoot = /^[a-f0-9-]{36}$/i.test(groupId)
      ? join(dataDir, 'materials', groupId, 'index')
      : join(dataDir, 'library-index', digest(groupId).slice(0, 24))
    const qmdIndex = new EvidenceIndex(
      searchRoot,
      { id: `${groupId}:all-sources`, blocks: flatRows.map(r => ({ text: r.blk.text })) },
      'source',
    )
    hitIndices = await qmdIndex.search(query, limit, signal ?? new AbortController().signal).catch(() => [])
  } else {
    // Pure in-memory Chinese word-segmented scoring fallback when no real dataDir exists (e.g. :memory: tests)
    const terms = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(query))
      .filter(seg => seg.isWordLike && seg.segment.trim().length > 1)
      .map(seg => seg.segment.trim().toLowerCase())
      .slice(0, 16)
    if (!terms.length) terms.push(query.toLowerCase())
    const scored: { idx: number; score: number }[] = []
    for (let idx = 0; idx < flatRows.length; idx++) {
      signal?.throwIfAborted()
      const lower = flatRows[idx].blk.text.toLowerCase()
      const hits = terms.filter(t => lower.includes(t)).length
      if (hits > 0) scored.push({ idx, score: hits })
    }
    scored.sort((a, b) => b.score - a.score)
    hitIndices = scored.slice(0, limit).map(s => s.idx)
  }

  return hitIndices.slice(0, limit).flatMap(idx => {
    const row = flatRows[idx]
    if (!row) return []
    const { src, blk, blockIndex } = row
    const terms = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(query))
      .filter(seg => seg.isWordLike && seg.segment.trim().length > 1)
      .map(seg => seg.segment.trim())
    const firstTerm = terms.find(t => blk.text.toLowerCase().includes(t.toLowerCase())) ?? query
    const pos = blk.text.toLowerCase().indexOf(firstTerm.toLowerCase())
    const from = pos >= 0 ? pos : 0
    const to = pos >= 0 ? pos + firstTerm.length : Math.min(blk.text.length, 40)
    return [{
      sourceId: src.id,
      sourceTitle: src.title,
      bookId: src.bookId,
      bookTitle: bookMap.get(src.bookId)?.title,
      block: blockIndex,
      ...(blk.page !== undefined ? { page: blk.page } : {}),
      ...(blk.label ? { label: blk.label } : {}),
      ...(blk.ocr ? { ocr: true } : {}),
      snippet: snippet(blk.text, from, 420),
      from,
      to,
      matchText: blk.text.slice(from, to),
      citedByIds: citedMap.get(`${src.id}\0${blockIndex}`) ?? [],
      engine: 'qmd' as const,
    }]
  })
}

export function readSourceContextWindow(
  bundle: ReadingBundle,
  sourceId: string,
  block: number,
  before = 2,
  after = 2,
) {
  const source = bundle.sources.find(s => s.id === sourceId)
  if (!source) return undefined
  if (!Number.isSafeInteger(block) || block < 0 || block >= source.blocks.length) return undefined
  const citedMap = citedIdsBySourceBlock(bundle)
  const book = bundle.group.books.find(b => b.id === source.bookId)
  const safeBefore = Math.max(0, Math.min(6, Math.trunc(before)))
  const safeAfter = Math.max(0, Math.min(6, Math.trunc(after)))
  const start = Math.max(0, block - safeBefore)
  const end = Math.min(source.blocks.length, block + safeAfter + 1)
  return {
    sourceId: source.id,
    sourceTitle: source.title,
    bookId: source.bookId,
    bookTitle: book?.title,
    author: book?.author,
    totalBlocks: source.blocks.length,
    centerBlock: block,
    start,
    blocks: source.blocks.slice(start, end).map((blk, i) => {
      const idx = start + i
      return {
        block: idx,
        text: blk.text.length > 2000 ? blk.text.slice(0, 2000) + '…' : blk.text,
        ...(blk.label ? { label: blk.label } : {}),
        ...(blk.page !== undefined ? { page: blk.page } : {}),
        ...(blk.ocr ? { ocr: true } : {}),
        ...(blk.href ? { hasSectionRef: true } : {}),
        citedByIds: citedMap.get(`${source.id}\0${idx}`) ?? [],
      }
    }),
  }
}

export function verifyCitationInBundle(
  bundle: ReadingBundle,
  input: {
    citationId?: string
    sourceId?: string
    bookId?: string
    block?: number
    offset?: number
    quote?: string
    label?: string
  },
): VerifiedCitationResult {
  const sourcesById = new Map(bundle.sources.map(s => [s.id, s]))

  // 1. Verify an existing citationId
  if (input.citationId && !input.quote) {
    const existing = Object.hasOwn(bundle.group.citations, input.citationId) ? bundle.group.citations[input.citationId] : undefined
    if (!existing) {
      return { verified: false, reason: `当前书组找不到引文编号 ${input.citationId}。` }
    }
    const source = sourcesById.get(existing.sourceId)
    const blk = source?.blocks[existing.block]
    if (!source || source.bookId !== existing.bookId || !blk || !validRange(blk.text, existing.offset, existing.offset + existing.quote.length, existing.quote)) {
      return { verified: false, reason: `引文 ${input.citationId} 无法在原著中精确核对，请改查原著原文。` }
    }
    return {
      verified: true,
      citation: existing,
      evidence: {
        label: existing.label,
        target: {
          kind: 'source',
          sourceId: existing.sourceId,
          block: existing.block,
          from: existing.offset,
          to: existing.offset + existing.quote.length,
          text: existing.quote,
        },
      },
      context: snippet(blk.text, existing.offset, 700),
    }
  }

  // 2. Verify a direct quote against THIS group's primary sources
  const quote = input.quote
  if (!quote?.trim()) {
    return { verified: false, reason: '请提供待核验的 citationId 或原著直接引语 quote。' }
  }

  const candidateSources: SourceDocument[] = input.sourceId
    ? (sourcesById.has(input.sourceId) ? [sourcesById.get(input.sourceId)!] : [])
    : input.bookId
      ? bundle.sources.filter(s => s.bookId === input.bookId)
      : bundle.sources

  if (!candidateSources.length) {
    return { verified: false, reason: '在当前书组找不到指定的原著文件或书目。' }
  }

  if (input.block !== undefined && !input.sourceId || input.offset !== undefined && input.block === undefined) {
    return { verified: false, reason: '精确核验时请同时提供 sourceId 和 block，再按需指定 offset。' }
  }

  let matched: { source: SourceDocument; block: number; offset: number } | undefined
  for (const source of candidateSources) {
    if (input.bookId && source.bookId !== input.bookId) continue
    const start = input.block ?? 0
    const end = input.block === undefined ? source.blocks.length : start + 1
    for (let block = start; block < end; block++) {
      const text = source.blocks[block]?.text
      if (!text) continue
      const offset = input.offset ?? text.indexOf(quote)
      if (!validRange(text, offset, offset + quote.length, quote)) continue
      if (matched || (input.offset === undefined && text.indexOf(quote, offset + 1) >= 0)) {
        return { verified: false, reason: '原著中有多个相同引语，请指定 sourceId、block 和准确 offset。' }
      }
      matched = { source, block, offset }
    }
  }

  if (!matched) {
    return { verified: false, reason: '原著中未找到完全一致的直接引语，请先用 search_sources 或 read_source_context 查阅原文。' }
  }

  const { source, block, offset } = matched
  const blk = source.blocks[block]

  // Reuse an existing anchored citation if identical
  const reused = Object.values(bundle.group.citations).find(
    c => c.sourceId === source.id && c.block === block && c.offset === offset && c.quote === quote && c.bookId === source.bookId,
  )
  const label = input.label?.trim() || reused?.label ||
    [source.title, blk.label || (blk.page !== undefined ? `第 ${blk.page} 页` : `第 ${block + 1} 段`)].filter(Boolean).join(' · ')
  const citationId = reused?.id || input.citationId?.trim() ||
    `cite-${createHash('sha256').update(JSON.stringify([source.id, block, offset, quote])).digest('hex').slice(0, 16)}`

  const citation: Citation = reused ?? {
    id: citationId,
    bookId: source.bookId,
    label,
    quote,
    sourceId: source.id,
    block,
    offset,
  }

  return {
    verified: true,
    citation,
    evidence: {
      label: citation.label,
      target: {
        kind: 'source',
        sourceId: citation.sourceId,
        block: citation.block,
        from: citation.offset,
        to: citation.offset + citation.quote.length,
        text: citation.quote,
      },
    },
    context: snippet(blk.text, offset, 700),
  }
}

function safeMaterialFile(dataDir: string, groupId: string, sourceId: string): string | undefined {
  if (!dataDir || dataDir === '.') return undefined
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(groupId) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sourceId)) {
    return undefined
  }
  const root = resolve(dataDir, 'materials')
  const filePath = resolve(root, groupId, sourceId)
  if (dirname(filePath) !== resolve(root, groupId)) return undefined
  return existsSync(filePath) ? filePath : undefined
}

async function countEpubLocalImages(filePath: string, href: string): Promise<number | undefined> {
  try {
    const bytes = await readFile(filePath)
    const zip = await openZip(bytes)
    try {
      const entries = await listZip(zip)
      const cleanHref = href.split('#')[0]
      const entry = entries.get(cleanHref) ?? entries.get(decodeURIComponent(cleanHref))
      if (!entry) return undefined
      const html = decodeText(await readZipEntry(zip, entry), true)
      // Count local <img> / <image> tags, excluding remote http/https/data URIs
      const matches = [...html.matchAll(/<(?:img|image)\b[^>]*?(?:src|xlink:href|href)\s*=\s*["']([^"']+)["'][^>]*>/gi)]
      const local = matches.filter(m => {
        const ref = m[1].trim()
        return Boolean(ref) && !/^(?:https?:|data:|javascript:|mailto:)/i.test(ref)
      })
      return local.length
    } finally {
      zip.close()
    }
  } catch {
    return undefined
  }
}

export async function listLocalSourceImages(
  db: DatabaseSync,
  dataDir: string,
  bundle: ReadingBundle,
  sourceId: string,
  filter?: { page?: number; block?: number },
  signal?: AbortSignal,
): Promise<LocalSourceImageListing | undefined> {
  const source = bundle.sources.find(s => s.id === sourceId)
  if (!source) return undefined
  const mat = materialMetaOf(db, bundle.group.id, sourceId, source.bookId)
  const filePath = mat && safeMaterialFile(dataDir, bundle.group.id, mat.id)
  if (!mat || !filePath) return undefined
  const blockPages = Array.from(new Set(source.blocks.flatMap(b => (b.page !== undefined ? [b.page] : [])))).sort((a, b) => a - b)
  const hasHref = source.blocks.some(b => Boolean(b.href))
  const isPdf = mat.format === 'pdf'
  const isEpub = mat.format === 'epub' && hasHref

  if (isPdf) {
    const maxPage = mat.pages ?? 0
    const pages = filter?.page !== undefined
      ? (filter.page >= 1 && filter.page <= maxPage ? [filter.page] : [])
      : (blockPages.length ? blockPages.filter(page => page >= 1 && page <= maxPage) :
        Array.from({ length: Math.min(maxPage, 40) }, (_, i) => i + 1)).slice(0, 40)
    return {
      sourceId: source.id,
      sourceTitle: source.title,
      format: 'pdf',
      totalPages: maxPage,
      items: pages.map(page => ({
        ref: { sourceId: source.id, page },
        label: `${source.title} · 第 ${page} 页`,
      })),
    }
  }

  if (isEpub) {
    const items: LocalSourceImageListing['items'] = []
    const seenHref = new Set<string>()
    const candidateBlocks = filter?.block !== undefined
      ? (filter.block >= 0 && filter.block < source.blocks.length ? [filter.block] : [])
      : source.blocks.map((_, idx) => idx)

    for (const blkIdx of candidateBlocks) {
      const blk = source.blocks[blkIdx]
      const href = blk.href
      if (!href || seenHref.has(href)) continue
      seenHref.add(href)
      signal?.throwIfAborted()
      const count = await countEpubLocalImages(filePath, href)
      for (let img = 0; img < Math.min(count ?? 0, 20) && items.length < 40; img++) {
        if (!await realEpubImage(filePath, href, img, signal)) continue
        items.push({
          ref: { sourceId: source.id, block: blkIdx, image: img },
          label: `${source.title} · ${blk.label || `第 ${blkIdx + 1} 段所在章节`} · 插图 ${img + 1}`,
        })
      }
      if (items.length >= 40) break
    }
    return {
      sourceId: source.id,
      sourceTitle: source.title,
      format: 'epub',
      items,
    }
  }

  return {
    sourceId: source.id,
    sourceTitle: source.title,
    format: 'text',
    items: [],
  }
}

async function realEpubImage(filePath: string, section: string, image: number, signal?: AbortSignal) {
  try {
    await readIllustration(filePath, section, image, signal)
    return true
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

export async function validateSourceImageRef(
  db: DatabaseSync,
  dataDir: string,
  bundle: ReadingBundle,
  raw: SourceImageRef,
  signal?: AbortSignal,
): Promise<{ ok: true; ref: SourceImageRef } | { ok: false; reason: string }> {
  const source = bundle.sources.find(s => s.id === raw.sourceId)
  if (!source) return { ok: false, reason: `在当前书组找不到原著 ${raw.sourceId}。` }

  const hasPage = raw.page !== undefined
  const hasBlock = raw.block !== undefined
  const hasImage = raw.image !== undefined

  if (hasPage && (hasBlock || hasImage)) {
    return { ok: false, reason: '图片引用只能二选一：PDF 使用 sourceId + page，或 EPUB 使用 sourceId + block + image。' }
  }
  if (!hasPage && !(hasBlock && hasImage)) {
    return { ok: false, reason: '请提供 PDF 页码 page，或同时提供 EPUB 的 block 与 image 索引。' }
  }

  const mat = materialMetaOf(db, bundle.group.id, source.id, source.bookId)
  const filePath = mat && safeMaterialFile(dataDir, bundle.group.id, mat.id)
  if (!mat || !filePath) return { ok: false, reason: '当前书组没有可显示的本地原稿文件。' }

  if (hasPage) {
    const page = raw.page!
    if (!Number.isSafeInteger(page) || page < 1) {
      return { ok: false, reason: 'PDF 页码必须是正整数。' }
    }
    const maxPage = mat.format === 'pdf' ? mat.pages ?? 0 : 0
    if (maxPage <= 0 || page > maxPage) {
      return { ok: false, reason: `原著 ${source.title} 不存在第 ${page} 页（可用页数：${maxPage}）。` }
    }
    return { ok: true, ref: { sourceId: source.id, page } }
  }

  const block = raw.block!
  const image = raw.image!
  if (!Number.isSafeInteger(block) || block < 0 || block >= source.blocks.length) {
    return { ok: false, reason: `EPUB 段落索引 ${block} 超出原著范围。` }
  }
  if (!Number.isSafeInteger(image) || image < 0 || image > 200) {
    return { ok: false, reason: 'EPUB 插图索引必须是非负整数。' }
  }
  const blk = source.blocks[block]
  if (mat.format !== 'epub' || !blk.href || !await realEpubImage(filePath, blk.href, image, signal)) {
    return { ok: false, reason: '该位置没有对应的可显示本地 EPUB 插图。' }
  }
  return { ok: true, ref: { sourceId: source.id, block, image } }
}
