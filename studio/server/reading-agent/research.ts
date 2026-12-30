import { defineTool, type AgentToolResult, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { int, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema'
import type {
  ConceptSynthesis,
  CrossBookFinding,
  DeepBookNote,
  ResearchArchive,
  ResearchEntry,
  ResearchLine,
  TopicSynthesis,
} from '../../shared/archive.js'
import type { ReadingBundle } from '../../shared/types.js'

export const RESEARCH_TOOL_NAMES = [
  'search_research',
  'read_book_note',
  'read_concept_synthesis',
  'read_topic_synthesis',
  'trace_finding',
] as const

export const RESEARCH_NOTICE = '这是当前书组的研究整理稿，不是已核验的原著。其中的出处编号尚未核验，引用前必须用 verify_citation 核对原著原句。'

const TEXT_LIMIT = 480
const PREVIEW_LIMIT = 180
const PAGE_MAX = 8
const DEFAULT_PAGE_SIZE = 6
const COVERAGE_KEYS = ['core', 'complete', 'written', 'checked', 'candidates', 'processed', 'findings', 'bilateral', 'unresolved'] as const

const ok = (value: unknown): AgentToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: undefined,
})

const fail = (message: string): AgentToolResult => ({
  content: [{ type: 'text', text: message }],
  details: undefined,
  isError: true,
})

type Claim = NonNullable<ResearchArchive['claims']>[number]
type ResearchKindFilter = ResearchEntry['kind'] | 'finding'

export interface ResearchCitationPointer {
  citationId: string
  verified: false
  label?: string
  bookId?: string
  sourceId?: string
  block?: number
  unavailable?: true
}

interface ResearchView {
  archive: ResearchArchive
  entries: ResearchEntry[]
  findings: CrossBookFinding[]
  claims: Map<string, Claim>
}

function clip(text: string, size = TEXT_LIMIT) {
  const clean = text.replace(/\s+/gu, ' ').trim()
  return clean.length > size ? clean.slice(0, size) + '…' : clean
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase()
}

function booksOf(bundle: ReadingBundle) {
  return new Set(bundle.group.books.map(book => book.id))
}

function isEntry(value: ResearchEntry | undefined): value is ResearchEntry {
  return Boolean(value && typeof value.id === 'string' && value.id && typeof value.title === 'string' &&
    Array.isArray(value.bookIds) && Array.isArray(value.sections))
}

function isFinding(value: CrossBookFinding | undefined): value is CrossBookFinding {
  return Boolean(value && typeof value.id === 'string' && value.id && typeof value.explanation === 'string' &&
    typeof value.left === 'string' && typeof value.right === 'string')
}

function entryVisible(bundle: ReadingBundle, entry: ResearchEntry) {
  const books = booksOf(bundle)
  return entry.bookIds.every(id => typeof id === 'string' && books.has(id))
}

function claimMap(archive: ResearchArchive) {
  return new Map((archive.claims ?? []).flatMap(claim =>
    claim && typeof claim.id === 'string' && claim.id && typeof claim.bookId === 'string' && typeof claim.proposition === 'string'
      ? [[claim.id, claim] as const]
      : []))
}

function findingVisible(bundle: ReadingBundle, view: Pick<ResearchView, 'claims'>, finding: CrossBookFinding) {
  const books = booksOf(bundle)
  for (const id of [finding.left, finding.right]) {
    const claim = view.claims.get(id)
    if (claim && !books.has(claim.bookId)) return false
  }
  for (const id of [finding.leftRef, finding.rightRef]) {
    if (typeof id !== 'string' || !id) continue
    const cite = Object.hasOwn(bundle.group.citations, id) ? bundle.group.citations[id] : undefined
    if (cite && !books.has(cite.bookId)) return false
  }
  return true
}

function researchView(bundle: ReadingBundle): ResearchView | undefined {
  if (bundle.group.format === 'report') return undefined
  const archive = bundle.researchArchive
  if (!archive || archive.version !== 1 || !Array.isArray(archive.entries) || !Array.isArray(archive.findings)) return undefined
  const claims = claimMap(archive)
  const draft = { claims }
  const entries = archive.entries.filter(entry => isEntry(entry) && entryVisible(bundle, entry))
  const findings = archive.findings.filter(finding => isFinding(finding) && findingVisible(bundle, draft, finding))
  if (!entries.length && !findings.length) return undefined
  return { archive, entries, findings, claims }
}

function pageOf<T>(items: T[], page = 1, pageSize = DEFAULT_PAGE_SIZE) {
  const size = Math.max(1, Math.min(PAGE_MAX, Math.floor(pageSize) || DEFAULT_PAGE_SIZE))
  const current = Math.max(1, Math.floor(page) || 1)
  const start = (current - 1) * size
  return {
    page: current,
    pageSize: size,
    total: items.length,
    totalPages: Math.max(1, Math.ceil(items.length / size)),
    items: items.slice(start, start + size),
  }
}

function pointer(bundle: ReadingBundle, id: string): ResearchCitationPointer {
  const books = booksOf(bundle)
  const cite = Object.hasOwn(bundle.group.citations, id) ? bundle.group.citations[id] : undefined
  const source = cite ? bundle.sources.find(row => row.id === cite.sourceId) : undefined
  if (!cite || cite.id !== id || !books.has(cite.bookId) || !source || source.bookId !== cite.bookId) {
    return { citationId: id, verified: false, unavailable: true }
  }
  return {
    citationId: id,
    verified: false,
    label: cite.label,
    bookId: cite.bookId,
    sourceId: cite.sourceId,
    block: cite.block,
  }
}

function ownClaimIds(view: ResearchView, bundle: ReadingBundle, ids: string[] | undefined) {
  const books = booksOf(bundle)
  return (ids ?? []).filter(id => {
    const claim = view.claims.get(id)
    return typeof id === 'string' && id && (!claim || books.has(claim.bookId))
  })
}

function referenceFields(bundle: ReadingBundle, ids: string[] | undefined) {
  const list = (ids ?? []).filter(id => typeof id === 'string' && id)
  return {
    references: list.slice(0, 6).map(id => pointer(bundle, id)),
    ...(list.length > 6 ? { referenceTotal: list.length } : {}),
  }
}

function coverageOf(archive: ResearchArchive) {
  const coverage = archive.coverage
  if (!coverage) return undefined
  return COVERAGE_KEYS.every(key => Number.isSafeInteger(coverage[key]) && coverage[key] >= 0) ? coverage : undefined
}

function consider(query: string, text: string, weight: number, best: { score: number; preview: string }) {
  const hay = normalize(text)
  if (!hay) return
  const exact = hay === query
  if (!exact && !hay.includes(query)) return
  const score = (exact ? 4 : 2) + weight
  if (score <= best.score) return
  best.score = score
  best.preview = clip(text, PREVIEW_LIMIT)
}

function entryUnits(bundle: ReadingBundle, view: ResearchView, entry: ResearchEntry) {
  const visibleFindings = new Set(view.findings.map(finding => finding.id))
  const units: {
    part: 'line' | 'step' | 'framework'
    section?: number
    sectionTitle?: string
    line?: number
    name?: string
    text: string
    gap?: true
    findingId?: string
    claimIds?: string[]
    claimTotal?: number
    references: ResearchCitationPointer[]
    referenceTotal?: number
  }[] = []
  const push = (part: 'line' | 'step' | 'framework', line: ResearchLine, extra: { section?: number; sectionTitle?: string; line?: number; name?: string }) => {
    if (typeof line?.text !== 'string' || !line.text.trim()) return
    const claimIds = ownClaimIds(view, bundle, line.claimIds)
    const fields = referenceFields(bundle, line.citations)
    units.push({
      part,
      ...extra,
      ...(extra.name ? { name: clip(extra.name, 80) } : {}),
      ...(extra.sectionTitle ? { sectionTitle: clip(extra.sectionTitle, 80) } : {}),
      text: clip(line.text),
      ...(line.gap ? { gap: true } : {}),
      ...(line.findingId && visibleFindings.has(line.findingId) ? { findingId: line.findingId } : {}),
      ...(claimIds.length ? { claimIds: claimIds.slice(0, 6) } : {}),
      ...(claimIds.length > 6 ? { claimTotal: claimIds.length } : {}),
      ...fields,
    })
  }
  entry.sections.forEach((section, sectionIndex) => {
    if (!section || !Array.isArray(section.lines)) return
    section.lines.forEach((line, lineIndex) => push('line', line, {
      section: sectionIndex + 1,
      sectionTitle: typeof section.title === 'string' ? section.title : '',
      line: lineIndex + 1,
    }))
  })
  if (entry.kind === 'book') {
    const note = entry as DeepBookNote
    for (const [index, line] of (note.steps ?? []).entries()) push('step', line, { line: index + 1 })
    for (const [index, line] of (note.frameworks ?? []).entries()) push('framework', line, { line: index + 1, name: line.name })
  }
  return units
}

function entryHeader(bundle: ReadingBundle, view: ResearchView, entry: ResearchEntry) {
  const visibleIds = new Set(view.entries.map(item => item.id))
  const related = (Array.isArray(entry.related) ? entry.related : []).filter(id => typeof id === 'string' && visibleIds.has(id))
  const locations = (Array.isArray(entry.locations) ? entry.locations : []).filter(loc =>
    bundle.group.chapters.some(chapter => chapter.id === loc?.chapterId && chapter.blocks.some(block => block.id === loc.blockId)))
  const header: Record<string, unknown> = {
    available: true,
    scope: 'current_group',
    groupId: bundle.group.id,
    verified: false,
    notice: RESEARCH_NOTICE,
    id: entry.id,
    kind: entry.kind,
    title: clip(entry.title, 160),
    bookIds: entry.bookIds,
    related: related.slice(0, 12),
    ...(related.length > 12 ? { relatedTotal: related.length } : {}),
    locations: locations.slice(0, 8),
    ...(locations.length > 8 ? { locationTotal: locations.length } : {}),
  }
  if (entry.kind === 'concept') {
    const known = new Set(bundle.group.concepts.map(concept => concept.id))
    const senseIds = (entry as ConceptSynthesis).senseIds?.filter(id => known.has(id)) ?? []
    header.senseIds = senseIds.slice(0, 24)
    if (senseIds.length > 24) header.senseTotal = senseIds.length
  }
  if (entry.kind === 'topic') {
    const visibleFindings = new Set(view.findings.map(finding => finding.id))
    const findingIds = (entry as TopicSynthesis).findingIds?.filter(id => visibleFindings.has(id)) ?? []
    header.findingIds = findingIds.slice(0, 24)
    if (findingIds.length > 24) header.findingTotal = findingIds.length
  }
  return header
}

function wrongKind(entry: ResearchEntry, expected: 'book' | 'concept' | 'topic') {
  if (entry.kind === expected) return
  if (entry.kind === 'overview') return '这条资料是研究总览，请用 search_research 分页查看摘要。'
  const tool = entry.kind === 'book' ? 'read_book_note' : entry.kind === 'concept' ? 'read_concept_synthesis' : 'read_topic_synthesis'
  const label = entry.kind === 'book' ? '单书笔记' : entry.kind === 'concept' ? '概念综合' : '专题综合'
  return `这条资料是${label}，请改用 ${tool}。`
}

export function searchResearchMaterials(bundle: ReadingBundle, input: {
  query: string
  kind?: ResearchKindFilter
  bookId?: string
  page?: number
  pageSize?: number
}) {
  const books = booksOf(bundle)
  if (input.bookId && !books.has(input.bookId)) return { ok: false as const, message: '只能查阅当前书组。' }
  const view = researchView(bundle)
  if (!view) {
    return {
      ok: true as const,
      value: {
        available: false,
        scope: 'current_group',
        groupId: bundle.group.id,
        verified: false,
        notice: '当前书组没有研究资料。',
        ...pageOf([], input.page, input.pageSize),
      },
    }
  }
  const query = normalize(input.query.trim())
  if (!query) return { ok: false as const, message: '请提供检索词。' }
  const counts = {
    book: view.entries.filter(entry => entry.kind === 'book').length,
    concept: view.entries.filter(entry => entry.kind === 'concept').length,
    topic: view.entries.filter(entry => entry.kind === 'topic').length,
    overview: view.entries.filter(entry => entry.kind === 'overview').length,
    finding: view.findings.length,
  }
  const hits: { score: number; kind: string; id: string; title: string; bookIds: string[]; preview: string }[] = []
  if (input.kind !== 'finding') {
    for (const entry of view.entries) {
      if (input.kind && entry.kind !== input.kind) continue
      if (input.bookId && !entry.bookIds.includes(input.bookId)) continue
      const best = { score: 0, preview: clip(entry.title, PREVIEW_LIMIT) }
      consider(query, entry.id, 3, best)
      consider(query, entry.title, 2, best)
      for (const section of entry.sections) {
        if (typeof section?.title === 'string') consider(query, section.title, 1, best)
        for (const line of section?.lines ?? []) {
          if (typeof line?.text === 'string') consider(query, line.text, 1, best)
          for (const id of ownClaimIds(view, bundle, line?.claimIds)) {
            const claim = view.claims.get(id)
            if (claim) consider(query, claim.proposition, 1, best)
          }
        }
      }
      if (entry.kind === 'book') {
        const note = entry as DeepBookNote
        for (const line of [...(note.steps ?? []), ...(note.frameworks ?? [])]) {
          if (typeof line?.text === 'string') consider(query, line.text, 1, best)
          if ('name' in line && typeof line.name === 'string') consider(query, line.name, 1, best)
        }
      }
      if (best.score) hits.push({ score: best.score, kind: entry.kind, id: entry.id, title: clip(entry.title, 160), bookIds: entry.bookIds, preview: best.preview })
    }
  }
  if (!input.kind || input.kind === 'finding') {
    for (const finding of view.findings) {
      const claimBooks = [finding.left, finding.right].flatMap(id => {
        const claim = view.claims.get(id)
        return claim && books.has(claim.bookId) ? [claim.bookId] : []
      })
      const bookIds = [...new Set(claimBooks)]
      if (input.bookId && !bookIds.includes(input.bookId)) continue
      const best = { score: 0, preview: clip(finding.explanation, PREVIEW_LIMIT) }
      consider(query, finding.id, 3, best)
      consider(query, finding.type, 1, best)
      consider(query, finding.explanation, 1, best)
      for (const id of [finding.left, finding.right]) {
        const claim = view.claims.get(id)
        if (claim && books.has(claim.bookId)) consider(query, claim.proposition, 1, best)
      }
      if (!best.score) continue
      const topic = view.entries.find(entry => entry.id === finding.topicId && entry.kind === 'topic')
      hits.push({
        score: best.score,
        kind: 'finding',
        id: finding.id,
        title: clip((topic ? topic.title + ' · ' : '') + finding.type, 160),
        bookIds,
        preview: best.preview,
      })
    }
  }
  hits.sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind, 'zh') || a.id.localeCompare(b.id))
  const paged = pageOf(hits, input.page, input.pageSize)
  const coverage = coverageOf(view.archive)
  return {
    ok: true as const,
    value: {
      available: true,
      scope: 'current_group',
      groupId: bundle.group.id,
      verified: false,
      notice: RESEARCH_NOTICE,
      counts,
      ...(coverage ? { coverage } : {}),
      ...paged,
      items: paged.items.map(({ kind, id, title, bookIds, preview }) => ({ id, kind, title, bookIds, preview, verified: false as const })),
    },
  }
}

export function readResearchEntry(bundle: ReadingBundle, expected: 'book' | 'concept' | 'topic', id: string, page?: number, pageSize?: number) {
  const view = researchView(bundle)
  if (!view) return { ok: false as const, message: '当前书组没有研究资料。' }
  const entry = view.entries.find(item => item.id === id)
  if (!entry) return { ok: false as const, message: '当前书组的研究资料中没有这条记录。' }
  const redirected = wrongKind(entry, expected)
  if (redirected) return { ok: false as const, message: redirected }
  const paged = pageOf(entryUnits(bundle, view, entry), page, pageSize)
  return { ok: true as const, value: { ...entryHeader(bundle, view, entry), ...paged } }
}

export function traceResearchFinding(bundle: ReadingBundle, id: string) {
  const view = researchView(bundle)
  if (!view) return { ok: false as const, message: '当前书组没有研究资料。' }
  const finding = view.findings.find(item => item.id === id)
  if (!finding) {
    if (view.entries.some(entry => entry.id === id)) return { ok: false as const, message: '这是研究条目，不是对照判断。请按种类阅读对应资料。' }
    return { ok: false as const, message: '当前书组的研究资料中没有这条对照。' }
  }
  const topic = view.entries.find(entry => entry.id === finding.topicId && entry.kind === 'topic')
  const side = (claimId: string, ref: string) => {
    const claim = view.claims.get(claimId)
    const books = booksOf(bundle)
    const visible = claim && books.has(claim.bookId) ? claim : undefined
    return {
      claimId,
      ...(visible ? { bookId: visible.bookId, core: visible.core, proposition: clip(visible.proposition) } : { unavailable: true as const }),
      reference: typeof ref === 'string' && ref ? pointer(bundle, ref) : { citationId: '', verified: false as const, unavailable: true as const },
    }
  }
  return {
    ok: true as const,
    value: {
      available: true,
      scope: 'current_group',
      groupId: bundle.group.id,
      verified: false,
      notice: RESEARCH_NOTICE + '两侧依据都要分别核验；整理稿标记为已采用，也不表示原著已经核对。',
      finding: {
        id: finding.id,
        type: finding.type,
        explanation: clip(finding.explanation, 600),
        topicId: finding.topicId,
        ...(topic ? { topicTitle: clip(topic.title, 160) } : {}),
        adopted: Boolean(finding.adopted),
        verified: false as const,
      },
      left: side(finding.left, finding.leftRef),
      right: side(finding.right, finding.rightRef),
    },
  }
}

export function researchReadingTools(input: {
  groupId: string
  getBundle: (groupId: string) => ReadingBundle | undefined
  lookupEnabled: () => boolean
}): ToolDefinition[] {
  const { groupId, getBundle, lookupEnabled } = input
  function current() {
    if (!lookupEnabled()) return fail('当前已关闭查阅，不能读取研究资料。')
    const bundle = getBundle(groupId)
    if (!bundle || bundle.group.id !== groupId) return fail('当前书组已移除。')
    return bundle
  }
  const searchParams = obj({
    query: str({ minLength: 1, maxLength: 160 }),
    kind: opt(oneOf(['book', 'concept', 'topic', 'overview', 'finding'])),
    bookId: opt(str({ minLength: 1, maxLength: 256 })),
    page: opt(int({ minimum: 1, maximum: 500 })),
    pageSize: opt(int({ minimum: 1, maximum: PAGE_MAX })),
  })
  const readParams = obj({
    id: str({ minLength: 1, maxLength: 256 }),
    page: opt(int({ minimum: 1, maximum: 500 })),
    pageSize: opt(int({ minimum: 1, maximum: PAGE_MAX })),
  })
  const readers = [
    ['read_book_note', '正在阅读单书笔记', '分页阅读当前书组的一条单书笔记，含论证步骤和可复用框架。整理稿未核验。', 'book'],
    ['read_concept_synthesis', '正在阅读概念综合', '分页阅读当前书组的一条概念综合。整理稿未核验。', 'concept'],
    ['read_topic_synthesis', '正在阅读专题综合', '分页阅读当前书组的一条专题综合。整理稿未核验。', 'topic'],
  ] as const
  return [
    defineTool({
      name: 'search_research',
      label: '正在检索研究资料',
      description: '在当前书组的研究整理稿中分页检索单书笔记、概念综合、专题综合、总览和对照判断。只返回摘要，不跨书组。这些材料尚未核验，不能代替原著。',
      parameters: searchParams,
      async execute(_id, args: Static<typeof searchParams>, signal) {
        signal?.throwIfAborted()
        const bundle = current()
        if (!('group' in bundle)) return bundle
        const result = searchResearchMaterials(bundle, args)
        return result.ok ? ok(result.value) : fail(result.message)
      },
    }),
    ...readers.map(([name, label, description, kind]) => defineTool({
      name,
      label,
      description,
      parameters: readParams,
      async execute(_id, args: Static<typeof readParams>, signal) {
        signal?.throwIfAborted()
        const bundle = current()
        if (!('group' in bundle)) return bundle
        const result = readResearchEntry(bundle, kind, args.id, args.page, args.pageSize)
        return result.ok ? ok(result.value) : fail(result.message)
      },
    })),
    defineTool({
      name: 'trace_finding',
      label: '正在追溯对照判断',
      description: '查看当前书组一条对照判断的两侧命题和出处指针。返回结果一律未核验，引用前必须用 verify_citation 分别核对两侧原著。',
      parameters: obj({ id: str({ minLength: 1, maxLength: 256 }) }),
      async execute(_id, { id }, signal) {
        signal?.throwIfAborted()
        const bundle = current()
        if (!('group' in bundle)) return bundle
        const result = traceResearchFinding(bundle, id)
        return result.ok ? ok(result.value) : fail(result.message)
      },
    }),
  ]
}
