import type { ResearchArchive, ResearchIndex, ResearchKind, ResearchLine } from '../../shared/archive.js'
import { RESEARCH_KIND_LABELS as kindLabel, researchSections } from '../../shared/archive.js'
import type { Citation, ReadingBundle } from '../../shared/types.js'

export const researchKinds = ['book', 'concept', 'topic', 'overview'] as const
const quoteLimit = 80
const reservedName = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i
const notice = '本文件含已发布研究的论述、读本位置和短引文，不含个人笔记、阅读进度和改写。'

type ArchiveEntry = ResearchArchive['entries'][number]

export function isResearchKind(value: string): value is ResearchKind {
  return (researchKinds as readonly string[]).includes(value)
}

export function researchIndex(archive: ResearchArchive): ResearchIndex {
  return {
    version: archive.version,
    coverage: { ...archive.coverage },
    entries: archive.entries.map(entry => {
      const row: ResearchIndex['entries'][number] = {
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        bookIds: Array.isArray(entry.bookIds) ? [...entry.bookIds] : [],
        related: Array.isArray(entry.related) ? [...entry.related] : [],
      }
      if (entry.kind === 'concept' && 'senseIds' in entry && Array.isArray(entry.senseIds)) {
        row.senseIds = entry.senseIds.filter((id): id is string => typeof id === 'string')
      }
      return row
    }),
    findings: archive.findings.map(row => ({ ...row })),
  }
}

export function researchDetail(bundle: ReadingBundle, kind: ResearchKind, entryId: string) {
  const archive = bundle.researchArchive
  const entry = archive?.entries.find(row => row.id === entryId && row.kind === kind)
  if (!archive || !entry) return
  const citations: Record<string, Citation> = {}
  for (const id of citationIds(entry)) {
    const cite = archive.citations[id] ?? bundle.group.citations[id]
    if (cite) citations[id] = structuredClone(cite)
  }
  return { entry: structuredClone(entry), citations }
}

export function archiveZipName(title: string, id: string) {
  return `${safeStem(title, id)}-研究资料.zip`
}

export interface ArchiveFile {
  path: string
  text: string
  directory?: boolean
}

export function archiveFiles(bundle: ReadingBundle): { name: string, files: ArchiveFile[] } {
  const paths = assignPaths(bundle.researchArchive?.entries ?? [])
  const files: ArchiveFile[] = [
    ...researchKinds.map(kind => ({ path: `${kind}/`, text: '', directory: true })),
    { path: '目录.md', text: catalog(bundle, paths) },
  ]
  for (const entry of bundle.researchArchive?.entries ?? []) {
    const path = paths.get(entry.id)
    if (!path || !exportable(entry)) continue
    files.push({ path, text: renderEntry(bundle, entry, paths, true) })
  }
  return { name: archiveZipName(bundle.group.title, bundle.group.id), files }
}

export function archiveEntryFile(bundle: ReadingBundle, kind: ResearchKind, entryId: string) {
  const paths = assignPaths(bundle.researchArchive?.entries ?? [])
  const entry = bundle.researchArchive?.entries.find(row => row.id === entryId && row.kind === kind)
  const path = entry && paths.get(entry.id)
  if (!entry || !path || !exportable(entry)) return
  return { filename: path.slice(path.lastIndexOf('/') + 1), text: renderEntry(bundle, entry, paths, false) }
}

function exportable(entry: ArchiveEntry): entry is ArchiveEntry & { id: string, kind: ResearchKind, title: string } {
  return typeof entry?.id === 'string' && entry.id.length > 0 && isResearchKind(entry.kind) && typeof entry.title === 'string'
}

function assignPaths(entries: ArchiveEntry[]) {
  // Keep the spelling in links, but reserve names as on a default Windows volume.
  const used = new Set<string>()
  const nextSuffix = new Map<string, number>()
  const paths = new Map<string, string>()
  for (const entry of entries) {
    if (!exportable(entry) || paths.has(entry.id)) continue
    const stem = safeStem(entry.title, entry.id)
    const base = `${entry.kind}/${stem}`
    const key = base.normalize('NFC').toUpperCase()
    let n = nextSuffix.get(key) ?? 1
    while (used.has(n === 1 ? key : `${key}-${n}`)) n++
    nextSuffix.set(key, n + 1)
    const suffix = n === 1 ? '' : '-' + n
    used.add(key + suffix)
    const path = base + suffix + '.md'
    paths.set(entry.id, path)
  }
  return paths
}

function keep(value: string, max: number) {
  return [...value].filter(ch => /[\p{L}\p{N}_-]/u.test(ch)).slice(0, max).join('').replace(/^[-_]+|[-_]+$/g, '')
}

function safeStem(title: string, id: string) {
  const fromTitle = keep(title, 40)
  const fromId = keep(id, 24)
  let stem = fromTitle || fromId || 'entry'
  if (fromId && fromTitle && !stem.endsWith(fromId)) stem = `${stem}-${fromId}`
  // Leave room for the suffix and extension even with four-byte characters.
  if (Buffer.byteLength(stem) > 240) stem = [...stem].slice(0, 60).join('').replace(/[-_]+$/g, '')
  if (reservedName.test(stem)) stem = `_${stem}`
  return stem || 'entry'
}

function catalog(bundle: ReadingBundle, paths: Map<string, string>) {
  const lines = [`# ${oneLine(bundle.group.title) || '研究资料'}`, '', `> ${notice}`, '']
  let any = false
  for (const kind of researchKinds) {
    const rows = (bundle.researchArchive?.entries ?? []).filter(entry => entry.kind === kind && paths.has(entry.id))
    if (!rows.length) continue
    any = true
    lines.push(`## ${kindLabel[kind]}`, '')
    for (const entry of rows) {
      const path = paths.get(entry.id)!
      lines.push(`- [${escapeLink(entry.title)}](${path})`)
    }
    lines.push('')
  }
  if (!any) lines.push('暂无可导出的研究条目。', '')
  return lines.join('\n')
}

function renderEntry(bundle: ReadingBundle, entry: ArchiveEntry, paths: Map<string, string>, linked: boolean) {
  const own = paths.get(entry.id)!
  const books = bookLabels(bundle, entry.bookIds)
  const findings = findingMarks(bundle)
  const lines = [
    `# ${oneLine(entry.title) || '未命名条目'}`,
    '',
    `> ${notice}`,
    '',
    `- 类型：${kindLabel[entry.kind]}`,
  ]
  if (books) lines.push(`- 涉及：${books}`)
  lines.push('', '## 读本位置', '', ...locationLines(bundle, entry), '', '## 关联', '')
  const links = relatedLines(bundle, entry, own, paths, linked)
  lines.push(...(links.length ? links : ['没有关联条目。']), '')
  const body = contentLines(bundle, entry, findings)
  if (body.length) lines.push('## 内容', '', ...body)
  return lines.join('\n')
}

function locationLines(bundle: ReadingBundle, entry: ArchiveEntry) {
  const locations = Array.isArray(entry.locations) ? entry.locations : []
  if (!locations.length) return ['未标注正文位置。']
  return locations.map(loc => {
    const chapter = bundle.group.chapters.find(row => row.id === loc?.chapterId)
    const block = chapter?.blocks.find(row => row.id === loc?.blockId)
    const where = oneLine(chapter?.title || '') || '未知章节'
    if (!block) return `- ${where}\n  > 正文位置已变化，无法摘录。`
    // A saved replacement is the reader's own text. The export keeps the place and drops the wording.
    if (block.edited) return `- ${where}\n  > 此段含个人改写，导出时不收录正文。`
    const excerpt = shortQuote(block.text)
    return excerpt ? `- ${where}\n  > ${excerpt}` : `- ${where}`
  })
}

function relatedLines(bundle: ReadingBundle, entry: ArchiveEntry, own: string, paths: Map<string, string>, linked: boolean) {
  const related = Array.isArray(entry.related) ? entry.related : []
  const entries = bundle.researchArchive?.entries ?? []
  return related.flatMap(id => {
    if (typeof id !== 'string' || id === entry.id) return []
    const path = paths.get(id)
    const target = entries.find(row => row.id === id)
    if (!path || !target || !isResearchKind(target.kind)) return []
    const title = oneLine(target.title) || '未命名条目'
    if (!linked) return [`- ${kindLabel[target.kind]} · ${title}`]
    return [`- [${escapeLink(title)}](${relativeHref(own, path)})`]
  })
}

function contentLines(bundle: ReadingBundle, entry: ArchiveEntry, findings: Map<string, boolean>) {
  const lines: string[] = []
  const write = (title: string, rows: ResearchLine[]) => {
    const usable = rows.filter(row => typeof row?.text === 'string' && row.text.trim())
    if (!usable.length) return
    lines.push(`### ${oneLine(title) || '未命名'}`, '')
    for (const row of usable) lines.push(...renderLine(bundle, row, findings))
  }
  const sections = Array.isArray(entry.sections) ? researchSections(entry) : []
  for (const section of sections) write(section?.title, Array.isArray(section?.lines) ? section.lines : [])
  if ('steps' in entry && Array.isArray(entry.steps)) {
    write('论证步骤', entry.steps.filter(step => !sectionHasText(entry, step?.text)))
  }
  if ('frameworks' in entry && Array.isArray(entry.frameworks)) {
    for (const frame of entry.frameworks) {
      if (!frame || sectionHasText(entry, frame.text)) continue
      write(frame.name || '可复用框架', [frame])
    }
  }
  return lines
}

function renderLine(bundle: ReadingBundle, row: ResearchLine, findings: Map<string, boolean>) {
  const text = row.text.replace(/\r\n/g, '\n').trim()
  const body = row.gap && !text.startsWith('（尚待核实）') ? `（尚待核实）${text}` : text
  const adopted = typeof row.findingId === 'string' ? findings.get(row.findingId) : undefined
  const mark = adopted === undefined ? '' : adopted ? '（已采纳）' : '（未采纳）'
  const refs = sourceReferences(bundle, row.citations)
  const markers = refs.map((_, index) => `[${index + 1}]`).join('')
  const out = [`${body}${mark}${markers}`, '']
  for (const ref of refs) out.push(ref, '')
  return out
}

function sourceReferences(bundle: ReadingBundle, ids: string[] | undefined) {
  const refs: string[] = []
  const seen = new Set<string>()
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    const cite = bundle.researchArchive?.citations[id] ?? bundle.group.citations[id]
    if (!cite) continue
    const place = oneLine([cite.label, bookLabels(bundle, [cite.bookId])].filter(Boolean).join(' · ')) || '原文'
    const quote = shortQuote(cite.quote)
    refs.push(quote ? `${refs.length + 1}. ${place}\n   > ${quote}` : `${refs.length + 1}. ${place}`)
  }
  return refs
}

function sectionHasText(entry: ArchiveEntry, text: unknown) {
  if (typeof text !== 'string') return false
  const needle = text.replace(/\r\n/g, '\n').trim()
  if (!needle) return true
  const sections = Array.isArray(entry.sections) ? entry.sections : []
  return sections.some(section => (section?.lines ?? []).some(line =>
    typeof line?.text === 'string' && line.text.replace(/\r\n/g, '\n').trim() === needle))
}

function findingMarks(bundle: ReadingBundle) {
  const marks = new Map<string, boolean>()
  for (const row of bundle.researchArchive?.findings ?? []) {
    if (typeof row?.id === 'string') marks.set(row.id, row.adopted === true)
  }
  return marks
}

function citationIds(entry: ArchiveEntry) {
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (rows: ResearchLine[] | undefined) => {
    for (const row of rows ?? []) for (const id of Array.isArray(row?.citations) ? row.citations : []) {
      if (typeof id === 'string' && !seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
  }
  for (const section of entry.sections ?? []) add(section?.lines)
  if ('steps' in entry) add(entry.steps)
  if ('frameworks' in entry) add(entry.frameworks)
  return ids
}

function bookLabels(bundle: ReadingBundle, ids: string[] | undefined) {
  const labels = (ids ?? []).flatMap(id => {
    const book = bundle.group.books.find(row => row.id === id)
    if (!book) return []
    return [book.author ? `${book.author}《${book.title}》` : `《${book.title}》`]
  })
  return labels.join('、')
}

function relativeHref(from: string, to: string) {
  const fromParts = from.split('/').slice(0, -1)
  const toParts = to.split('/')
  let shared = 0
  while (shared < fromParts.length && fromParts[shared] === toParts[shared]) shared += 1
  return [...fromParts.slice(shared).map(() => '..'), ...toParts.slice(shared)].join('/')
}

function oneLine(text: string) {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
}

function escapeLink(title: string) {
  return (oneLine(title) || '未命名条目').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]')
}

function shortQuote(text: string) {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  if (chars.length <= quoteLimit) return flat
  return `${chars.slice(0, quoteLimit).join('')}…`
}
