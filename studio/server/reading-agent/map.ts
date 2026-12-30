import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { safeSliceText } from '../../shared/annotations.js'
import type { Commission } from '../../shared/commission.js'
import type { ResearchCoverage } from '../../shared/research.js'
import type { Book, Chapter, Concept, ReadingBundle, SourceDocument } from '../../shared/types.js'
import type { GroupMap } from '../../shared/workbench.js'

const SUMMARY_MAX_CHARS = 2000
const MAX_CACHED_MAPS = 32

interface CommissionMeta {
  revision: number
  mode?: Commission['mode']
  status?: Commission['status']
  stage?: Commission['stage']
  bookRoles: Map<string, string>
  bookScopes: Map<string, string>
  materialMeta: Map<string, { name: string; format: string; pages?: number; characters: number }>
  outlineQuestions: Map<string, string[]>
  coverageGaps: string[]
}

export interface GroupMapDetail {
  map: GroupMap
  relations: { fromId: string; fromTitle: string; toId: string; toTitle: string; type: string; explanation?: string }[]
  sources: {
    id: string
    bookId: string
    title: string
    blocks: number
    citedBlocks: number
    format?: string
    pages?: number
    fileName?: string
    pathHint: string
  }[]
  editedParagraphs: number
  personalConcepts: number
}

interface CachedEntry {
  fingerprint: string
  detail: GroupMapDetail
  lastAccess: number
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
}

function readCommissionMeta(db: DatabaseSync, groupId: string): CommissionMeta | undefined {
  if (!hasTable(db, 'commission')) return undefined
  const row = db.prepare('SELECT revision, state FROM commission WHERE id = ?').get(groupId) as
    | { revision: number; state: string }
    | undefined
  if (!row) return undefined
  try {
    const job = JSON.parse(String(row.state)) as Commission & { work?: { taskId?: string } }
    const bookRoles = new Map<string, string>()
    const bookScopes = new Map<string, string>()
    for (const assignment of job.outline?.books ?? []) {
      if (assignment.role?.trim()) bookRoles.set(assignment.bookId, assignment.role.trim())
      if (assignment.scope) bookScopes.set(assignment.bookId, assignment.scope)
    }
    const materialMeta = new Map<string, { name: string; format: string; pages?: number; characters: number }>()
    for (const mat of job.materials ?? []) {
      materialMeta.set(mat.id, {
        name: mat.name,
        format: mat.format,
        pages: mat.pages,
        characters: mat.characters,
      })
    }
    const outlineQuestions = new Map<string, string[]>()
    for (const section of job.outline?.sections ?? []) {
      const title = section.title?.trim()
      const q = section.question?.trim()
      if (title && q) {
        const list = outlineQuestions.get(title) ?? []
        list.push(q)
        outlineQuestions.set(title, list)
      }
    }
    const coverageGaps: string[] = [...(job.gaps ?? [])]
    if (job.work?.taskId && hasTable(db, 'research_coverage')) {
      const covRow = db
        .prepare('SELECT coverage FROM research_coverage WHERE job = ? AND work = ?')
        .get(groupId, job.work.taskId) as { coverage: string } | undefined
      if (covRow) {
        try {
          const cov = JSON.parse(String(covRow.coverage)) as ResearchCoverage
          for (const g of cov.gaps ?? []) coverageGaps.push(g)
          for (const bk of cov.books ?? []) {
            for (const g of bk.gaps ?? []) {
              coverageGaps.push(g.includes(`《${bk.title}》`) ? g : `《${bk.title}》${g}`)
            }
          }
        } catch {
          // ignore malformed coverage JSON
        }
      }
    }
    return {
      revision: Number(row.revision),
      mode: job.mode,
      status: job.status,
      stage: job.stage,
      bookRoles,
      bookScopes,
      materialMeta,
      outlineQuestions,
      coverageGaps,
    }
  } catch {
    return undefined
  }
}

function fingerprintBundle(bundle: ReadingBundle, commissionRevision: number | undefined): string {
  const hash = createHash('sha256')
  const { group, sources } = bundle
  hash.update(JSON.stringify({
    id: group.id,
    title: group.title,
    description: group.description,
    format: group.format ?? '',
    light: Boolean(group.light),
    incomplete: Boolean(group.incomplete),
    gaps: group.gaps ?? [],
    commissionRevision: commissionRevision ?? -1,
    books: group.books,
    topics: group.topics ?? [],
    citations: Object.values(group.citations).map(c => [c.bookId, c.sourceId, c.block]),
    concepts: group.concepts.map(c => [c.id, c.title, c.bookId, Boolean(c.personal), c.definition, c.links]),
    chapters: group.chapters.map(ch => [
      ch.id,
      ch.title,
      ch.blocks.length,
      ch.blocks.filter(b => b.edited).length,
      ch.blocks.filter(b => b.kind === 'h2' || b.kind === 'h3').map(b => `${b.id}:${b.text}`),
      ch.blocks.find(b => b.kind === 'p' && b.text.trim())?.text ?? ch.blocks[0]?.text ?? '',
      ch.blocks.flatMap(b => b.rewriteId ? [b.rewriteId] : []),
    ]),
    sources: sources.map(s => [s.id, s.bookId, s.title, s.blocks.length, s.blocks[0]?.label, s.blocks.at(-1)?.page]),
  }))
  return hash.digest('hex')
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= max) return clean
  return safeSliceText(clean, Math.max(1, max - 1)) + '…'
}

function deriveBookRole(
  book: Book,
  allBooks: Book[],
  sources: SourceDocument[],
  concepts: Concept[],
  citations: ReadingBundle['group']['citations'],
  meta?: CommissionMeta,
): string {
  const explicit = meta?.bookRoles.get(book.id)
  if (explicit) return explicit
  const bookSources = sources.filter(s => s.bookId === book.id)
  const conceptCount = concepts.filter(c => c.bookId === book.id).length
  const citeCount = Object.values(citations).filter(c => c.bookId === book.id).length
  const scope = meta?.bookScopes.get(book.id)
  const scopeLabel = scope === 'excerpt' ? '节选原著' : scope === 'full' ? '全文原著' : ''
  if (allBooks.length === 1) {
    return scopeLabel ? `核心${scopeLabel}` : '核心原著'
  }
  if (conceptCount > 0 || citeCount > 0) {
    const parts = [scopeLabel || '对照原著']
    if (conceptCount > 0) parts.push(`${conceptCount}个概念`)
    if (citeCount > 0) parts.push(`${citeCount}条引文`)
    return parts.join('·')
  }
  if (bookSources.length > 0) return scopeLabel || '参考原稿'
  return '关联书目'
}

function deriveChapterQuestions(chapter: Chapter, bundle: ReadingBundle, meta?: CommissionMeta): string[] {
  const questions: string[] = []
  const seen = new Set<string>()
  const add = (value: string) => {
    const clean = clip(value, 64)
    if (!clean || clean === chapter.title.trim() || seen.has(clean)) return
    seen.add(clean)
    questions.push(clean)
  }

  // 1. Approved topics from deep/light research
  for (const topic of bundle.group.topics ?? []) {
    if (topic.chapterId !== chapter.id) continue
    if (topic.question) add(topic.question)
    else if (topic.section) add(topic.section)
  }

  // 2. Commission outline section questions if matching title
  for (const q of meta?.outlineQuestions.get(chapter.title.trim()) ?? []) add(q)

  // 3. Subheadings inside the chapter
  for (const block of chapter.blocks) {
    if (block.kind === 'h2' || block.kind === 'h3') add(block.text)
    if (questions.length >= 6) break
  }

  // 4. Fallback for legacy/sample chapters without topics or subheadings: opening lead sentence
  if (!questions.length) {
    const firstText = chapter.blocks.find(b => b.kind === 'p' && b.text.trim())?.text ?? chapter.blocks[0]?.text ?? ''
    if (firstText) {
      const sentence = firstText.split(/[。！？!?]/u).find(s => s.trim().length >= 4) ?? firstText
      add(clip(sentence, 52))
    }
  }

  return questions.slice(0, 6)
}

function buildSourceHint(source: SourceDocument, meta?: CommissionMeta): {
  format?: string
  pages?: number
  fileName?: string
  pathHint: string
} {
  const mat = meta?.materialMeta.get(source.id)
  const pages = mat?.pages ?? (() => {
    let maxPage = 0
    for (const blk of source.blocks) {
      if (blk.page !== undefined && blk.page > maxPage) maxPage = blk.page
    }
    return maxPage > 0 ? maxPage : undefined
  })()
  const hasHref = source.blocks.some(b => Boolean(b.href || b.cfi))
  const format = mat?.format || (pages ? 'pdf' : hasHref ? 'epub' : 'text')
  const parts = [`source:${source.id}`, `${source.blocks.length}段`]
  if (format === 'pdf' && pages) parts.push(`PDF/${pages}页`)
  else if (format === 'epub') parts.push('EPUB')
  else if (mat?.format) parts.push(mat.format.toUpperCase())
  if (mat?.name) parts.push(mat.name)
  else if (source.blocks[0]?.label) parts.push(clip(source.blocks[0].label, 24))
  return { format, pages, fileName: mat?.name, pathHint: parts.join('·') }
}

function buildCompactSummary(
  bundle: ReadingBundle,
  map: Omit<GroupMap, 'summary'>,
  detail: Omit<GroupMapDetail, 'map'>,
): string {
  const { group } = bundle
  const kindLabel = group.format === 'report' ? '轻量研究报告' : group.format === 'reader' ? '系统读本' : group.sample ? '示例精读' : '精读读本'

  const headerLines = [
    `【书组地图】《${group.title}》（${kindLabel}；${map.books.length}书/${detail.sources.length}原稿/${map.chapters.length}章/${map.concepts.length}词卡${detail.personalConcepts ? `含${detail.personalConcepts}个人卡` : ''}${detail.editedParagraphs ? `；已改写${detail.editedParagraphs}段` : ''}）`,
  ]
  if (group.description?.trim()) {
    headerLines.push(`主题：${clip(group.description, 120)}`)
  }
  const headerBlock = headerLines.join('\n')

  // Section 1: Books, roles, and manuscript source paths
  const sourceById = new Map(detail.sources.map(s => [s.id, s]))
  const bookLines: string[] = ['【书目与原稿路径】']
  for (const bk of map.books.slice(0, 12)) {
    const srcNotes = bk.sourceIds.slice(0, 3).map(sid => {
      const s = sourceById.get(sid)
      if (!s) return sid
      const uncited = s.blocks - s.citedBlocks
      const uncitedNote = uncited > 0 ? `，未引用${uncited}段可检索` : ''
      return `${clip(s.title, 22)}(${s.pathHint}${uncitedNote})`
    })
    const moreSrc = bk.sourceIds.length > 3 ? ` 等${bk.sourceIds.length}份` : ''
    const authorPart = bk.author ? `/${clip(bk.author, 18)}` : ''
    bookLines.push(`- 《${clip(bk.title, 26)}》${authorPart}［${clip(bk.role, 24)}］→ ${srcNotes.length ? srcNotes.join('；') + moreSrc : '无独立原稿'}`)
  }
  if (map.books.length > 12) bookLines.push(`- 另有 ${map.books.length - 12} 本书目，可用 get_group_map 分页查阅。`)

  // Section 2: Chapters & key questions
  const chapterLines: string[] = ['【章节要点】']
  for (const [idx, ch] of map.chapters.slice(0, 14).entries()) {
    const pts = ch.questions.slice(0, 2).map(q => clip(q, 36)).join('；')
    chapterLines.push(`- ${idx + 1}. ${clip(ch.title, 28)}${pts ? `：${pts}` : ''}`)
  }
  if (map.chapters.length > 14) chapterLines.push(`- 另有 ${map.chapters.length - 14} 章，可用 get_toc 或 get_group_map 分页查阅。`)

  // Section 3: Concepts & key relations
  const conceptLines: string[] = ['【词义与关系】']
  if (map.concepts.length) {
    const bookTitleById = new Map(map.books.map(b => [b.id, b.title]))
    const previewConcepts = [...group.concepts.filter(c => c.personal), ...group.concepts.filter(c => !c.personal)]
      .slice(0, 6).map(c => {
      const tag = c.personal ? '个人' : ''
      const bk = bookTitleById.get(c.bookId)
      return `${clip(c.title, 18)}${tag ? `(${tag})` : bk && map.books.length > 1 ? `(${clip(bk, 10)})` : ''}${c.definition ? `：${clip(c.definition, 30)}` : ''}`
    })
    conceptLines.push(`词卡(${map.concepts.length})：${previewConcepts.join('；')}${map.concepts.length > previewConcepts.length ? '等' : ''}`)
    if (detail.relations.length) {
      const relPreview = detail.relations.slice(0, 6).map(r => `${clip(r.fromTitle, 12)}-[${clip(r.type, 10)}]->${clip(r.toTitle, 12)}`)
      conceptLines.push(`关系(${detail.relations.length})：${relPreview.join('；')}${detail.relations.length > 6 ? '等' : ''}`)
    }
  } else {
    conceptLines.push('暂无概念词卡（可按需回查原著或补充个人词卡）。')
  }

  // Section 4: Reading path & gaps
  const gapLines: string[] = ['【查阅路径与缺口】']
  const totalUncited = detail.sources.reduce((sum, s) => sum + Math.max(0, s.blocks - s.citedBlocks), 0)
  gapLines.push(
    totalUncited > 0
      ? `路径：读本章节用 read_paragraphs/search_reader，原著含 ${totalUncited} 段未引用材料可用 search_sources/read_source_context 全文核查。`
      : '路径：读本章节用 read_paragraphs/search_reader，原著上下文用 search_sources/read_source_context 核查。',
  )
  if (map.gaps.length) {
    gapLines.push(`缺口(${map.gaps.length})：${map.gaps.slice(0, 5).map(g => clip(g, 60)).join('；')}${map.gaps.length > 5 ? '等' : ''}`)
  } else {
    gapLines.push('缺口：当前未记录明显缺口。')
  }
  if (bundle.researchArchive?.version === 1 && group.format !== 'report') {
    gapLines.push('研究整理稿：用 search_research 分页检索；读笔记、概念、专题或对照后，仍须 verify_citation 核对原著。')
  }

  const sections = [headerBlock, bookLines.join('\n'), chapterLines.join('\n'), conceptLines.join('\n'), gapLines.join('\n')]
  let joined = sections.join('\n')
  if (joined.length <= SUMMARY_MAX_CHARS) return joined

  // Budget-proportional trimming so EVERY section (books/paths, chapters, concepts, gaps) remains present within 2000 chars
  const budgets = [220, 520, 520, 380, 340]
  joined = sections
    .map((sec, idx) => (sec.length <= budgets[idx] ? sec : clip(sec, budgets[idx])))
    .join('\n')
  return joined.length <= SUMMARY_MAX_CHARS ? joined : safeSliceText(joined, SUMMARY_MAX_CHARS)
}

export function buildGroupMapDetail(db: DatabaseSync, bundle: ReadingBundle): GroupMapDetail {
  const { group, sources } = bundle
  const meta = readCommissionMeta(db, group.id)

  const citedBlocksBySource = new Map<string, Set<number>>()
  for (const cite of Object.values(group.citations)) {
    let set = citedBlocksBySource.get(cite.sourceId)
    if (!set) {
      set = new Set<number>()
      citedBlocksBySource.set(cite.sourceId, set)
    }
    set.add(cite.block)
  }

  const sourceDetails = sources.map(source => {
    const hint = buildSourceHint(source, meta)
    return {
      id: source.id,
      bookId: source.bookId,
      title: source.title,
      blocks: source.blocks.length,
      citedBlocks: citedBlocksBySource.get(source.id)?.size ?? 0,
      format: hint.format,
      pages: hint.pages,
      fileName: hint.fileName,
      pathHint: hint.pathHint,
    }
  })

  const books = group.books.map(book => ({
    id: book.id,
    title: book.title,
    author: book.author,
    role: deriveBookRole(book, group.books, sources, group.concepts, group.citations, meta),
    sourceIds: sources.filter(s => s.bookId === book.id).map(s => s.id),
  }))

  const chapters = group.chapters.map(chapter => ({
    id: chapter.id,
    title: chapter.title,
    questions: deriveChapterQuestions(chapter, bundle, meta),
  }))

  const concepts = group.concepts.map(concept => ({
    id: concept.id,
    title: concept.title,
    bookId: concept.bookId,
  }))

  const conceptTitleById = new Map(group.concepts.map(c => [c.id, c.title]))
  const relations: GroupMapDetail['relations'] = []
  for (const concept of group.concepts) {
    for (const link of concept.links) {
      const targetTitle = conceptTitleById.get(link.to)
      if (!targetTitle) continue
      relations.push({
        fromId: concept.id,
        fromTitle: concept.title,
        toId: link.to,
        toTitle: targetTitle,
        type: link.type,
        ...(link.explanation ? { explanation: link.explanation } : {}),
      })
    }
  }

  const gapSet = new Set<string>()
  const addGap = (value: string) => {
    const clean = value.trim()
    if (clean) gapSet.add(clean)
  }
  for (const g of group.gaps ?? []) addGap(g)
  for (const g of meta?.coverageGaps ?? []) addGap(g)
  for (const topic of group.topics ?? []) {
    if (topic.hasGaps) addGap(`章节「${topic.section}」的要点「${clip(topic.question, 36)}」仍有待补充依据。`)
  }
  for (const book of books) {
    if (!book.sourceIds.length) addGap(`《${book.title}》缺少关联原稿，无法直接回查原句。`)
  }
  if (group.incomplete && !gapSet.size) addGap('当前书组标记为未完成，部分章节或原著依据尚有缺口。')
  const gaps = [...gapSet]

  const editedParagraphs = group.chapters.reduce((sum, ch) => sum + ch.blocks.filter(b => b.edited).length, 0)
  const personalConcepts = group.concepts.filter(c => c.personal).length

  const mapBase = { title: group.title, books, chapters, concepts, gaps }
  const detailBase = { relations, sources: sourceDetails, editedParagraphs, personalConcepts }
  const summary = buildCompactSummary(bundle, mapBase, detailBase)

  return {
    map: { ...mapBase, summary },
    ...detailBase,
  }
}

export class GroupMapCache {
  private readonly entries = new Map<string, CachedEntry>()
  private clock = 0

  get(db: DatabaseSync, bundle: ReadingBundle): GroupMapDetail {
    const groupId = bundle.group.id
    let commissionRev: number | undefined
    if (hasTable(db, 'commission')) {
      const row = db.prepare('SELECT revision FROM commission WHERE id = ?').get(groupId) as { revision: number } | undefined
      if (row) commissionRev = Number(row.revision)
    }
    const fp = fingerprintBundle(bundle, commissionRev)
    const cached = this.entries.get(groupId)
    if (cached && cached.fingerprint === fp) {
      cached.lastAccess = ++this.clock
      return cached.detail
    }
    const detail = buildGroupMapDetail(db, bundle)
    this.entries.set(groupId, { fingerprint: fp, detail, lastAccess: ++this.clock })
    this.evictLru()
    return detail
  }

  invalidate(groupId: string): void {
    this.entries.delete(groupId)
  }

  clear(): void {
    this.entries.clear()
  }

  private evictLru(): void {
    while (this.entries.size > MAX_CACHED_MAPS) {
      let oldestKey: string | undefined
      let oldestTick = Infinity
      for (const [key, value] of this.entries) {
        if (value.lastAccess < oldestTick) {
          oldestTick = value.lastAccess
          oldestKey = key
        }
      }
      if (!oldestKey) break
      this.entries.delete(oldestKey)
    }
  }
}
