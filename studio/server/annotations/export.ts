import type { DatabaseSync } from 'node:sqlite'
import type { NoteTarget } from '../../shared/location.js'
import type { ReadingBundle } from '../../shared/types.js'
import {
  colorLabelOf,
  type AnnotationAnchorView,
  type AnnotationExportDocument,
  type AnnotationExportItem,
  type AnnotationExportRequest,
  type AnnotationRecord,
} from '../../shared/annotations.js'
import { applyAnnotationFilters, listAnnotations } from './store.js'
import { AnnotationProblem, compareReadingOrder, createOrderIndex } from './verify.js'

const PERSONAL_WARNING = '本文件包含个人阅读笔记与摘录，请妥善保管。'

function formatTargetAddress(target: NoteTarget): string {
  if (target.kind === 'reader') {
    return `reader:${target.chapterId}:${target.blockId}:${target.from}-${target.to}`
  }
  if (target.kind === 'source') {
    return `source:${target.sourceId}:${target.block}:${target.from}-${target.to}`
  }
  if (target.kind === 'block') {
    return `block:${target.chapterId}:${target.blockId}`
  }
  return `concept:${target.conceptId}`
}

function statusLabel(status: 'verified' | 'stale' | 'detached'): string {
  if (status === 'stale') return '待重新定位'
  if (status === 'detached') return '已解除关联'
  return '已核实'
}

function formatIso(ms: number): string {
  return new Date(ms).toISOString()
}

function formatReadableTime(ms: number): string {
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

type ExportAnchor = NonNullable<AnnotationExportItem['anchor']> & { atEnd?: boolean }
type ExtendedExportItem = AnnotationExportItem & {
  anchor: ExportAnchor | null
  anchors?: ExportAnchor[]
  artifactIds?: string[]
}

function toExportAnchor(anchor: AnnotationAnchorView): ExportAnchor {
  return {
    ...(anchor.atEnd ? { atEnd: true } : {}),
    target: anchor.target,
    status: anchor.status,
    excerpt: anchor.excerpt,
    contentHash: anchor.contentHash,
    locationLabel: anchor.locationLabel,
    ...(anchor.bookId ? { bookId: anchor.bookId } : {}),
    ...(anchor.bookTitle ? { bookTitle: anchor.bookTitle } : {}),
    ...(anchor.author ? { author: anchor.author } : {}),
    ...(anchor.chapterTitle ? { chapterTitle: anchor.chapterTitle } : {}),
    ...(anchor.sourceTitle ? { sourceTitle: anchor.sourceTitle } : {}),
    ...(anchor.sourceLabel ? { sourceLabel: anchor.sourceLabel } : {}),
    ...(anchor.page !== undefined ? { page: anchor.page } : {}),
    ...(anchor.conceptTitle ? { conceptTitle: anchor.conceptTitle } : {}),
  }
}

function toExportItem(record: AnnotationRecord): AnnotationExportItem {
  const rawAnchors = record.anchors?.length ? record.anchors : record.anchor ? [record.anchor] : []
  const exportedAnchors = rawAnchors.map(toExportAnchor)
  const item: ExtendedExportItem = {
    id: record.id,
    kind: record.kind,
    body: record.body,
    color: record.color,
    colorLabel: colorLabelOf(record.color),
    private: record.private,
    tags: record.tags,
    revision: record.revision,
    createdAt: formatIso(record.createdAt),
    updatedAt: formatIso(record.updatedAt),
    anchor: exportedAnchors[0] ?? null,
    ...(exportedAnchors.length > 1 ? { anchors: exportedAnchors } : {}),
    ...(record.artifactIds?.length ? { artifactIds: record.artifactIds } : {}),
  }
  return item
}

export function buildExportDocument(
  bundle: ReadingBundle,
  records: AnnotationRecord[],
  includesPrivate: boolean,
): AnnotationExportDocument {
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    warning: PERSONAL_WARNING,
    includesPrivate,
    group: {
      id: bundle.group.id,
      title: bundle.group.title,
      books: bundle.group.books.map(({ id, title, author }) => ({ id, title, author })),
    },
    count: records.length,
    items: records.map(toExportItem),
  }
}

function blockquoteLines(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => (line.length ? `> ${line}` : '>'))
    .join('\n')
}

export function formatExportMarkdown(doc: AnnotationExportDocument): string {
  const lines: string[] = []
  lines.push(`# 《${doc.group.title}》阅读笔记`)
  lines.push('')
  lines.push(`> ${doc.warning}`)
  lines.push('')
  lines.push(`- 导出时间：${doc.exportedAt}`)
  if (doc.group.books.length) {
    lines.push(
      `- 书目：${doc.group.books.map(b => (b.author ? `${b.author}《${b.title}》` : `《${b.title}》`)).join('、')}`,
    )
  }
  lines.push(`- 范围：${doc.includesPrivate ? '含已明确选择的私密笔记' : '仅普通笔记与划线（不含私密与回收站）'}`)
  lines.push(`- 共 ${doc.count} 条记录`)
  lines.push('')

  if (!doc.items.length) {
    lines.push('_当前条件下暂无可导出的笔记或划线。_')
    lines.push('')
    return lines.join('\n')
  }

  doc.items.forEach((rawItem, idx) => {
    const item = rawItem as ExtendedExportItem
    const anchors = item.anchors?.length ? item.anchors : item.anchor ? [item.anchor] : []
    const kindLabel = item.kind === 'highlight' ? '划线' : '笔记'
    const privacySuffix = item.private ? ' · 私密' : ''
    const titleSuffix = anchors.length > 1
      ? `${anchors[0].locationLabel} 等 ${anchors.length} 处`
      : anchors[0]
        ? anchors[0].locationLabel
        : '独立笔记'
    lines.push(`## ${idx + 1}. [${kindLabel}${privacySuffix}] ${titleSuffix}`)
    lines.push('')

    const metaParts: string[] = [
      `时间：${formatReadableTime(Date.parse(item.updatedAt))}`,
      `颜色：${item.colorLabel} (${item.color})`,
    ]
    if (anchors.length === 1) {
      const a = anchors[0]
      metaParts.push(`位置状态：${statusLabel(a.status)}${a.atEnd ? '（段尾）' : ''}`)
      metaParts.push(`出处标识：\`${formatTargetAddress(a.target)}\``)
    } else if (anchors.length > 1) {
      metaParts.push(`关联位置：${anchors.length} 处`)
    } else {
      metaParts.push('出处：独立笔记')
    }
    lines.push(`- ${metaParts.join(' · ')}`)
    if (anchors.length === 1 && anchors[0].bookTitle) {
      const bookMeta = anchors[0].author
        ? `${anchors[0].author}《${anchors[0].bookTitle}》`
        : `《${anchors[0].bookTitle}》`
      lines.push(`- 书名：${bookMeta}`)
    }
    if (item.tags.length) {
      lines.push(`- 标签：${item.tags.map(tag => `#${tag}`).join(' ')}`)
    }
    if (item.artifactIds?.length) {
      lines.push(`- 关联展示：${item.artifactIds.map(id => `\`${id}\``).join('、')}`)
    }
    lines.push('')

    if (anchors.length === 1) {
      if (anchors[0].excerpt) {
        lines.push(blockquoteLines(anchors[0].excerpt))
        lines.push('')
      }
    } else if (anchors.length > 1) {
      anchors.forEach((anchor, aIdx) => {
        const endHint = anchor.atEnd ? '（段尾）' : ''
        lines.push(`- 位置 ${aIdx + 1}：${anchor.locationLabel}${endHint} · ${statusLabel(anchor.status)} · \`${formatTargetAddress(anchor.target)}\``)
        if (anchor.excerpt) {
          lines.push('')
          lines.push(blockquoteLines(anchor.excerpt))
          lines.push('')
        }
      })
    }

    if (item.body.trim()) {
      lines.push(item.body.replace(/\r\n/g, '\n'))
      lines.push('')
    }

    lines.push('---')
    lines.push('')
  })

  return lines.join('\n')
}

export function exportAnnotations(
  db: DatabaseSync,
  bundle: ReadingBundle,
  req: AnnotationExportRequest,
): { content: string; contentType: string; filename: string; count: number; includesPrivate: boolean } {
  if (req.privateOnly && !req.includePrivate) {
    throw new AnnotationProblem(422, '导出私密笔记需要在私密区明确确认。')
  }
  if (req.mode === 'selected' && (!req.ids || req.ids.length === 0)) {
    throw new AnnotationProblem(422, '请先勾选要导出的条目。')
  }

  const includePrivate = Boolean(req.includePrivate)
  const pool: AnnotationRecord[] = []

  if (!req.privateOnly) {
    pool.push(...listAnnotations(db, bundle, { scope: 'normal' }).items)
  }
  if (includePrivate) {
    pool.push(...listAnnotations(db, bundle, { scope: 'private' }).items)
  }

  let selected: AnnotationRecord[]
  if (req.mode === 'selected') {
    const wanted = new Set(req.ids || [])
    selected = pool.filter(item => wanted.has(item.id))
  } else if (req.mode === 'filtered') {
    selected = applyAnnotationFilters(pool, bundle, req.filters || {})
  } else {
    selected = pool
  }

  // Never allow trashed records or unrequested private records through.
  selected = selected.filter(item => item.deletedAt === null && (includePrivate || !item.private))

  // Stable deterministic ordering if filters didn't specify one.
  if (req.mode !== 'filtered' || !req.filters?.sort) {
    const orderIndex = createOrderIndex(bundle)
    selected.sort((a, b) => compareReadingOrder(orderIndex, a, b))
  }

  const includesPrivateResult = selected.some(item => item.private)
  const doc = buildExportDocument(bundle, selected, includesPrivateResult)
  const safeBase = bundle.group.title
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .trim()
    .slice(0, 40) || bundle.group.id
  const suffix = req.privateOnly ? '-私密笔记' : '-阅读笔记'

  if (req.format === 'json') {
    return {
      content: JSON.stringify(doc, null, 2),
      contentType: 'application/json; charset=utf-8',
      filename: `${safeBase}${suffix}.json`,
      count: doc.count,
      includesPrivate: includesPrivateResult,
    }
  }

  return {
    content: formatExportMarkdown(doc),
    contentType: 'text/markdown; charset=utf-8',
    filename: `${safeBase}${suffix}.md`,
    count: doc.count,
    includesPrivate: includesPrivateResult,
  }
}
