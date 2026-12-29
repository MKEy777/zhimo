import type { NoteTarget, ReaderMark } from './location.js'

export type AnnotationKind = 'highlight' | 'note'
export type AnchorStatus = 'verified' | 'stale' | 'detached'
export type AnnotationScope = 'normal' | 'private' | 'trash' | 'private_trash'
export type AnnotationSort = 'updated' | 'reading'
export type AnnotationTimeRange = 'all' | 'today' | '7d' | '30d'
export type AnnotationExportFormat = 'markdown' | 'json'
export type AnnotationExportMode = 'all' | 'filtered' | 'selected'

export interface AnnotationColorOption {
  readonly id: 'yellow' | 'green' | 'blue' | 'pink' | 'purple'
  readonly label: string
  readonly css: string
}

export const ANNOTATION_COLORS: readonly AnnotationColorOption[] = [
  { id: 'yellow', label: '浅黄', css: '#e6b64d' },
  { id: 'green', label: '竹青', css: '#6ca870' },
  { id: 'blue', label: '缥蓝', css: '#5d97c4' },
  { id: 'pink', label: '浅绯', css: '#d9777f' },
  { id: 'purple', label: '藕荷', css: '#9a7ec7' },
] as const

export const DEFAULT_HIGHLIGHT_COLOR = '#e6b64d'
export const DEFAULT_NOTE_MARK_COLOR = '#5d97c4'

const COLOR_BY_ID = new Map<string, string>(ANNOTATION_COLORS.map(item => [item.id, item.css]))
const LABEL_BY_CSS = new Map<string, string>(ANNOTATION_COLORS.map(item => [item.css, item.label]))
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

export function normalizeAnnotationColor(input: string | undefined, kind: AnnotationKind): string | undefined {
  if (input === undefined) return kind === 'highlight' ? DEFAULT_HIGHLIGHT_COLOR : DEFAULT_NOTE_MARK_COLOR
  const trimmed = input.trim().toLowerCase()
  if (!trimmed) return kind === 'highlight' ? DEFAULT_HIGHLIGHT_COLOR : DEFAULT_NOTE_MARK_COLOR
  const preset = COLOR_BY_ID.get(trimmed)
  if (preset) return preset
  if (HEX_COLOR.test(trimmed)) return trimmed
  return undefined
}

export function colorLabelOf(css: string): string {
  return LABEL_BY_CSS.get(css.toLowerCase()) || '自定义'
}

/** Truncate a UTF-16 string without splitting a surrogate pair. */
export function safeSliceText(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length <= maxUnits) return text.length <= maxUnits ? text : ''
  let end = maxUnits
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, Math.max(0, end))
}

export interface AnnotationAnchorView {
  atEnd?: boolean
  target: NoteTarget
  excerpt: string
  contentHash: string
  status: AnchorStatus
  bookId: string
  bookIds: string[]
  locationLabel: string
  chapterTitle?: string
  bookTitle?: string
  author?: string
  sourceTitle?: string
  sourceLabel?: string
  page?: number
  conceptTitle?: string
}

export interface AnnotationRecord {
  id: string
  anchors?: AnnotationAnchorView[]
  artifactIds?: string[]
  groupId: string
  kind: AnnotationKind
  body: string
  color: string
  private: boolean
  revision: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  tags: string[]
  anchor: AnnotationAnchorView | null
}

export interface AnnotationCounts {
  notes: number
  highlights: number
  trashed: number
}

export interface AnnotationListFilter {
  scope?: AnnotationScope
  kind?: 'all' | AnnotationKind
  bookId?: string
  chapterId?: string
  tag?: string
  color?: string
  status?: 'all' | AnchorStatus
  timeRange?: AnnotationTimeRange
  since?: number
  q?: string
  ids?: string[]
  sort?: AnnotationSort
}

export interface AnnotationListResponse {
  items: AnnotationRecord[]
  marks: ReaderMark[]
  tags: string[]
  contentRevision: number
  total: number
}

export interface AnnotationMarksResponse {
  marks: ReaderMark[]
  contentRevision: number
}

export interface AnnotationDetailResponse {
  item: AnnotationRecord
  contentRevision: number
}

export interface CreateAnnotationInput {
  opId?: string
  targets?: NoteTarget[]
  artifactIds?: string[]
  kind: AnnotationKind
  body?: string
  color?: string
  private?: boolean
  tags?: string[]
  target?: NoteTarget | null
}

export interface UpdateAnnotationInput {
  opId?: string
  artifactIds?: string[]
  revision: number
  body?: string
  color?: string
  private?: boolean
  tags?: string[]
}

export interface RevisionOpInput {
  opId?: string
  revision: number
}

export interface ReattachAnnotationInput extends RevisionOpInput {
  target: NoteTarget
  targets?: NoteTarget[]
}

export interface EmptyTrashInput {
  opId?: string
  scope?: 'trash' | 'private_trash'
}

export interface AnnotationMutationResponse {
  item: AnnotationRecord
  marks: ReaderMark[]
  contentRevision: number
  deduplicated?: boolean
  replayed?: boolean
}

export interface AnnotationDeleteResponse {
  ok: true
  deletedId: string
  marks: ReaderMark[]
  contentRevision: number
  replayed?: boolean
}

export interface AnnotationEmptyTrashResponse {
  ok: true
  deletedCount: number
  marks: ReaderMark[]
  contentRevision: number
  replayed?: boolean
}

export interface AnnotationConflictBody {
  error: string
  code: 'CONFLICT'
  current?: AnnotationRecord
}

export interface AnnotationExportRequest {
  format: AnnotationExportFormat
  mode: AnnotationExportMode
  ids?: string[]
  filters?: Omit<AnnotationListFilter, 'scope' | 'ids'>
  includePrivate?: boolean
  privateOnly?: boolean
}

export interface AnnotationExportItem {
  id: string
  kind: AnnotationKind
  body: string
  color: string
  colorLabel: string
  private: boolean
  tags: string[]
  revision: number
  createdAt: string
  updatedAt: string
  anchor: {
    target: NoteTarget
    status: AnchorStatus
    excerpt: string
    contentHash: string
    locationLabel: string
    bookId?: string
    bookTitle?: string
    author?: string
    chapterTitle?: string
    sourceTitle?: string
    sourceLabel?: string
    page?: number
    conceptTitle?: string
  } | null
}

export interface AnnotationExportDocument {
  schemaVersion: 1
  exportedAt: string
  warning: string
  includesPrivate: boolean
  group: {
    id: string
    title: string
    books: { id: string; title: string; author: string }[]
  }
  count: number
  items: AnnotationExportItem[]
}
