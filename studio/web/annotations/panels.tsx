import { useMemo, useState } from 'react'
import { ArrowLeft, Download, Link2, Lock, TriangleAlert } from 'lucide-react'
import type { NoteTarget } from '../../shared/location'
import type { ReaderGroup } from '../../shared/types'
import {
  safeSliceText,
  type AnnotationExportFormat,
  type AnnotationExportMode,
  type AnnotationExportRequest,
  type AnnotationListFilter,
  type AnnotationRecord,
  type AnnotationScope,
} from '../../shared/annotations'
import { messageOf } from '../api'
import { exportAnnotationsApi } from './api'

export interface ConflictState {
  current: AnnotationRecord
  draftBody: string
  draftTags: string[]
  draftColor: string
  draftPrivate: boolean
}

function formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function ConflictPanel({
  conflict,
  busy,
  onSaveCopy,
  onReload,
  onOverwrite,
}: {
  conflict: ConflictState
  busy: boolean
  onSaveCopy(): void
  onReload(): void
  onOverwrite(): void
}) {
  return (
    <section className="ann-conflict" role="alert" aria-label="版本冲突处理">
      <div className="ann-banner-row">
        <strong>
          <TriangleAlert size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          发现版本冲突（服务端第 {conflict.current.revision} 版）
        </strong>
      </div>
      <p className="subtle">
        该笔记已被其他页面或标签页更新。系统已保留你的草稿，不会静默覆盖，请对比后选择处理方式：
      </p>
      <div className="ann-conflict-grid">
        <div className="ann-conflict-pane">
          <h4>服务端最新版本 · {formatTime(conflict.current.updatedAt)}</h4>
          <pre>{conflict.current.body || '（空正文）'}</pre>
          {conflict.current.tags.length > 0 && (
            <div className="ann-tags" style={{ marginTop: 6 }}>
              {conflict.current.tags.map(tag => (
                <span key={tag} className="ann-badge">
                  #{tag}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="ann-conflict-pane">
          <h4>你的本地草稿</h4>
          <pre>{conflict.draftBody || '（空正文）'}</pre>
          {conflict.draftTags.length > 0 && (
            <div className="ann-tags" style={{ marginTop: 6 }}>
              {conflict.draftTags.map(tag => (
                <span key={tag} className="ann-badge">
                  #{tag}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="ann-controls-row">
        <button type="button" className="ann-btn ann-btn-solid" disabled={busy} onClick={onSaveCopy}>
          另存为新笔记
        </button>
        <button type="button" className="ann-btn ann-btn-outline" disabled={busy} onClick={onReload}>
          载入最新版本
        </button>
        <button type="button" className="ann-btn ann-btn-danger" disabled={busy} onClick={onOverwrite}>
          用草稿覆盖
        </button>
      </div>
    </section>
  )
}

export function ExportPanel({
  groupId,
  scope,
  filteredCount,
  selectedIds,
  filters,
  onBack,
  onExported,
}: {
  groupId: string
  scope: AnnotationScope
  filteredCount: number
  selectedIds: string[]
  filters: Omit<AnnotationListFilter, 'scope' | 'ids'>
  onBack(): void
  onExported(message: string): void
}) {
  const fromPrivate = scope === 'private' || scope === 'private_trash'
  const [format, setFormat] = useState<AnnotationExportFormat>('markdown')
  const [mode, setMode] = useState<AnnotationExportMode>(selectedIds.length > 0 ? 'selected' : 'filtered')
  const [confirmPrivate, setConfirmPrivate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const canRun =
    !busy &&
    (mode !== 'selected' || selectedIds.length > 0) &&
    (!fromPrivate || confirmPrivate)

  async function runExport() {
    if (!canRun) return
    setBusy(true)
    setError('')
    try {
      const payload: AnnotationExportRequest = {
        format,
        mode,
        ...(mode === 'selected' ? { ids: selectedIds } : {}),
        ...(mode === 'filtered' ? { filters } : {}),
        ...(fromPrivate ? { includePrivate: true, privateOnly: true } : { includePrivate: false }),
      }
      const { blob, filename, count } = await exportAnnotationsApi(groupId, payload)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      onExported(`已导出 ${count} 条记录（${filename}）`)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ann-body" aria-label="导出笔记">
      <div className="ann-editor-bar">
        <button type="button" className="ann-btn" onClick={onBack}>
          <ArrowLeft size={14} />
          返回列表
        </button>
        <strong>{fromPrivate ? '导出私密笔记' : '导出笔记与划线'}</strong>
      </div>

      <div className="ann-banner ann-banner-warn" role="note">
        <strong>个人内容提醒</strong>
        <span>
          导出的文件以明文 UTF-8 保存你的个人阅读笔记、摘录与来源地址，请妥善保管。此入口仅导出当前书组笔记；完整资料库备份请前往书架设置。
        </span>
      </div>

      <div className="ann-section">
        <h3>导出格式</h3>
        <div className="ann-radio-row">
          <label className={`ann-radio-card${format === 'markdown' ? ' ann-selected' : ''}`}>
            <input
              type="radio"
              name="ann-export-format"
              checked={format === 'markdown'}
              onChange={() => setFormat('markdown')}
            />
            <span>Markdown (.md)</span>
          </label>
          <label className={`ann-radio-card${format === 'json' ? ' ann-selected' : ''}`}>
            <input
              type="radio"
              name="ann-export-format"
              checked={format === 'json'}
              onChange={() => setFormat('json')}
            />
            <span>结构化 JSON (.json)</span>
          </label>
        </div>
        <p className="subtle">
          {format === 'markdown'
            ? '适合独立阅读与归档，含书名、篇章、多行摘录、标签与可回查出处标识。'
            : '含稳定来源地址、UTF-16 字符起止偏移、内容指纹与时间戳，适合机器核验与迁移。'}
        </p>
      </div>

      <div className="ann-section">
        <h3>导出范围</h3>
        <label className="ann-check">
          <input
            type="radio"
            name="ann-export-mode"
            checked={mode === 'filtered'}
            onChange={() => setMode('filtered')}
          />
          <span>当前筛选结果（{filteredCount} 条）</span>
        </label>
        <label className="ann-check">
          <input
            type="radio"
            name="ann-export-mode"
            disabled={selectedIds.length === 0}
            checked={mode === 'selected'}
            onChange={() => setMode('selected')}
          />
          <span>已勾选条目（{selectedIds.length} 条）</span>
        </label>
        <label className="ann-check">
          <input
            type="radio"
            name="ann-export-mode"
            checked={mode === 'all'}
            onChange={() => setMode('all')}
          />
          <span>{fromPrivate ? '全部私密区记录（不含回收站）' : '全组普通笔记与划线（默认排除私密与回收站）'}</span>
        </label>
      </div>

      {fromPrivate && (
        <div className="ann-section">
          <label className="ann-check">
            <input
              type="checkbox"
              checked={confirmPrivate}
              onChange={event => setConfirmPrivate(event.target.checked)}
            />
            <span>
              <Lock size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
              我确认从私密区明文导出私密笔记内容
            </span>
          </label>
        </div>
      )}

      {error && (
        <div className="ann-banner ann-banner-warn" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="ann-controls-row">
        <button type="button" className="ann-btn ann-btn-outline" onClick={onBack}>
          取消
        </button>
        <button type="button" className="ann-btn ann-btn-solid" disabled={!canRun} onClick={() => void runExport()}>
          <Download size={14} />
          {busy ? '正在导出…' : '开始导出'}
        </button>
      </div>
    </div>
  )
}

export function ReattachPanel({
  group,
  record,
  busy,
  error,
  onBack,
  onSubmit,
}: {
  group: ReaderGroup
  record: AnnotationRecord
  busy: boolean
  error: string
  onBack(): void
  onSubmit(target: NoteTarget): void
}) {
  const isHighlight = record.kind === 'highlight'
  const excerpt = record.anchor?.excerpt || ''
  const [targetType, setTargetType] = useState<'block' | 'concept'>('block')
  const [chapterId, setChapterId] = useState(() => {
    if (record.anchor && (record.anchor.target.kind === 'reader' || record.anchor.target.kind === 'block')) {
      const targetChapterId = record.anchor.target.chapterId
      if (group.chapters.some(ch => ch.id === targetChapterId)) return targetChapterId
    }
    return group.chapters[0]?.id || ''
  })
  const selectedChapter = useMemo(
    () => group.chapters.find(ch => ch.id === chapterId) || group.chapters[0],
    [group.chapters, chapterId],
  )
  const [blockId, setBlockId] = useState(() => {
    if (record.anchor && (record.anchor.target.kind === 'reader' || record.anchor.target.kind === 'block')) {
      const targetBlockId = record.anchor.target.blockId
      if (selectedChapter?.blocks.some(b => b.id === targetBlockId)) return targetBlockId
    }
    return selectedChapter?.blocks[0]?.id || ''
  })
  const resolvedBlock = useMemo(
    () => selectedChapter?.blocks.find(b => b.id === blockId) || selectedChapter?.blocks[0],
    [selectedChapter, blockId],
  )
  const [conceptId, setConceptId] = useState(() => group.concepts[0]?.id || '')

  // Exact verbatim occurrences of original excerpt in current edited chapters (user must explicitly choose).
  const exactMatches = useMemo(() => {
    if (!excerpt.trim()) return []
    const hits: { chapterId: string; chapterTitle: string; blockId: string; from: number; to: number; preview: string }[] = []
    for (const ch of group.chapters) {
      for (const b of ch.blocks) {
        let searchFrom = 0
        while (hits.length < 8) {
          const idx = b.text.indexOf(excerpt, searchFrom)
          if (idx < 0) break
          hits.push({
            chapterId: ch.id,
            chapterTitle: ch.title,
            blockId: b.id,
            from: idx,
            to: idx + excerpt.length,
            preview: safeSliceText(b.text, 90),
          })
          searchFrom = idx + excerpt.length
        }
      }
    }
    return hits
  }, [group.chapters, excerpt])

  function submitManual() {
    if (targetType === 'concept' && !isHighlight && conceptId) {
      onSubmit({ kind: 'concept', conceptId })
      return
    }
    if (!selectedChapter || !resolvedBlock) return
    if (isHighlight) {
      const idx = excerpt ? resolvedBlock.text.indexOf(excerpt) : -1
      if (idx >= 0) {
        onSubmit({
          kind: 'reader',
          chapterId: selectedChapter.id,
          blockId: resolvedBlock.id,
          from: idx,
          to: idx + excerpt.length,
          text: excerpt,
        })
      }
      return
    }
    onSubmit({ kind: 'block', chapterId: selectedChapter.id, blockId: resolvedBlock.id })
  }

  return (
    <div className="ann-body" aria-label="重新关联出处">
      <div className="ann-editor-bar">
        <button type="button" className="ann-btn" onClick={onBack}>
          <ArrowLeft size={14} />
          返回
        </button>
        <strong>
          <Link2 size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          重新关联出处
        </strong>
      </div>

      {excerpt && (
        <div className="ann-section">
          <span className="ann-field-label">保留的原摘录</span>
          <blockquote className="ann-excerpt" style={{ borderLeftColor: record.color }}>
            {excerpt}
          </blockquote>
        </div>
      )}

      {exactMatches.length > 0 && (
        <div className="ann-section">
          <h3>当前正文中找到的完全一致位置</h3>
          <p className="subtle">以下为逐字完全匹配的段落，点击后才会重新挂载：</p>
          {exactMatches.map(hit => (
            <button
              key={`${hit.chapterId}:${hit.blockId}:${hit.from}`}
              type="button"
              className="ann-match-btn"
              disabled={busy}
              onClick={() =>
                onSubmit({
                  kind: 'reader',
                  chapterId: hit.chapterId,
                  blockId: hit.blockId,
                  from: hit.from,
                  to: hit.to,
                  text: excerpt,
                })
              }
            >
              <strong>{hit.chapterTitle}</strong>
              <span className="subtle">{hit.preview}</span>
            </button>
          ))}
        </div>
      )}

      {!isHighlight ? (
        <div className="ann-section">
          <h3>手动指定新位置</h3>
          <div className="ann-chip-group">
            <button
              type="button"
              className="ann-chip"
              aria-pressed={targetType === 'block'}
              onClick={() => setTargetType('block')}
            >
              关联到读本段落
            </button>
            {group.concepts.length > 0 && (
              <button
                type="button"
                className="ann-chip"
                aria-pressed={targetType === 'concept'}
                onClick={() => setTargetType('concept')}
              >
                关联到概念词条
              </button>
            )}
          </div>

          {targetType === 'block' ? (
            <>
              <label className="ann-filter-field">
                <span>章节</span>
                <select
                  className="ann-select"
                  value={selectedChapter?.id || ''}
                  onChange={event => {
                    const nextCh = group.chapters.find(c => c.id === event.target.value)
                    setChapterId(event.target.value)
                    setBlockId(nextCh?.blocks[0]?.id || '')
                  }}
                >
                  {group.chapters.map(ch => (
                    <option key={ch.id} value={ch.id}>
                      {ch.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ann-filter-field">
                <span>段落</span>
                <select
                  className="ann-select"
                  value={resolvedBlock?.id || ''}
                  onChange={event => setBlockId(event.target.value)}
                >
                  {(selectedChapter?.blocks || []).map((block, idx) => (
                    <option key={block.id} value={block.id}>
                      第 {idx + 1} 段 · {safeSliceText(block.text || block.markdown || block.id, 34)}
                    </option>
                  ))}
                </select>
              </label>
              {resolvedBlock && (
                <p className="subtle" style={{ padding: '4px 0' }}>
                  {safeSliceText(resolvedBlock.text || resolvedBlock.markdown || '', 120)}
                </p>
              )}
            </>
          ) : (
            <label className="ann-filter-field">
              <span>概念词条</span>
              <select
                className="ann-select"
                value={conceptId}
                onChange={event => setConceptId(event.target.value)}
              >
                {group.concepts.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="ann-controls-row">
            <button type="button" className="ann-btn ann-btn-outline" onClick={onBack}>
              取消
            </button>
            <button
              type="button"
              className="ann-btn ann-btn-solid"
              disabled={busy || (targetType === 'block' ? !resolvedBlock : !conceptId)}
              onClick={submitManual}
            >
              {busy ? '正在关联…' : '确认重新关联'}
            </button>
          </div>
        </div>
      ) : (
        exactMatches.length === 0 && (
          <div className="ann-banner">
            <span>当前正文中未找到与原划线完全一致的文字，无法自动迁移。原摘录已安全保留。</span>
          </div>
        )
      )}

      {error && (
        <div className="ann-banner ann-banner-warn" role="alert">
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
