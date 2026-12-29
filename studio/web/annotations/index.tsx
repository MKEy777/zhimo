import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  ArrowUpRight,
  BookMarked,
  Check,
  CheckSquare,
  Download,
  Edit3,
  Eye,
  Filter,
  Highlighter,
  Link2,
  Lock,
  Plus,
  RotateCcw,
  Search,
  StickyNote,
  Tag,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import type { NotebookProps, NoteTarget, ReaderMark, ReadingTarget } from '../../shared/location'
import type { ReaderGroup } from '../../shared/types'
import {
  ANNOTATION_COLORS,
  DEFAULT_HIGHLIGHT_COLOR,
  DEFAULT_NOTE_MARK_COLOR,
  colorLabelOf,
  safeSliceText,
  type AnchorStatus,
  type AnnotationKind,
  type AnnotationListFilter,
  type AnnotationRecord,
  type AnnotationScope,
  type AnnotationSort,
  type AnnotationTimeRange,
} from '../../shared/annotations'
import { messageOf } from '../api'
import { Markdown } from '../markdown'
import { deferredComponent } from '../deferred-component'
import {
  AnnotationConflictError,
  createAnnotationApi,
  deleteAnnotationApi,
  detachAnnotationApi,
  emptyTrashApi,
  fetchAnnotations,
  reattachAnnotationApi,
  restoreAnnotationApi,
  trashAnnotationApi,
  updateAnnotationApi,
} from './api'
import {
  loadPublicDrafts,
  makeOpId,
  removePublicDraft,
  syncPublicDraft,
  targetDraftKey,
  type NoteDraft,
} from './drafts'
import { ConflictPanel, ExportPanel, ReattachPanel, type ConflictState } from './panels'
import './annotations.css'

const SavedArtifact = deferredComponent(async () => ({ default: (await import('../workbench/saved-artifact')).SavedArtifact }), '笔记附件')

function anchorList(record: AnnotationRecord) {
  return record.anchors ?? (record.anchor ? [record.anchor] : [])
}

type Subview = 'list' | 'hits' | 'editor' | 'export' | 'reattach'
type SaveState = 'idle' | 'draft' | 'saving' | 'saved' | 'error' | 'conflict'

interface ToastNotice {
  id: number
  kind: 'info' | 'error'
  text: string
  actionLabel?: string
  onAction?: () => void
}

function formatDate(ms: number): string {
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function previewTarget(group: ReaderGroup, target: NoteTarget | null): { excerpt: string; locationLabel: string } {
  if (!target) return { excerpt: '', locationLabel: '独立笔记' }
  if (target.kind === 'reader') {
    const ch = group.chapters.find(c => c.id === target.chapterId)
    return { excerpt: target.text, locationLabel: ch ? `读本 · ${ch.title}` : '读本正文' }
  }
  if (target.kind === 'source') {
    return { excerpt: target.text, locationLabel: '原著摘录' }
  }
  if (target.kind === 'block') {
    const ch = group.chapters.find(c => c.id === target.chapterId)
    const block = ch?.blocks.find(b => b.id === target.blockId)
    const snippet = safeSliceText((block?.text || block?.markdown || ch?.title || '').trim(), 240)
    return { excerpt: snippet, locationLabel: ch ? `整段 · ${ch.title}` : '读本段落' }
  }
  const concept = group.concepts.find(c => c.id === target.conceptId)
  const book = concept ? group.books.find(b => b.id === concept.bookId) : undefined
  const title = concept?.title || target.conceptId
  return {
    excerpt: title,
    locationLabel: book ? `《${book.title}》 · 概念「${title}」` : `概念「${title}」`,
  }
}

function recordToDraft(record: AnnotationRecord): NoteDraft {
  return {
    key: record.id,
    annotationId: record.id,
    baseRevision: record.revision,
    kind: record.kind,
    body: record.body,
    color: record.color,
    private: record.private,
    tags: [...record.tags],
    target: record.anchor?.target || null,
    excerpt: anchorList(record).map(item => item.excerpt).join('\n'),
    locationLabel: record.anchor?.locationLabel || '独立笔记',
    dirty: false,
    pendingOpId: null,
    updatedAt: record.updatedAt,
  }
}

function visitTargetOf(group: ReaderGroup, record: AnnotationRecord): ReadingTarget | null {
  const anchor = record.anchor
  if (!anchor) return null
  const target = anchor.target
  if (anchor.status === 'verified') return target
  // For stale or detached reader/block anchors, allow navigating to the chapter/block if still present.
  if (target.kind === 'reader' || target.kind === 'block') {
    const ch = group.chapters.find(c => c.id === target.chapterId)
    if (ch?.blocks.some(b => b.id === target.blockId)) {
      return { kind: 'block', chapterId: target.chapterId, blockId: target.blockId }
    }
  }
  if (target.kind === 'concept' && group.concepts.some(c => c.id === target.conceptId)) {
    return target
  }
  return null
}

function statusBadgeText(status: AnchorStatus): string {
  if (status === 'stale') return '待重新定位'
  if (status === 'detached') return '已解除关联'
  return ''
}

export function Notebook({ group, visible, onClose, onVisit, intent, highlight, onHighlightDone, onMarks, onChanged, onAttach, onSource }: NotebookProps) {
  const [scope, setScope] = useState<AnnotationScope>('normal')
  const [subview, setSubview] = useState<Subview>('list')
  const [items, setItems] = useState<AnnotationRecord[]>([])
  const [loading, setLoading] = useState(false)
  const availableTags = useMemo(
    () => Array.from(new Set(items.flatMap(item => item.tags))).sort((a, b) => a.localeCompare(b, 'zh-CN')),
    [items],
  )
  const [listError, setListError] = useState('')

  // Filters & sorting
  const [searchText, setSearchText] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | AnnotationKind>('all')
  const [bookFilter, setBookFilter] = useState('')
  const [chapterFilter, setChapterFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [colorFilter, setColorFilter] = useState('')
  const [timeFilter, setTimeFilter] = useState<AnnotationTimeRange>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | AnchorStatus>('all')
  const [sort, setSort] = useState<AnnotationSort>('updated')
  const [filtersOpen, setFiltersOpen] = useState(false)

  // Batch export selection
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])

  // Multi-hit focus view (open intent with multiple ids)
  const [hitIds, setHitIds] = useState<string[]>([])
  const [hitItems, setHitItems] = useState<AnnotationRecord[]>([])
  const [hitError, setHitError] = useState('')

  // Active editor / detail state
  const [activeDraft, setActiveDraft] = useState<NoteDraft | null>(null)
  const [activeRecord, setActiveRecord] = useState<AnnotationRecord | null>(null)
  const [previewMode, setPreviewMode] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [actionBusy, setActionBusy] = useState(false)

  // Inline confirmations (never uses global <dialog>)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false)
  const [reattachError, setReattachError] = useState('')

  // Recoverable local drafts count (non-private only)
  const [recoverableDrafts, setRecoverableDrafts] = useState<NoteDraft[]>([])

  // Accessible live toast (stays visible even when panel visible=false for background highlights)
  const [toast, setToast] = useState<ToastNotice | null>(null)

  const onMarksRef = useRef(onMarks)
  onMarksRef.current = onMarks
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  const groupRef = useRef(group)
  groupRef.current = group
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const activeDraftRef = useRef(activeDraft)
  activeDraftRef.current = activeDraft
  const activeRecordRef = useRef(activeRecord)
  activeRecordRef.current = activeRecord

  const draftsMapRef = useRef<Map<string, NoteDraft>>(new Map())
  const lastMarksSigRef = useRef<string>('')
  const lastMarksGroupRef = useRef<string>('')
  const lastSerialRef = useRef<number | undefined>(undefined)
  const highlightOp = useRef<string>(undefined)
  const [highlightFailure, setHighlightFailure] = useState('')
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const toastSeqRef = useRef(0)
  const composingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const loadGenRef = useRef(0)
  const listRequest = useRef<AbortController>(null)
  const hitsRequest = useRef<AbortController>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)

  const showToast = useCallback(
    (kind: 'info' | 'error', text: string, actionLabel?: string, onAction?: () => void) => {
      clearTimeout(toastTimerRef.current)
      const id = ++toastSeqRef.current
      setToast({ id, kind, text, actionLabel, onAction })
      if (kind === 'info') {
        toastTimerRef.current = setTimeout(() => {
          setToast(current => (current?.id === id ? null : current))
        }, 5000)
      }
    },
    [],
  )

  const emitMarks = useCallback((groupId: string, marks: ReaderMark[]) => {
    const sig = JSON.stringify(marks)
    if (lastMarksGroupRef.current === groupId && lastMarksSigRef.current === sig) return
    lastMarksGroupRef.current = groupId
    lastMarksSigRef.current = sig
    onMarksRef.current(marks)
  }, [])

  const refreshRecoverableDrafts = useCallback((groupId: string) => {
    const list = Array.from(draftsMapRef.current.values()).filter(d => d.dirty && !d.private)
    setRecoverableDrafts(list)
    if (groupRef.current.id !== groupId) return
  }, [])

  const loadScope = useCallback(
    async (targetGroupId: string, targetScope: AnnotationScope, targetSort: AnnotationSort) => {
      listRequest.current?.abort()
      const controller = new AbortController()
      listRequest.current = controller
      const gen = ++loadGenRef.current
      setLoading(true)
      setListError('')
      try {
        const res = await fetchAnnotations(targetGroupId, { scope: targetScope, sort: targetSort }, controller.signal)
        if (controller.signal.aborted || gen !== loadGenRef.current || groupRef.current.id !== targetGroupId) return
        setItems(res.items)
        emitMarks(targetGroupId, res.marks)
        const current = activeDraftRef.current
        if (current?.annotationId && !current.dirty && !current.pendingOpId && activeRecordRef.current) {
          const saved = res.items.find(item => item.id === current.annotationId)
          if (saved && saved.revision !== current.baseRevision) {
            const refreshed = recordToDraft(saved)
            activeDraftRef.current = refreshed
            setActiveDraft(refreshed)
            setActiveRecord(saved)
          }
        }
      } catch (failure) {
        if (controller.signal.aborted || gen !== loadGenRef.current || groupRef.current.id !== targetGroupId) return
        setListError(messageOf(failure))
      } finally {
        if (!controller.signal.aborted && gen === loadGenRef.current) setLoading(false)
      }
    },
    [emitMarks],
  )

  // Reset & load when group changes
  useEffect(() => {
    clearTimeout(debounceTimerRef.current)
    const loaded = loadPublicDrafts(group.id)
    draftsMapRef.current = loaded
    setRecoverableDrafts(Array.from(loaded.values()).filter(d => d.dirty && !d.private))
    setScope('normal')
    setSubview('list')
    setActiveDraft(null)
    setActiveRecord(null)
    setConflict(null)
    setSaveState('idle')
    setSaveError('')
    setHitIds([])
    setHitItems([])
    setHitError('')
    setSelectedIds([])
    setSelectMode(false)
    setConfirmDeleteId(null)
    setConfirmEmptyTrash(false)
    setSearchText('')
    setKindFilter('all')
    setBookFilter('')
    setChapterFilter('')
    setTagFilter('')
    setColorFilter('')
    setTimeFilter('all')
    setStatusFilter('all')
    lastMarksSigRef.current = ''
    lastMarksGroupRef.current = ''
  }, [group.id])

  useEffect(() => {
    if (!visible) return
    void loadScope(group.id, scope, sort)
    return () => listRequest.current?.abort()
  }, [group.chapters, group.id, scope, sort, visible, loadScope])

  useEffect(() => {
    setSelectedIds([])
    setConfirmDeleteId(null)
    setConfirmEmptyTrash(false)
    setTagFilter('')
  }, [group.id, scope, sort])

  useEffect(() => {
    if (!visible) return
    titleRef.current?.focus({ preventScroll: true })
    return () => hitsRequest.current?.abort()
  }, [group.id, visible])

  useEffect(() => {
    return () => {
      clearTimeout(debounceTimerRef.current)
      clearTimeout(toastTimerRef.current)
    }
  }, [])

  const applyRecordMutationToList = useCallback(
    (record: AnnotationRecord, marks: ReaderMark[], groupId: string) => {
      emitMarks(groupId, marks)
      onChangedRef.current()
      const currentScope = scopeRef.current
      const belongs =
        (currentScope === 'normal' && !record.private && record.deletedAt === null) ||
        (currentScope === 'private' && record.private && record.deletedAt === null) ||
        (currentScope === 'trash' && !record.private && record.deletedAt !== null) ||
        (currentScope === 'private_trash' && record.private && record.deletedAt !== null)

      setItems(prev => {
        const idx = prev.findIndex(item => item.id === record.id)
        if (!belongs) return idx >= 0 ? prev.filter(item => item.id !== record.id) : prev
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = record
          return next
        }
        return [record, ...prev]
      })
      setHitItems(prev => prev.map(item => (item.id === record.id ? record : item)))
    },
    [emitMarks],
  )

  const performSaveDraft = useCallback(
    (snapshot: NoteDraft, explicitManual = false): Promise<void> => {
      const targetGroupId = groupRef.current.id
      if (!snapshot.dirty && !explicitManual) return Promise.resolve()
      if (snapshot.annotationId === null && snapshot.kind === 'note' && !snapshot.target && !snapshot.body.trim()) {
        if (explicitManual) {
          setSaveState('error')
          setSaveError('独立笔记内容不能为空。')
        }
        return Promise.resolve()
      }

      const opId = snapshot.pendingOpId || makeOpId()
      const withOp: NoteDraft = { ...snapshot, pendingOpId: opId }
      draftsMapRef.current.set(withOp.key, withOp)
      syncPublicDraft(targetGroupId, withOp)
      if (activeDraftRef.current?.key === withOp.key) {
        setActiveDraft(curr => (curr && curr.key === withOp.key ? { ...curr, pendingOpId: opId } : curr))
      }

      const task = saveChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (groupRef.current.id !== targetGroupId) return
          const isCurrent = () => activeDraftRef.current?.key === withOp.key
          if (isCurrent()) {
            setSaveState('saving')
            setSaveError('')
          }
          try {
            if (withOp.annotationId === null) {
              const res = await createAnnotationApi(targetGroupId, {
                opId,
                kind: withOp.kind,
                body: withOp.body,
                color: withOp.color,
                private: withOp.private,
                tags: withOp.tags,
                target: withOp.target,
                targets: withOp.targets,
              })
              if (groupRef.current.id !== targetGroupId) return
              removePublicDraft(targetGroupId, withOp.key)
              draftsMapRef.current.delete(withOp.key)

              const latestDraft = activeDraftRef.current
              const editedWhileSaving =
                latestDraft &&
                latestDraft.key === withOp.key &&
                (latestDraft.body !== withOp.body ||
                  latestDraft.color !== withOp.color ||
                  latestDraft.private !== withOp.private ||
                  JSON.stringify(latestDraft.tags) !== JSON.stringify(withOp.tags))

              if (latestDraft && latestDraft.key === withOp.key) {
                const transitioned: NoteDraft = editedWhileSaving
                  ? {
                      ...latestDraft,
                      key: res.item.id,
                      annotationId: res.item.id,
                      baseRevision: res.item.revision,
                      dirty: true,
                      pendingOpId: makeOpId(),
                    }
                  : recordToDraft(res.item)
                draftsMapRef.current.set(transitioned.key, transitioned)
                syncPublicDraft(targetGroupId, transitioned)
                setActiveDraft(transitioned)
                setActiveRecord(res.item)
                setConflict(null)
                setSaveState(editedWhileSaving ? 'draft' : 'saved')
                if (editedWhileSaving) {
                  clearTimeout(debounceTimerRef.current)
                  debounceTimerRef.current = setTimeout(() => void performSaveDraft(transitioned), 500)
                }
              }
              applyRecordMutationToList(res.item, res.marks, targetGroupId)
              refreshRecoverableDrafts(targetGroupId)
            } else {
              const res = await updateAnnotationApi(targetGroupId, withOp.annotationId, {
                opId,
                revision: withOp.baseRevision,
                body: withOp.body,
                color: withOp.color,
                private: withOp.private,
                tags: withOp.tags,
              })
              if (groupRef.current.id !== targetGroupId) return
              const latestDraft = activeDraftRef.current
              const editedWhileSaving =
                latestDraft &&
                latestDraft.key === withOp.key &&
                (latestDraft.body !== withOp.body ||
                  latestDraft.color !== withOp.color ||
                  latestDraft.private !== withOp.private ||
                  JSON.stringify(latestDraft.tags) !== JSON.stringify(withOp.tags))

              if (editedWhileSaving && latestDraft) {
                const nextDirty: NoteDraft = {
                  ...latestDraft,
                  baseRevision: res.item.revision,
                  dirty: true,
                  pendingOpId: makeOpId(),
                }
                draftsMapRef.current.set(nextDirty.key, nextDirty)
                syncPublicDraft(targetGroupId, nextDirty)
                setActiveDraft(nextDirty)
                setActiveRecord(res.item)
                setSaveState('draft')
                clearTimeout(debounceTimerRef.current)
                debounceTimerRef.current = setTimeout(() => void performSaveDraft(nextDirty), 500)
              } else {
                removePublicDraft(targetGroupId, withOp.key)
                draftsMapRef.current.delete(withOp.key)
                if (latestDraft && latestDraft.key === withOp.key) {
                  setActiveDraft(recordToDraft(res.item))
                  setActiveRecord(res.item)
                  setConflict(null)
                  setSaveState('saved')
                }
              }
              applyRecordMutationToList(res.item, res.marks, targetGroupId)
              refreshRecoverableDrafts(targetGroupId)
            }
          } catch (failure) {
            if (groupRef.current.id !== targetGroupId) return
            // Retain failed draft and pendingOpId for safe retry!
            draftsMapRef.current.set(withOp.key, withOp)
            syncPublicDraft(targetGroupId, withOp)
            refreshRecoverableDrafts(targetGroupId)
            if (failure instanceof AnnotationConflictError && failure.current) {
              if (isCurrent()) {
                setSaveState('conflict')
                setSaveError('')
                setConflict({
                  current: failure.current,
                  draftBody: withOp.body,
                  draftTags: [...withOp.tags],
                  draftColor: withOp.color,
                  draftPrivate: withOp.private,
                })
              }
            } else if (isCurrent()) {
              setSaveState('error')
              setSaveError(messageOf(failure))
            }
          }
        })

      saveChainRef.current = task
      return task
    },
    [applyRecordMutationToList, refreshRecoverableDrafts],
  )

  const flushActiveDraft = useCallback(() => {
    clearTimeout(debounceTimerRef.current)
    const current = activeDraftRef.current
    if (current && current.dirty) {
      return performSaveDraft(current)
    }
    return Promise.resolve()
  }, [performSaveDraft])

  const updateDraftFields = useCallback(
    (patch: Partial<Pick<NoteDraft, 'body' | 'color' | 'private' | 'tags'>>, immediate = false) => {
      const current = activeDraftRef.current
      if (!current) return
      const next: NoteDraft = {
        ...current,
        ...patch,
        dirty: true,
        pendingOpId: makeOpId(),
        updatedAt: Date.now(),
      }
      activeDraftRef.current = next
      setActiveDraft(next)
      draftsMapRef.current.set(next.key, next)
      // Immediately purges localStorage if switched to private!
      syncPublicDraft(groupRef.current.id, next)
      refreshRecoverableDrafts(groupRef.current.id)
      setSaveState('draft')
      setSaveError('')
      setConflict(null)

      clearTimeout(debounceTimerRef.current)
      if (composingRef.current) return
      const saveable = next.annotationId !== null || next.target !== null || next.body.trim().length > 0
      if (!saveable) return
      if (immediate) {
        void performSaveDraft(next)
      } else {
        debounceTimerRef.current = setTimeout(() => {
          const latest = activeDraftRef.current
          if (latest && latest.key === next.key && latest.dirty && !composingRef.current) {
            void performSaveDraft(latest)
          }
        }, 500)
      }
    },
    [performSaveDraft, refreshRecoverableDrafts],
  )

  const openNewNoteComposer = useCallback(
    (target: NoteTarget | null, forcePrivate?: boolean, targets?: NoteTarget[]) => {
      void flushActiveDraft()
      const key = targets?.length ? JSON.stringify(targets.map(targetDraftKey)) : targetDraftKey(target)
      const existingDraft = draftsMapRef.current.get(key)
      const preview = previewTarget(groupRef.current, target)
      const draft: NoteDraft = existingDraft
        ? existingDraft
        : {
            key,
            annotationId: null,
            baseRevision: 0,
            kind: 'note',
            body: '',
            color: DEFAULT_NOTE_MARK_COLOR,
            private: forcePrivate ?? scopeRef.current === 'private',
            tags: [],
            target,
            targets,
            excerpt: targets?.map(item => previewTarget(groupRef.current, item).excerpt).join('\n') ?? preview.excerpt,
            locationLabel: preview.locationLabel,
            dirty: false,
            pendingOpId: null,
            updatedAt: Date.now(),
          }
      activeDraftRef.current = draft
      setActiveDraft(draft)
      setActiveRecord(null)
      setPreviewMode(false)
      setTagInput('')
      setConflict(null)
      setSaveError('')
      setSaveState(draft.dirty ? 'draft' : 'idle')
      setConfirmDeleteId(null)
      setSubview('editor')
      requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }))
    },
    [flushActiveDraft],
  )

  const openRecordEditor = useCallback(
    (record: AnnotationRecord) => {
      void flushActiveDraft()
      const savedDraft = draftsMapRef.current.get(record.id)
      const draft: NoteDraft =
        savedDraft && savedDraft.dirty
          ? savedDraft
          : recordToDraft(record)
      activeDraftRef.current = draft
      setActiveDraft(draft)
      setActiveRecord(record)
      setPreviewMode(false)
      setTagInput('')
      setConflict(null)
      setSaveError('')
      setSaveState(draft.dirty ? 'draft' : 'saved')
      setConfirmDeleteId(null)
      setSubview('editor')
    },
    [flushActiveDraft],
  )

  const runQuickHighlight = useCallback(
    async (target: NoteTarget, opId: string, targets?: NoteTarget[], done?: (id: string) => void) => {
      const targetGroupId = groupRef.current.id
      if (target.kind !== 'reader' && target.kind !== 'source') {
        showToast('error', '当前选区无法直接划线，请改用“记笔记”。')
        done?.(opId)
        return
      }
      try {
        const res = await createAnnotationApi(targetGroupId, {
          opId,
          kind: 'highlight',
          color: DEFAULT_HIGHLIGHT_COLOR,
          target,
          targets,
        })
        if (groupRef.current.id !== targetGroupId) return
        applyRecordMutationToList(res.item, res.marks, targetGroupId)
        done?.(opId)
        if (res.deduplicated) {
          showToast('info', '该选区已有黄色划线')
        } else {
          showToast('info', '已保存黄色划线', '撤销', () => {
            void deleteAnnotationApi(targetGroupId, res.item.id, {
              revision: res.item.revision,
              opId: makeOpId(),
            })
              .then(del => {
                if (groupRef.current.id !== targetGroupId) return
                emitMarks(targetGroupId, del.marks)
                onChangedRef.current()
                setItems(prev => prev.filter(item => item.id !== res.item.id))
                showToast('info', '已撤销划线')
              })
              .catch(err => showToast('error', `撤销划线失败：${messageOf(err)}`))
          })
        }
      } catch (failure) {
        if (groupRef.current.id !== targetGroupId) return
        if (done) {
          setHighlightFailure('划线保存失败。' + messageOf(failure))
          return
        }
        showToast('error', `划线保存失败：${messageOf(failure)}`, '重试', () => {
          void runQuickHighlight(target, opId, targets)
        })
      }
    },
    [applyRecordMutationToList, emitMarks, showToast],
  )

  // Only the head of the reader queue is active. A failed write is retried
  // with the same operation ID, even if the server had persisted it already.
  useEffect(() => {
    if (!highlight || highlight.opId === highlightOp.current || highlightFailure) return
    highlightOp.current = highlight.opId
    void runQuickHighlight(highlight.target, highlight.opId, highlight.targets, onHighlightDone)
  }, [highlight, highlightFailure, onHighlightDone, runQuickHighlight])

  const openByIds = useCallback(
    async (ids: string[]) => {
      void flushActiveDraft()
      const cleanIds = Array.from(new Set(ids.filter(Boolean)))
      if (cleanIds.length === 0) {
        setSubview('list')
        return
      }
      const targetGroupId = groupRef.current.id
      hitsRequest.current?.abort()
      const controller = new AbortController()
      hitsRequest.current = controller
      setHitError('')
      setHitIds(cleanIds)
      try {
        // A mark or old receipt may refer to a note just moved to private or trash in another tab.
        const { items } = await fetchAnnotations(targetGroupId, {
          scope: 'normal', ids: cleanIds.length <= 64 ? cleanIds : undefined,
        }, controller.signal)
        if (controller.signal.aborted || groupRef.current.id !== targetGroupId) return
        const byId = new Map(items.map(item => [item.id, item]))
        const resolved = cleanIds.flatMap(id => {
          const item = byId.get(id)
          return item && !item.private && item.deletedAt === null ? [item] : []
        })
        setScope('normal')
        if (resolved.length === 0) {
          setHitItems([])
          setHitError('找不到对应记录，可能已移入回收站或已删除。')
          setSubview('hits')
          return
        }
        if (resolved.length === 1 && cleanIds.length === 1) {
          openRecordEditor(resolved[0])
          return
        }
        setHitItems(resolved)
        setSubview('hits')
      } catch (failure) {
        if (controller.signal.aborted || groupRef.current.id !== targetGroupId) return
        setHitError(messageOf(failure))
        setSubview('hits')
      }
    },
    [flushActiveDraft, openRecordEditor],
  )

  // Listen to intent.serial changes; execute each serial exactly once.
  useEffect(() => {
    if (!intent || intent.serial === lastSerialRef.current) return
    lastSerialRef.current = intent.serial

    if (intent.action === 'highlight') {
      if (intent.target) {
        void runQuickHighlight(intent.target, makeOpId(), intent.targets)
      }
      return
    }
    if (intent.action === 'list') {
      void flushActiveDraft()
      setHitIds([])
      setHitItems([])
      setScope('normal')
      setSubview('list')
      return
    }
    if (intent.action === 'note') {
      setScope('normal')
      openNewNoteComposer(intent.target ?? null, false, intent.targets)
      return
    }
    if (intent.action === 'open') {
      void openByIds(intent.ids || [])
    }
  }, [intent, flushActiveDraft, openByIds, openNewNoteComposer, runQuickHighlight])

  // Local filtering for instant responsiveness & private search privacy (query never enters URL!)
  const filteredItems = useMemo(() => {
    let list = items
    if (kindFilter !== 'all') list = list.filter(item => item.kind === kindFilter)
    if (bookFilter) {
      list = list.filter(
        item => anchorList(item).some(anchor => anchor.bookId === bookFilter || anchor.bookIds.includes(bookFilter)),
      )
    }
    if (chapterFilter) {
      list = list.filter(
        item => anchorList(item).some(({ target }) =>
          (target.kind === 'reader' || target.kind === 'block') && target.chapterId === chapterFilter),
      )
    }
    if (tagFilter) list = list.filter(item => item.tags.includes(tagFilter))
    if (colorFilter) list = list.filter(item => item.color.toLowerCase() === colorFilter.toLowerCase())
    if (statusFilter !== 'all') list = list.filter(item => anchorList(item).some(anchor => anchor.status === statusFilter))
    if (timeFilter !== 'all') {
      const day = 24 * 60 * 60 * 1000
      const cutoff =
        Date.now() - (timeFilter === 'today' ? day : timeFilter === '7d' ? 7 * day : 30 * day)
      list = list.filter(item => item.updatedAt >= cutoff || item.createdAt >= cutoff)
    }
    if (searchText.trim()) {
      const needle = searchText.trim().toLowerCase()
      list = list.filter(item => {
        if (item.body.toLowerCase().includes(needle)) return true
        if (anchorList(item).some(a => a.excerpt.toLowerCase().includes(needle) || a.locationLabel.toLowerCase().includes(needle))) return true
        if (item.tags.some(t => t.toLowerCase().includes(needle))) return true
        return false
      })
    }
    return list
  }, [items, kindFilter, bookFilter, chapterFilter, tagFilter, colorFilter, statusFilter, timeFilter, searchText])

  const activeFilterCount = useMemo(() => {
    let count = 0
    if (bookFilter) count++
    if (chapterFilter) count++
    if (tagFilter) count++
    if (colorFilter) count++
    if (timeFilter !== 'all') count++
    if (statusFilter !== 'all') count++
    return count
  }, [bookFilter, chapterFilter, tagFilter, colorFilter, timeFilter, statusFilter])

  // Related notes sharing the same anchor block when viewing a highlight
  const relatedNotesForHighlight = useMemo(() => {
    if (!activeRecord || activeRecord.kind !== 'highlight' || !activeRecord.anchor) return []
    const t = activeRecord.anchor.target
    return items.filter(item => {
      if (item.kind !== 'note' || !item.anchor) return false
      const ot = item.anchor.target
      if (t.kind === 'reader' && (ot.kind === 'reader' || ot.kind === 'block')) {
        return ot.chapterId === t.chapterId && ot.blockId === t.blockId
      }
      if (t.kind === 'source' && ot.kind === 'source') {
        return ot.sourceId === t.sourceId && ot.block === t.block
      }
      return false
    })
  }, [activeRecord, items])

  async function handleDeleteHighlight(record: AnnotationRecord) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await deleteAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        opId: makeOpId(),
      })
      emitMarks(targetGroupId, res.marks)
      onChangedRef.current()
      setItems(prev => prev.filter(item => item.id !== record.id))
      setHitItems(prev => prev.filter(item => item.id !== record.id))
      if (activeRecordRef.current?.id === record.id) {
        setActiveDraft(null)
        setActiveRecord(null)
        setSubview(hitItems.length > 1 ? 'hits' : 'list')
      }
      const undoTarget = record.anchor?.status === 'verified' ? record.anchor.target : null
      showToast(
        'info',
        '已移除划线（关联笔记已保留）',
        undoTarget ? '撤销' : undefined,
        undoTarget
          ? () => {
              void createAnnotationApi(targetGroupId, {
                opId: makeOpId(),
                kind: 'highlight',
                color: record.color,
                private: record.private,
                tags: record.tags,
                target: undoTarget,
                targets: record.anchors?.map(anchor => anchor.target),
              })
                .then(recreated => {
                  applyRecordMutationToList(recreated.item, recreated.marks, targetGroupId)
                  showToast('info', '已恢复划线')
                })
                .catch(err => showToast('error', `恢复划线失败：${messageOf(err)}`))
            }
          : undefined,
      )
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleTrashNote(record: AnnotationRecord) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await trashAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        opId: makeOpId(),
      })
      removePublicDraft(targetGroupId, record.id)
      draftsMapRef.current.delete(record.id)
      refreshRecoverableDrafts(targetGroupId)
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      setHitItems(prev => prev.filter(item => item.id !== record.id))
      if (activeRecordRef.current?.id === record.id) {
        setActiveDraft(null)
        setActiveRecord(null)
        setSubview('list')
      }
      showToast('info', '已移入回收站', '撤销', () => {
        void restoreAnnotationApi(targetGroupId, res.item.id, {
          revision: res.item.revision,
          opId: makeOpId(),
        })
          .then(restored => {
            applyRecordMutationToList(restored.item, restored.marks, targetGroupId)
            showToast('info', '已从回收站还原')
          })
          .catch(err => showToast('error', `还原失败：${messageOf(err)}`))
      })
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleRestoreNote(record: AnnotationRecord) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await restoreAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        opId: makeOpId(),
      })
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      const staleMsg =
        res.item.anchor?.status === 'stale' ? '已还原（原文已变化，已标记为待重新定位）' : '已还原笔记'
      showToast('info', staleMsg)
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handlePermanentDelete(record: AnnotationRecord) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await deleteAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        opId: makeOpId(),
      })
      emitMarks(targetGroupId, res.marks)
      onChangedRef.current()
      setItems(prev => prev.filter(item => item.id !== record.id))
      setConfirmDeleteId(null)
      showToast('info', '已永久删除该笔记')
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleEmptyTrash() {
    const targetGroupId = group.id
    const trashScope = scope === 'private_trash' ? 'private_trash' : 'trash'
    setActionBusy(true)
    try {
      const res = await emptyTrashApi(targetGroupId, { scope: trashScope, opId: makeOpId() })
      emitMarks(targetGroupId, res.marks)
      onChangedRef.current()
      setItems([])
      setConfirmEmptyTrash(false)
      showToast('info', `已清空回收站（${res.deletedCount} 条）`)
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleDetach(record: AnnotationRecord) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await detachAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        opId: makeOpId(),
      })
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      if (activeRecordRef.current?.id === record.id) {
        setActiveRecord(res.item)
        setActiveDraft(prev =>
          prev
            ? {
                ...prev,
                baseRevision: res.item.revision,
                locationLabel: res.item.anchor?.locationLabel || prev.locationLabel,
              }
            : null,
        )
      }
      showToast('info', '已解除出处关联，原始摘录已保留')
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleReattachSubmit(target: NoteTarget) {
    const record = activeRecordRef.current
    if (!record) return
    const targetGroupId = group.id
    setActionBusy(true)
    setReattachError('')
    try {
      const res = await reattachAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        target,
        opId: makeOpId(),
      })
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      setActiveRecord(res.item)
      setActiveDraft(recordToDraft(res.item))
      setSubview('editor')
      showToast('info', '已重新关联到新出处')
    } catch (failure) {
      setReattachError(messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleQuickColorChange(record: AnnotationRecord, color: string) {
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await updateAnnotationApi(targetGroupId, record.id, {
        revision: record.revision,
        color,
        opId: makeOpId(),
      })
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      if (activeRecordRef.current?.id === record.id) {
        setActiveRecord(res.item)
        setActiveDraft(prev =>
          prev ? { ...prev, color: res.item.color, baseRevision: res.item.revision } : null,
        )
      }
    } catch (failure) {
      showToast('error', messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  // Conflict actions
  async function handleConflictSaveCopy() {
    if (!conflict || !activeDraft) return
    const targetGroupId = group.id
    setActionBusy(true)
    try {
      const res = await createAnnotationApi(targetGroupId, {
        opId: makeOpId(),
        kind: 'note',
        body: conflict.draftBody,
        color: conflict.draftColor,
        private: conflict.draftPrivate,
        tags: conflict.draftTags,
        target: activeRecord?.anchor?.status === 'verified' ? activeRecord.anchor.target : null,
      })
      removePublicDraft(targetGroupId, activeDraft.key)
      draftsMapRef.current.delete(activeDraft.key)
      refreshRecoverableDrafts(targetGroupId)
      applyRecordMutationToList(conflict.current, res.marks, targetGroupId)
      applyRecordMutationToList(res.item, res.marks, targetGroupId)
      const next = recordToDraft(res.item)
      activeDraftRef.current = next
      setActiveDraft(next)
      setActiveRecord(res.item)
      setConflict(null)
      setSaveState('saved')
      showToast('info', '已将本地草稿另存为新笔记，原版本未受影响')
    } catch (failure) {
      setSaveError(messageOf(failure))
    } finally {
      setActionBusy(false)
    }
  }

  function handleConflictReload() {
    if (!conflict || !activeDraft) return
    removePublicDraft(group.id, activeDraft.key)
    draftsMapRef.current.delete(activeDraft.key)
    refreshRecoverableDrafts(group.id)
    const fresh = recordToDraft(conflict.current)
    activeDraftRef.current = fresh
    setActiveDraft(fresh)
    setActiveRecord(conflict.current)
    setItems(prev => prev.map(item => (item.id === conflict.current.id ? conflict.current : item)))
    setConflict(null)
    setSaveState('saved')
    setSaveError('')
    showToast('info', '已载入服务端最新版本')
  }

  function handleConflictOverwrite() {
    if (!conflict || !activeDraft) return
    const merged: NoteDraft = {
      ...activeDraft,
      baseRevision: conflict.current.revision,
      dirty: true,
      pendingOpId: makeOpId(),
    }
    activeDraftRef.current = merged
    setActiveDraft(merged)
    setConflict(null)
    void performSaveDraft(merged, true)
  }

  function addTagFromInput(raw: string) {
    if (!activeDraft) return
    const cleaned = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim()
    if (!cleaned) return
    const bounded = safeSliceText(cleaned, 40)
    if (activeDraft.tags.includes(bounded)) {
      setTagInput('')
      return
    }
    updateDraftFields({ tags: [...activeDraft.tags, bounded] })
    setTagInput('')
  }

  function toggleSelectedId(id: string) {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
  }

  const currentExportFilters: Omit<AnnotationListFilter, 'scope' | 'ids'> = {
    kind: kindFilter,
    ...(bookFilter ? { bookId: bookFilter } : {}),
    ...(chapterFilter ? { chapterId: chapterFilter } : {}),
    ...(tagFilter ? { tag: tagFilter } : {}),
    ...(colorFilter ? { color: colorFilter } : {}),
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(timeFilter !== 'all' ? { timeRange: timeFilter } : {}),
    ...(searchText.trim() ? { q: searchText.trim() } : {}),
    sort,
  }

  const isPrivateArea = scope === 'private' || scope === 'private_trash'
  const isTrashView = scope === 'trash' || scope === 'private_trash'

  const tagSuggestions = useMemo(() => {
    if (!activeDraft) return []
    const needle = tagInput.trim().toLowerCase()
    // When editing a non-private note, only suggest tags from normal scope (never private/trash tags!).
    if (!activeDraft.private && scope !== 'normal') return []
    return availableTags
      .filter(tag => !activeDraft.tags.includes(tag) && (!needle || tag.toLowerCase().includes(needle)))
      .slice(0, 8)
  }, [activeDraft, availableTags, scope, tagInput])

  function renderRecordCard(record: AnnotationRecord, inHitsView = false) {
    const visitTarget = visitTargetOf(group, record)
    const statusText = record.anchor ? statusBadgeText(record.anchor.status) : ''
    const isChecked = selectedIds.includes(record.id)

    return (
      <li key={record.id} className="ann-card">
        <div className="ann-card-head">
          {selectMode && !isTrashView && !inHitsView && (
            <input
              type="checkbox"
              aria-label={`勾选${record.kind === 'highlight' ? '划线' : '笔记'}`}
              checked={isChecked}
              onChange={() => toggleSelectedId(record.id)}
            />
          )}
          <span
            className="ann-dot"
            style={{ backgroundColor: record.color }}
            title={colorLabelOf(record.color)}
          />
          <span className="ann-badge">
            {record.kind === 'highlight' ? <Highlighter size={11} /> : <StickyNote size={11} />}
            {record.kind === 'highlight' ? '划线' : '笔记'}
          </span>
          {record.private && (
            <span className="ann-badge ann-badge-private">
              <Lock size={10} />
              私密
            </span>
          )}
          {statusText && <span className="ann-badge ann-badge-warn">{statusText}</span>}
          <span className="ann-card-head-right">{formatDate(record.updatedAt)}</span>
        </div>

        {record.anchor && (
          <>
            <div className="ann-location">{record.anchor.locationLabel}</div>
            {record.anchor.excerpt && (
              <blockquote className="ann-excerpt" style={{ borderLeftColor: record.color }}>
                {safeSliceText(record.anchor.excerpt, 180)}
              </blockquote>
            )}
          </>
        )}

        {record.body.trim() && <div className="ann-body-preview">{record.body}</div>}

        {record.tags.length > 0 && (
          <div className="ann-tags">
            {record.tags.map(tag => (
              <button
                key={tag}
                type="button"
                className="ann-tag"
                onClick={() => {
                  setTagFilter(curr => (curr === tag ? '' : tag))
                  if (subview !== 'list') setSubview('list')
                }}
              >
                #{tag}
              </button>
            ))}
          </div>
        )}

        {inHitsView && record.kind === 'highlight' && (
          <div className="ann-color-row" role="group" aria-label="调整划线颜色">
            {ANNOTATION_COLORS.map(opt => (
              <button
                key={opt.id}
                type="button"
                className="ann-swatch"
                style={{ backgroundColor: opt.css }}
                aria-label={`改为${opt.label}`}
                aria-pressed={record.color.toLowerCase() === opt.css}
                disabled={actionBusy}
                onClick={() => void handleQuickColorChange(record, opt.css)}
              >
                {record.color.toLowerCase() === opt.css && <Check size={12} />}
              </button>
            ))}
          </div>
        )}

        <div className="ann-card-actions">
          {visitTarget && (
            <button
              type="button"
              className="ann-btn"
              onClick={() => onVisit(visitTarget)}
            >
              <ArrowUpRight size={13} />
              查看出处
            </button>
          )}
          {!isTrashView ? (
            <>
              <button type="button" className="ann-btn" onClick={() => openRecordEditor(record)}>
                <Edit3 size={13} />
                {record.kind === 'highlight' ? '详情' : '编辑'}
              </button>
              {record.kind === 'highlight' && record.anchor?.status === 'verified' && (
                <button
                  type="button"
                  className="ann-btn"
                  onClick={() => openNewNoteComposer(record.anchor!.target, record.private)}
                >
                  <Plus size={13} />
                  记笔记
                </button>
              )}
              {record.kind === 'highlight' && (
                <button
                  type="button"
                  className="ann-btn"
                  disabled={actionBusy}
                  onClick={() => void handleDeleteHighlight(record)}
                >
                  <Trash2 size={13} />
                  移除划线
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="ann-btn ann-btn-outline"
                disabled={actionBusy}
                onClick={() => void handleRestoreNote(record)}
              >
                <RotateCcw size={13} />
                还原
              </button>
              <button
                type="button"
                className="ann-btn ann-btn-danger"
                disabled={actionBusy}
                onClick={() => setConfirmDeleteId(curr => (curr === record.id ? null : record.id))}
              >
                <Trash2 size={13} />
                永久删除
              </button>
            </>
          )}
        </div>

        {confirmDeleteId === record.id && (
          <div className="ann-confirm-inline" role="alert">
            <span>将永久删除这条笔记且无法恢复，确认继续吗？</span>
            <div className="ann-controls-row">
              <button type="button" className="ann-btn ann-btn-outline" onClick={() => setConfirmDeleteId(null)}>
                取消
              </button>
              <button
                type="button"
                className="ann-btn ann-btn-danger"
                disabled={actionBusy}
                onClick={() => void handlePermanentDelete(record)}
              >
                确认永久删除
              </button>
            </div>
          </div>
        )}
      </li>
    )
  }

  const toastNode = highlight && highlightFailure ? (
    <div className="ann-toast-wrap">
      <div className="ann-toast ann-toast-error" role="alert">
        <span>{highlightFailure}</span>
        <button type="button" className="ann-btn ann-btn-outline" onClick={() => {
          highlightOp.current = undefined
          setHighlightFailure('')
        }}>重试</button>
        <button type="button" className="ann-btn ann-btn-outline" onClick={() => {
          onHighlightDone?.(highlight.opId)
          setHighlightFailure('')
        }}>跳过这条</button>
      </div>
    </div>
  ) : toast ? (
    <div className="ann-toast-wrap">
      <div
        className={`ann-toast${toast.kind === 'error' ? ' ann-toast-error' : ''}`}
        role={toast.kind === 'error' ? 'alert' : 'status'}
        aria-live={toast.kind === 'error' ? 'assertive' : 'polite'}
      >
        <span>{toast.text}</span>
        {toast.actionLabel && toast.onAction && (
          <button
            type="button"
            className="ann-btn ann-btn-outline"
            onClick={() => {
              const fn = toast.onAction
              setToast(null)
              fn?.()
            }}
          >
            {toast.actionLabel}
          </button>
        )}
        <button
          type="button"
          className="ann-icon-btn"
          aria-label="关闭提示"
          onClick={() => setToast(null)}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  ) : null

  return (
    <>
      <aside
        className={`ann-panel${visible ? '' : ' ann-hidden'}`}
        hidden={!visible}
        aria-label="笔记与划线面板"
        onKeyDown={event => {
          if (composingRef.current || event.nativeEvent.isComposing) {
            event.stopPropagation()
          }
        }}
      >
        <header className="ann-header">
          <div className="ann-header-title">
            <BookMarked size={16} />
            <h2 ref={titleRef} tabIndex={-1}>笔记与划线</h2>
          </div>
          <div className="ann-header-actions">
            <button
              type="button"
              className="ann-btn ann-btn-outline"
              onClick={() => {
                if (scope === 'trash') setScope('normal')
                else if (scope === 'private_trash') setScope('private')
                openNewNoteComposer(null, scope === 'private' || scope === 'private_trash')
              }}
              title="新建独立笔记"
            >
              <Plus size={14} />
              <span>新建</span>
            </button>
            {!isTrashView && (
              <button
                type="button"
                className="ann-icon-btn"
                aria-label="导出笔记"
                title="导出笔记"
                onClick={() => {
                  void flushActiveDraft()
                  setSubview('export')
                }}
              >
                <Download size={15} />
              </button>
            )}
            <button
              type="button"
              className="ann-icon-btn"
              aria-label="关闭笔记面板"
              onClick={() => {
                void flushActiveDraft()
                onClose()
              }}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="ann-tabs" role="tablist" aria-label="笔记区域切换">
          <button
            type="button"
            role="tab"
            className="ann-tab"
            aria-selected={scope === 'normal'}
            onClick={() => {
              void flushActiveDraft()
              setScope('normal')
              setSubview('list')
            }}
          >
            <StickyNote size={13} />
            <span>笔记</span>
          </button>
          <button
            type="button"
            role="tab"
            className="ann-tab"
            aria-selected={isPrivateArea}
            onClick={() => {
              void flushActiveDraft()
              setScope('private')
              setSubview('list')
            }}
          >
            <Lock size={13} />
            <span>私密</span>
          </button>
          <button
            type="button"
            role="tab"
            className="ann-tab"
            aria-selected={scope === 'trash'}
            onClick={() => {
              void flushActiveDraft()
              setScope('trash')
              setSubview('list')
            }}
          >
            <Trash2 size={13} />
            <span>回收站</span>
          </button>
        </div>

        {subview === 'export' && (
          <ExportPanel
            groupId={group.id}
            scope={scope}
            filteredCount={filteredItems.length}
            selectedIds={selectedIds}
            filters={currentExportFilters}
            onBack={() => setSubview('list')}
            onExported={msg => {
              showToast('info', msg)
              setSubview('list')
            }}
          />
        )}

        {subview === 'reattach' && activeRecord && (
          <ReattachPanel
            group={group}
            record={activeRecord}
            busy={actionBusy}
            error={reattachError}
            onBack={() => {
              setReattachError('')
              setSubview('editor')
            }}
            onSubmit={target => void handleReattachSubmit(target)}
          />
        )}

        {subview === 'hits' && (
          <div className="ann-body" aria-label="命中标记列表">
            <div className="ann-editor-bar">
              <button
                type="button"
                className="ann-btn"
                onClick={() => {
                  setHitIds([])
                  setHitItems([])
                  setSubview('list')
                }}
              >
                <ArrowLeft size={14} />
                返回全部
              </button>
              <strong>此处记录（{hitItems.length || hitIds.length}）</strong>
            </div>

            {hitError && (
              <div className="ann-banner ann-banner-warn" role="alert">
                <span>{hitError}</span>
              </div>
            )}

            {hitItems.length > 0 && (
              <ul className="ann-list">{hitItems.map(item => renderRecordCard(item, true))}</ul>
            )}
          </div>
        )}

        {subview === 'editor' && activeDraft && (
          <div className="ann-body" aria-label={activeDraft.kind === 'highlight' ? '划线详情' : '笔记编辑'}>
            <div className="ann-editor-bar">
              <button
                type="button"
                className="ann-btn"
                onClick={() => {
                  void flushActiveDraft()
                  setSubview(hitItems.length > 1 ? 'hits' : 'list')
                }}
              >
                <ArrowLeft size={14} />
                {hitItems.length > 1 ? '返回命中' : '返回列表'}
              </button>
              <div className="ann-chip-group">
                <span
                  className={`ann-status-pill${saveState === 'saved' ? ' ann-status-saved' : ''}${saveState === 'error' || saveState === 'conflict' ? ' ann-status-error' : ''}`}
                  role="status"
                >
                  {saveState === 'draft'
                    ? '草稿'
                    : saveState === 'saving'
                      ? '保存中…'
                      : saveState === 'saved'
                        ? '已保存'
                        : saveState === 'error'
                          ? '保存失败'
                          : saveState === 'conflict'
                            ? '版本冲突'
                            : '待输入'}
                </span>
                {activeDraft.kind === 'note' &&
                  (activeDraft.dirty ||
                    saveState === 'error' ||
                    (activeDraft.annotationId === null && activeDraft.target !== null)) && (
                  <button
                    type="button"
                    className="ann-btn ann-btn-solid"
                    disabled={saveState === 'saving'}
                    onClick={() => void performSaveDraft(activeDraft, true)}
                  >
                    {saveState === 'error' ? '重试保存' : '立即保存'}
                  </button>
                )}
              </div>
            </div>

            {conflict && (
              <ConflictPanel
                conflict={conflict}
                busy={actionBusy || saveState === 'saving'}
                onSaveCopy={() => void handleConflictSaveCopy()}
                onReload={handleConflictReload}
                onOverwrite={handleConflictOverwrite}
              />
            )}

            {saveState === 'error' && saveError && (
              <div className="ann-banner ann-banner-warn" role="alert">
                <div className="ann-banner-row">
                  <span>{saveError}</span>
                  <button
                    type="button"
                    className="ann-btn ann-btn-outline"
                    onClick={() => void performSaveDraft(activeDraft, true)}
                  >
                    重试
                  </button>
                </div>
                <span className="subtle">
                  {activeDraft.private
                    ? '你的私密草稿保留在当前会话内存中，可修改后重试。'
                    : '你的草稿已安全暂存在本机，切换面板不会丢失。'}
                </span>
              </div>
            )}

            {/* Anchor / Excerpt block */}
            <div className="ann-section">
              <div className="ann-banner-row">
                <span className="ann-location">{activeDraft.locationLabel}</span>
                {activeRecord?.anchor && activeRecord.anchor.status !== 'verified' && (
                  <span className="ann-badge ann-badge-warn">
                    {statusBadgeText(activeRecord.anchor.status)}
                  </span>
                )}
              </div>
              {activeDraft.excerpt && (
                <blockquote className="ann-excerpt" style={{ borderLeftColor: activeDraft.color }}>
                  {activeDraft.excerpt}
                </blockquote>
              )}
              <div className="ann-chip-group">
                {activeRecord && !activeRecord.private && !activeDraft.private && !activeRecord.deletedAt && onAttach && (
                  <button type="button" className="ann-btn ann-btn-outline" disabled={activeDraft.dirty}
                    onClick={() => onAttach(activeRecord.id)}>附加到对话</button>
                )}
                {activeRecord?.anchors?.slice(1).map((anchor, index) => anchor.status === 'verified' && (
                  <button type="button" className="ann-btn" key={index} onClick={() => onVisit(anchor.target)}>
                    出处 {index + 2}{anchor.atEnd ? ' · 段尾' : ''}
                  </button>
                ))}
                {activeRecord && visitTargetOf(group, activeRecord) && (
                  <button
                    type="button"
                    className="ann-btn ann-btn-outline"
                    onClick={() => {
                      const dest = visitTargetOf(group, activeRecord)
                      if (dest) onVisit(dest)
                    }}
                  >
                    <ArrowUpRight size={13} />
                    查看出处{activeRecord.anchor?.atEnd ? ' · 段尾' : ''}
                  </button>
                )}
                {!activeRecord && activeDraft.target && (
                  <button
                    type="button"
                    className="ann-btn ann-btn-outline"
                    onClick={() => onVisit(activeDraft.target!)}
                  >
                    <ArrowUpRight size={13} />
                    查看出处
                  </button>
                )}
                {activeRecord?.anchor && activeRecord.anchor.status !== 'detached' && (
                  <button
                    type="button"
                    className="ann-btn"
                    disabled={actionBusy}
                    onClick={() => void handleDetach(activeRecord)}
                  >
                    <Unlink size={13} />
                    解除关联
                  </button>
                )}
                {activeRecord &&
                  (!activeRecord.anchor || activeRecord.anchor.status !== 'verified') && (
                    <button
                      type="button"
                      className="ann-btn ann-btn-outline"
                      disabled={actionBusy}
                      onClick={() => {
                        setReattachError('')
                        setSubview('reattach')
                      }}
                    >
                      <Link2 size={13} />
                      {activeRecord.anchor ? '重新关联' : '关联到正文'}
                    </button>
                  )}
              </div>
            </div>

            {/* Color selector */}
            <div className="ann-section">
              <span className="ann-field-label">标记颜色</span>
              <div className="ann-color-row" role="group" aria-label="选择标注颜色">
                {ANNOTATION_COLORS.map(opt => (
                  <button
                    key={opt.id}
                    type="button"
                    className="ann-swatch"
                    style={{ backgroundColor: opt.css }}
                    aria-label={opt.label}
                    title={opt.label}
                    aria-pressed={activeDraft.color.toLowerCase() === opt.css}
                    onClick={() => updateDraftFields({ color: opt.css }, activeDraft.kind === 'highlight')}
                  >
                    {activeDraft.color.toLowerCase() === opt.css && <Check size={12} />}
                  </button>
                ))}
                <span className="subtle">{colorLabelOf(activeDraft.color)}</span>
              </div>
            </div>

            {/* Highlight detail mode vs Note editor mode */}
            {activeDraft.kind === 'highlight' && activeRecord ? (
              <>
                <div className="ann-section">
                  <div className="ann-banner-row">
                    <h3>关联笔记</h3>
                    {activeRecord.anchor?.status === 'verified' && (
                      <button
                        type="button"
                        className="ann-btn ann-btn-solid"
                        onClick={() => openNewNoteComposer(activeRecord.anchor!.target, activeRecord.private)}
                      >
                        <Plus size={13} />
                        在此处写笔记
                      </button>
                    )}
                  </div>
                  {relatedNotesForHighlight.length > 0 ? (
                    <ul className="ann-list">
                      {relatedNotesForHighlight.map(note => renderRecordCard(note))}
                    </ul>
                  ) : (
                    <p className="subtle">此段尚无关联笔记，可随时点击上方按钮补充想法。</p>
                  )}
                </div>

                <div className="ann-section">
                  <button
                    type="button"
                    className="ann-btn ann-btn-danger"
                    disabled={actionBusy}
                    onClick={() => void handleDeleteHighlight(activeRecord)}
                  >
                    <Trash2 size={13} />
                    移除此划线（保留关联笔记）
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="ann-section">
                  <div className="ann-banner-row">
                    <span className="ann-field-label">笔记正文（支持基础 Markdown）</span>
                    <div className="ann-subtabs" role="group" aria-label="编辑与预览切换">
                      <button
                        type="button"
                        aria-pressed={!previewMode}
                        onClick={() => setPreviewMode(false)}
                      >
                        <Edit3 size={11} style={{ marginRight: 3 }} />
                        编辑
                      </button>
                      <button
                        type="button"
                        aria-pressed={previewMode}
                        onClick={() => setPreviewMode(true)}
                      >
                        <Eye size={11} style={{ marginRight: 3 }} />
                        预览
                      </button>
                    </div>
                  </div>
                  {visible && activeRecord?.artifactIds?.map(id =>
                    <SavedArtifact key={id} groupId={group.id} id={id} onVisit={onVisit} onSource={onSource} />)}
                  {previewMode ? (
                    <div className="ann-preview-box">
                      {activeDraft.body.trim() ? (
                        <Markdown content={activeDraft.body} />
                      ) : (
                        <p className="subtle">暂无内容可预览。</p>
                      )}
                    </div>
                  ) : (
                    <textarea
                      ref={textareaRef}
                      className="ann-textarea"
                      aria-label="笔记正文"
                      placeholder="写下你的理解、疑问或对比判断…"
                      value={activeDraft.body}
                      onCompositionStart={() => {
                        composingRef.current = true
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false
                        const cur = activeDraftRef.current
                        if (cur && cur.dirty) {
                          clearTimeout(debounceTimerRef.current)
                          debounceTimerRef.current = setTimeout(() => void performSaveDraft(cur), 500)
                        }
                      }}
                      onChange={event => updateDraftFields({ body: event.target.value })}
                      onKeyDown={event => {
                        if (composingRef.current || event.nativeEvent.isComposing) return
                        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                          event.preventDefault()
                          void performSaveDraft(activeDraft, true)
                        }
                      }}
                    />
                  )}
                </div>

                {/* Tags editor */}
                <div className="ann-section">
                  <span className="ann-field-label">
                    <Tag size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                    标签
                  </span>
                  {activeDraft.tags.length > 0 && (
                    <div className="ann-tags">
                      {activeDraft.tags.map(tag => (
                        <span key={tag} className="ann-tag">
                          #{tag}
                          <button
                            type="button"
                            aria-label={`移除标签 ${tag}`}
                            onClick={() =>
                              updateDraftFields({ tags: activeDraft.tags.filter(t => t !== tag) })
                            }
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="ann-tag-input-row">
                    <input
                      type="text"
                      aria-label="添加标签"
                      placeholder="输入标签后按回车添加"
                      value={tagInput}
                      onCompositionStart={() => {
                        composingRef.current = true
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false
                      }}
                      onChange={event => setTagInput(event.target.value)}
                      onKeyDown={event => {
                        if (composingRef.current || event.nativeEvent.isComposing) return
                        if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
                          event.preventDefault()
                          addTagFromInput(tagInput)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ann-btn ann-btn-outline"
                      disabled={!tagInput.trim()}
                      onClick={() => addTagFromInput(tagInput)}
                    >
                      添加
                    </button>
                  </div>
                  {tagSuggestions.length > 0 && (
                    <div className="ann-suggestions" aria-label="已有标签建议">
                      {tagSuggestions.map(tag => (
                        <button
                          key={tag}
                          type="button"
                          className="ann-chip"
                          onClick={() => addTagFromInput(tag)}
                        >
                          +{tag}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Privacy toggle */}
                <div className="ann-section">
                  <label className="ann-check">
                    <input
                      type="checkbox"
                      checked={activeDraft.private}
                      onChange={event => updateDraftFields({ private: event.target.checked })}
                    />
                    <span>设为私密笔记</span>
                  </label>
                  <span className="subtle">
                    私密笔记仅在“私密”标签页可见，不进入普通检索、标签补全、正文高亮与默认导出，草稿也不写入浏览器本地存储。
                  </span>
                </div>

                {/* Delete to trash */}
                {activeRecord && (
                  <div className="ann-controls-row">
                    <button
                      type="button"
                      className="ann-btn ann-btn-danger"
                      disabled={actionBusy}
                      onClick={() => void handleTrashNote(activeRecord)}
                    >
                      <Trash2 size={13} />
                      移入回收站
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {subview === 'list' && (
          <div className="ann-body">
            {isPrivateArea && (
              <div className="ann-banner">
                <div className="ann-banner-row">
                  <strong>
                    <Lock size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                    私密笔记区
                  </strong>
                  <div className="ann-subtabs" role="group" aria-label="私密区视图">
                    <button
                      type="button"
                      aria-pressed={scope === 'private'}
                      onClick={() => setScope('private')}
                    >
                      私密记录
                    </button>
                    <button
                      type="button"
                      aria-pressed={scope === 'private_trash'}
                      onClick={() => setScope('private_trash')}
                    >
                      私密回收站
                    </button>
                  </div>
                </div>
                <span>此处内容不出现在普通检索、公开标签和默认导出中。</span>
              </div>
            )}

            {isTrashView && (
              <div className="ann-banner">
                <div className="ann-banner-row">
                  <span>{scope === 'private_trash' ? '私密回收站' : '普通回收站'}（{items.length} 条）</span>
                  {items.length > 0 && (
                    <button
                      type="button"
                      className="ann-btn ann-btn-danger"
                      disabled={actionBusy}
                      onClick={() => setConfirmEmptyTrash(v => !v)}
                    >
                      清空回收站
                    </button>
                  )}
                </div>
                {confirmEmptyTrash && (
                  <div className="ann-confirm-inline" role="alert">
                    <span>将永久删除当前回收站中的 {items.length} 条笔记，无法恢复，确认清空吗？</span>
                    <div className="ann-controls-row">
                      <button
                        type="button"
                        className="ann-btn ann-btn-outline"
                        onClick={() => setConfirmEmptyTrash(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="ann-btn ann-btn-danger"
                        disabled={actionBusy}
                        onClick={() => void handleEmptyTrash()}
                      >
                        确认永久清空
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {scope === 'normal' && recoverableDrafts.length > 0 && (
              <div className="ann-banner ann-banner-warn">
                <div className="ann-banner-row">
                  <span>有 {recoverableDrafts.length} 条未保存草稿</span>
                  <div className="ann-chip-group">
                    <button
                      type="button"
                      className="ann-btn ann-btn-outline"
                      onClick={() => {
                        const first = recoverableDrafts[0]
                        const matching = first.annotationId
                          ? items.find(i => i.id === first.annotationId) || null
                          : null
                        activeDraftRef.current = first
                        setActiveDraft(first)
                        setActiveRecord(matching)
                        setSaveState('draft')
                        setSubview('editor')
                      }}
                    >
                      继续编辑
                    </button>
                    <button
                      type="button"
                      className="ann-btn"
                      onClick={() => {
                        for (const d of recoverableDrafts) {
                          removePublicDraft(group.id, d.key)
                          draftsMapRef.current.delete(d.key)
                        }
                        setRecoverableDrafts([])
                      }}
                    >
                      丢弃
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Scoped search box (filters locally; never leaks private terms into URL!) */}
            <div className="ann-search-row">
              <Search size={14} color="var(--muted)" />
              <input
                type="search"
                aria-label="在当前区域搜索笔记"
                placeholder={
                  isPrivateArea
                    ? '在私密区搜索正文、摘录或标签…'
                    : isTrashView
                      ? '在回收站中搜索…'
                      : '筛选笔记、摘录或标签…'
                }
                value={searchText}
                onChange={event => setSearchText(event.target.value)}
              />
              {searchText && (
                <button
                  type="button"
                  className="ann-icon-btn"
                  aria-label="清除搜索"
                  onClick={() => setSearchText('')}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            {/* Kind chips + Sort + Filter drawer toggle + Select mode */}
            <div className="ann-controls-row">
              {!isTrashView ? (
                <div className="ann-chip-group" role="group" aria-label="按类型筛选">
                  {(['all', 'note', 'highlight'] as const).map(k => (
                    <button
                      key={k}
                      type="button"
                      className="ann-chip"
                      aria-pressed={kindFilter === k}
                      onClick={() => setKindFilter(k)}
                    >
                      {k === 'all' ? '全部' : k === 'note' ? '笔记' : '划线'}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="subtle">仅回收站条目</span>
              )}

              <div className="ann-chip-group">
                <select
                  className="ann-select"
                  aria-label="排序方式"
                  value={sort}
                  onChange={event => setSort(event.target.value as AnnotationSort)}
                >
                  <option value="updated">最近修改</option>
                  <option value="reading">阅读顺序</option>
                </select>
                <button
                  type="button"
                  className="ann-chip"
                  aria-expanded={filtersOpen}
                  aria-pressed={filtersOpen || activeFilterCount > 0}
                  onClick={() => setFiltersOpen(v => !v)}
                >
                  <Filter size={12} style={{ verticalAlign: '-1px', marginRight: 3 }} />
                  筛选{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
                </button>
                {!isTrashView && (
                  <button
                    type="button"
                    className="ann-chip"
                    aria-pressed={selectMode}
                    title="勾选条目导出"
                    onClick={() => {
                      setSelectMode(v => {
                        if (v) setSelectedIds([])
                        return !v
                      })
                    }}
                  >
                    <CheckSquare size={12} style={{ verticalAlign: '-1px' }} />
                  </button>
                )}
              </div>
            </div>

            {selectMode && !isTrashView && (
              <div className="ann-banner">
                <div className="ann-banner-row">
                  <span>已勾选 {selectedIds.length} 条</span>
                  <div className="ann-chip-group">
                    <button
                      type="button"
                      className="ann-btn"
                      onClick={() => setSelectedIds(filteredItems.map(i => i.id))}
                    >
                      全选当前
                    </button>
                    <button
                      type="button"
                      className="ann-btn ann-btn-solid"
                      disabled={selectedIds.length === 0}
                      onClick={() => setSubview('export')}
                    >
                      导出已选
                    </button>
                  </div>
                </div>
              </div>
            )}

            {filtersOpen && (
              <div className="ann-filter-panel" aria-label="高级筛选条件">
                <div className="ann-filter-field">
                  <label htmlFor="ann-filter-book">原著</label>
                  <select
                    id="ann-filter-book"
                    className="ann-select"
                    value={bookFilter}
                    onChange={event => setBookFilter(event.target.value)}
                  >
                    <option value="">全部原著</option>
                    {group.books.map(book => (
                      <option key={book.id} value={book.id}>
                        {book.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="ann-filter-field">
                  <label htmlFor="ann-filter-chapter">章节</label>
                  <select
                    id="ann-filter-chapter"
                    className="ann-select"
                    value={chapterFilter}
                    onChange={event => setChapterFilter(event.target.value)}
                  >
                    <option value="">全部章节</option>
                    {group.chapters.map(ch => (
                      <option key={ch.id} value={ch.id}>
                        {ch.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="ann-filter-field">
                  <label htmlFor="ann-filter-tag">标签</label>
                  <select
                    id="ann-filter-tag"
                    className="ann-select"
                    value={tagFilter}
                    onChange={event => setTagFilter(event.target.value)}
                  >
                    <option value="">全部标签</option>
                    {availableTags.map(tag => (
                      <option key={tag} value={tag}>
                        #{tag}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="ann-filter-field">
                  <label htmlFor="ann-filter-time">时间</label>
                  <select
                    id="ann-filter-time"
                    className="ann-select"
                    value={timeFilter}
                    onChange={event => setTimeFilter(event.target.value as AnnotationTimeRange)}
                  >
                    <option value="all">全部时间</option>
                    <option value="today">今天</option>
                    <option value="7d">近 7 天</option>
                    <option value="30d">近 30 天</option>
                  </select>
                </div>

                <div className="ann-filter-field">
                  <label htmlFor="ann-filter-status">出处状态</label>
                  <select
                    id="ann-filter-status"
                    className="ann-select"
                    value={statusFilter}
                    onChange={event => setStatusFilter(event.target.value as 'all' | AnchorStatus)}
                  >
                    <option value="all">全部状态</option>
                    <option value="verified">已核实</option>
                    <option value="stale">待重新定位</option>
                    <option value="detached">已解除关联</option>
                  </select>
                </div>

                <div className="ann-filter-field">
                  <span>颜色</span>
                  <div className="ann-color-row">
                    <button
                      type="button"
                      className="ann-chip"
                      aria-pressed={!colorFilter}
                      onClick={() => setColorFilter('')}
                    >
                      全
                    </button>
                    {ANNOTATION_COLORS.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        className="ann-swatch"
                        style={{ backgroundColor: opt.css }}
                        aria-label={`筛选${opt.label}`}
                        aria-pressed={colorFilter.toLowerCase() === opt.css}
                        onClick={() =>
                          setColorFilter(curr => (curr.toLowerCase() === opt.css ? '' : opt.css))
                        }
                      >
                        {colorFilter.toLowerCase() === opt.css && <Check size={11} />}
                      </button>
                    ))}
                  </div>
                </div>

                {activeFilterCount > 0 && (
                  <div className="ann-filter-field ann-span-2">
                    <button
                      type="button"
                      className="ann-btn ann-btn-outline"
                      onClick={() => {
                        setBookFilter('')
                        setChapterFilter('')
                        setTagFilter('')
                        setColorFilter('')
                        setTimeFilter('all')
                        setStatusFilter('all')
                      }}
                    >
                      重置筛选条件
                    </button>
                  </div>
                )}
              </div>
            )}

            {listError && (
              <div className="ann-banner ann-banner-warn" role="alert">
                <div className="ann-banner-row">
                  <span>{listError}</span>
                  <button
                    type="button"
                    className="ann-btn ann-btn-outline"
                    onClick={() => void loadScope(group.id, scope, sort)}
                  >
                    重试
                  </button>
                </div>
              </div>
            )}

            {loading && items.length === 0 ? (
              <p className="subtle" role="status">
                正在加载记录…
              </p>
            ) : filteredItems.length === 0 ? (
              <div className="ann-empty">
                <p>
                  {items.length === 0
                    ? isTrashView
                      ? '回收站为空。'
                      : isPrivateArea
                        ? '还没有私密笔记。'
                        : '当前书组还没有笔记或划线。划选正文即可划线，或点击右上角新建独立笔记。'
                    : '当前筛选条件下没有匹配的记录。'}
                </p>
                {items.length > 0 && (
                  <button
                    type="button"
                    className="ann-btn ann-btn-outline"
                    onClick={() => {
                      setSearchText('')
                      setKindFilter('all')
                      setBookFilter('')
                      setChapterFilter('')
                      setTagFilter('')
                      setColorFilter('')
                      setTimeFilter('all')
                      setStatusFilter('all')
                    }}
                  >
                    清空筛选条件
                  </button>
                )}
              </div>
            ) : (
              <ul className="ann-list">{filteredItems.map(item => renderRecordCard(item))}</ul>
            )}
          </div>
        )}
      </aside>

      {/* Accessible toast rendered via portal so background highlights remain visible when parent hides the panel */}
      {toastNode && (typeof document !== 'undefined' && document.body ? createPortal(toastNode, document.body) : toastNode)}
    </>
  )
}
