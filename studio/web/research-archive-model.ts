import type {
  CrossBookFinding,
  DistillationCoverage,
  ResearchEntry,
  ResearchIndex,
  ResearchKind,
} from '../shared/archive'
import type { Citation } from '../shared/types'

const COVERAGE_LABELS: { key: keyof DistillationCoverage; label: string }[] = [
  { key: 'core', label: '核心命题' },
  { key: 'complete', label: '完整覆盖' },
  { key: 'written', label: '已成文' },
  { key: 'checked', label: '已核对' },
  { key: 'candidates', label: '候选' },
  { key: 'processed', label: '已处理' },
  { key: 'findings', label: '对照判断' },
  { key: 'bilateral', label: '双侧依据' },
  { key: 'unresolved', label: '未决' },
]

export function coverageItems(coverage: DistillationCoverage) {
  return COVERAGE_LABELS.map(item => ({ ...item, value: coverage[item.key] }))
}

export interface LoadedConceptEntry {
  id: string
  title: string
  /** Absent when this entry does not record sense ids. */
  senseIds?: readonly string[]
}

/** Prefer a sense-id hit. Otherwise use the single title match among entries that have no sense ids. */
export function pickConceptEntry(
  loaded: readonly LoadedConceptEntry[],
  pending: number,
  concept: { id: string; title: string },
): { id?: string; done: boolean } {
  const bySense = loaded.find(entry => entry.senseIds?.includes(concept.id))
  if (bySense) return { id: bySense.id, done: true }
  if (pending > 0) return { done: false }
  const byTitle = loaded.filter(entry => !entry.senseIds && entry.title === concept.title)
  if (byTitle.length === 1) return { id: byTitle[0].id, done: true }
  return { done: true }
}

function listedSenseIds(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((id): id is string => typeof id === 'string')
}

/** True when this exact line is already one of the entry sections. */
export function sectionHasLine(
  sections: readonly { lines: readonly { text: string }[] }[] | undefined,
  text: string,
): boolean {
  const needle = text.replace(/\r\n/g, '\n').trim()
  if (!needle) return true
  return (sections ?? []).some(section => section.lines.some(line =>
    line.text.replace(/\r\n/g, '\n').trim() === needle))
}

export async function resolveConceptEntry(
  entries: readonly { id: string; kind: ResearchKind; title: string; senseIds?: readonly string[] }[],
  concept: { id: string; title: string },
  load: (id: string) => Promise<{ senseIds?: readonly string[] } | null>,
): Promise<string | undefined> {
  const concepts = entries.filter(entry => entry.kind === 'concept')
  const indexed: LoadedConceptEntry[] = []
  const pending: typeof concepts = []
  for (const entry of concepts) {
    const senseIds = listedSenseIds(entry.senseIds)
    if (senseIds !== undefined) indexed.push({ id: entry.id, title: entry.title, senseIds })
    else pending.push(entry)
  }
  const early = pickConceptEntry(indexed, pending.length, concept)
  if (early.done) return early.id
  const ordered = [
    ...pending.filter(entry => entry.title === concept.title),
    ...pending.filter(entry => entry.title !== concept.title),
  ]
  const loaded = indexed.slice()
  for (const entry of ordered) {
    const detail = await load(entry.id)
    loaded.push({ id: entry.id, title: entry.title, senseIds: listedSenseIds(detail?.senseIds) })
    const choice = pickConceptEntry(loaded, ordered.length - (loaded.length - indexed.length), concept)
    if (choice.done) return choice.id
  }
  return undefined
}

export function senseIdsOf(entry: ResearchEntry): string[] | undefined {
  const value = (entry as { senseIds?: unknown }).senseIds
  if (!Array.isArray(value)) return undefined
  return value.filter((id): id is string => typeof id === 'string')
}

export interface ArchiveGraphBook {
  id: string
  title: string
  author: string
  entryId?: string
}

export interface ArchiveGraphTopic {
  id: string
  title: string
  bookIds: string[]
}

export interface ArchiveGraphFinding {
  id: string
  topicId: string
  topicTitle: string
  type: CrossBookFinding['type']
  adopted: boolean
  explanation: string
  leftRef: string
  rightRef: string
  leftBookId?: string
  rightBookId?: string
  leftBookTitle?: string
  rightBookTitle?: string
  leftLabel?: string
  rightLabel?: string
  leftQuote?: string
  rightQuote?: string
}

export interface ArchiveGraph {
  overviewId?: string
  overviewTitle?: string
  books: ArchiveGraphBook[]
  topics: ArchiveGraphTopic[]
  findings: ArchiveGraphFinding[]
}

export function buildArchiveGraph(
  index: ResearchIndex,
  books: readonly { id: string; title: string; author: string }[],
  citations: Record<string, Pick<Citation, 'bookId' | 'label' | 'quote'>>,
): ArchiveGraph {
  const bookById = new Map(books.map(book => [book.id, book]))
  const bookEntry = (bookId: string) => {
    const matches = index.entries.filter(entry => entry.kind === 'book' && entry.bookIds.includes(bookId))
    return matches.find(entry => entry.bookIds.length === 1) ?? matches[0]
  }
  const used = new Set<string>()
  for (const entry of index.entries) for (const id of entry.bookIds) used.add(id)
  for (const finding of index.findings) {
    const left = citations[finding.leftRef]?.bookId
    const right = citations[finding.rightRef]?.bookId
    if (left) used.add(left)
    if (right) used.add(right)
  }
  const overview = index.entries.find(entry => entry.kind === 'overview')
  const topics = index.entries.filter(entry => entry.kind === 'topic')
  const topicTitle = new Map(topics.map(topic => [topic.id, topic.title]))
  return {
    overviewId: overview?.id,
    overviewTitle: overview?.title,
    books: books.filter(book => used.has(book.id)).map(book => ({
      id: book.id,
      title: book.title,
      author: book.author,
      entryId: bookEntry(book.id)?.id,
    })),
    topics: topics.map(topic => ({ id: topic.id, title: topic.title, bookIds: [...topic.bookIds] })),
    findings: index.findings.map(finding => {
      const left = citations[finding.leftRef]
      const right = citations[finding.rightRef]
      return {
        id: finding.id,
        topicId: finding.topicId,
        topicTitle: topicTitle.get(finding.topicId) ?? '专题',
        type: finding.type,
        adopted: finding.adopted,
        explanation: finding.explanation,
        leftRef: finding.leftRef,
        rightRef: finding.rightRef,
        leftBookId: left?.bookId,
        rightBookId: right?.bookId,
        leftBookTitle: left ? bookById.get(left.bookId)?.title : undefined,
        rightBookTitle: right ? bookById.get(right.bookId)?.title : undefined,
        leftLabel: left?.label,
        rightLabel: right?.label,
        leftQuote: left?.quote,
        rightQuote: right?.quote,
      }
    }),
  }
}

export function downloadFileName(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback
  const encoded = /filename\*=(?:UTF-8|utf-8)''([^;]+)/i.exec(disposition)
  if (encoded?.[1]) {
    try { return decodeURIComponent(encoded[1].trim()) } catch { /* keep looking */ }
  }
  const quoted = /filename="([^"]+)"/i.exec(disposition)
  if (quoted?.[1]) return quoted[1].trim()
  const plain = /filename=([^;]+)/i.exec(disposition)
  if (plain?.[1]) return plain[1].trim()
  return fallback
}

export function safeDownloadTitle(title: string, extension: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || '研究资料'
  return `${clean}.${extension}`
}
