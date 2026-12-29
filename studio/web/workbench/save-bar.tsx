import { useRef, useState } from 'react'
import { BookmarkPlus, BookMarked, FilePlus2, Paperclip } from 'lucide-react'
import { safeSliceText, type AnnotationRecord } from '../../shared/annotations'
import type { NoteTarget, ReadingTarget } from '../../shared/location'
import type { AgentAction, Artifact, PassageRange, SaveArtifact } from '../../shared/workbench'
import { messageOf } from '../api'
import { Trouble } from '../ui'
import { ActionList } from './action-bar'
import { createMessageArtifact, fetchNormalNotes, saveArtifactApi } from './api'

export interface ArtifactSaveBarProps {
  groupId: string
  artifactId?: string
  messageRef?: { messageId: string; threadId: string }
  defaultTitle?: string
  range?: PassageRange
  onArtifactCreated?: (artifact: Artifact) => void
  onSavedAction?: (action: AgentAction) => void
  onVisit?: (target: ReadingTarget) => void
  onChanged?: () => void
  onAttach?: () => void
  compact?: boolean
}

function targetsFromRange(range?: PassageRange): NoteTarget[] | undefined {
  if (!range?.parts.length) return undefined
  return range.parts.map(part => ({
    kind: 'reader' as const,
    chapterId: part.chapterId,
    blockId: part.blockId,
    from: part.from,
    to: part.to,
    text: part.text,
  }))
}

export function ArtifactSaveBar({
  groupId,
  artifactId,
  messageRef,
  defaultTitle = '',
  range,
  onArtifactCreated,
  onSavedAction,
  onVisit,
  onChanged,
  onAttach,
  compact = false,
}: ArtifactSaveBarProps) {
  const [resolvedId, setResolvedId] = useState(artifactId || '')
  const [mode, setMode] = useState<'idle' | 'append' | 'concept'>('idle')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notes, setNotes] = useState<AnnotationRecord[]>([])
  const [notesLoading, setNotesLoading] = useState(false)
  const [selectedNoteId, setSelectedNoteId] = useState('')
  const [conceptTitle, setConceptTitle] = useState(defaultTitle)
  const [localActions, setLocalActions] = useState<AgentAction[]>([])
  const pendingOps = useRef(new Map<string, string>())
  const saving = useRef(false)

  const currentArtifactId = artifactId || resolvedId
  const canSave = Boolean(currentArtifactId || (messageRef?.messageId && messageRef?.threadId))
  if (!canSave) return null

  function nextOpId(key: string): string {
    const opId = pendingOps.current.get(key) ?? crypto.randomUUID()
    pendingOps.current.set(key, opId)
    return opId
  }

  async function ensureArtifactId(): Promise<string> {
    if (currentArtifactId) return currentArtifactId
    if (!messageRef) throw new Error('缺少可保存的内容标识。')
    const created = await createMessageArtifact(groupId, messageRef)
    setResolvedId(created.id)
    onArtifactCreated?.(created)
    return created.id
  }

  async function executeSave(payload: Omit<SaveArtifact, 'opId'>, opKey: string) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const id = await ensureArtifactId()
      const opId = nextOpId(opKey)
      const action = await saveArtifactApi(groupId, id, { ...payload, opId })
      pendingOps.current.delete(opKey)
      setLocalActions(current => {
        const idx = current.findIndex(item => item.id === action.id)
        return idx >= 0 ? current.map(item => (item.id === action.id ? action : item)) : [action, ...current]
      })
      onSavedAction?.(action)
      onChanged?.()
      setMode('idle')
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  async function openAppendPicker() {
    if (mode === 'append') {
      setMode('idle')
      return
    }
    setMode('append')
    setError('')
    setNotesLoading(true)
    try {
      const list = await fetchNormalNotes(groupId)
      setNotes(list)
      setSelectedNoteId(current => (list.some(item => item.id === current) ? current : list[0]?.id || ''))
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setNotesLoading(false)
    }
  }

  function openConceptForm() {
    if (mode === 'concept') {
      setMode('idle')
      return
    }
    setConceptTitle(current => current || defaultTitle)
    setError('')
    setMode('concept')
  }

  function handleActionUpdated(updated: AgentAction) {
    setLocalActions(current => current.map(item => (item.id === updated.id ? updated : item)))
    onSavedAction?.(updated)
  }

  const chosenNote = notes.find(item => item.id === selectedNoteId)

  return (
    <div className={`wb-save-wrap${compact ? ' is-compact' : ''}`}>
      <div className="wb-save-bar" role="group" aria-label="保存操作">
        <button
          type="button"
          className="quiet wb-mini-btn"
          disabled={busy}
          onClick={() =>
            void executeSave(
              {
                as: 'note',
                title: defaultTitle || undefined,
                targets: targetsFromRange(range),
              },
              'note',
            )
          }
        >
          <BookmarkPlus size={13} />
          <span>存为笔记</span>
        </button>
        <button
          type="button"
          className="quiet wb-mini-btn"
          aria-expanded={mode === 'append'}
          disabled={busy}
          onClick={() => void openAppendPicker()}
        >
          <FilePlus2 size={13} />
          <span>追加到笔记</span>
        </button>
        <button
          type="button"
          className="quiet wb-mini-btn"
          aria-expanded={mode === 'concept'}
          disabled={busy}
          onClick={openConceptForm}
        >
          <BookMarked size={13} />
          <span>存为词卡</span>
        </button>
        {onAttach && (
          <button
            type="button"
            className="quiet wb-mini-btn"
            disabled={busy}
            onClick={onAttach}
          >
            <Paperclip size={13} />
            <span>附带到下轮</span>
          </button>
        )}
      </div>

      {mode === 'append' && (
        <div className="wb-inline-drawer" role="region" aria-label="选择要追加的普通笔记">
          {notesLoading ? (
            <p className="subtle" role="status">正在读取普通笔记…</p>
          ) : notes.length === 0 ? (
            <p className="subtle">当前书组暂无可追加的普通笔记（私密与回收站笔记已排除）。</p>
          ) : (
            <>
              <label className="wb-field">
                <span>选择普通笔记</span>
                <select
                  aria-label="追加目标笔记"
                  value={selectedNoteId}
                  onChange={event => setSelectedNoteId(event.target.value)}
                >
                  {notes.map(note => (
                    <option key={note.id} value={note.id}>
                      {safeSliceText(note.body.replace(/\s+/gu, ' ').trim() || note.anchor?.excerpt || '无正文笔记', 36)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="wb-drawer-actions">
                <button
                  type="button"
                  className="solid wb-mini-btn"
                  disabled={busy || !chosenNote}
                  onClick={() => {
                    if (!chosenNote) return
                    void executeSave(
                      {
                        as: 'append',
                        noteId: chosenNote.id,
                        revision: chosenNote.revision,
                        title: defaultTitle || undefined,
                      },
                      `append:${chosenNote.id}:${chosenNote.revision}`,
                    )
                  }}
                >
                  {busy ? '正在追加…' : '确认追加'}
                </button>
                <button type="button" className="quiet wb-mini-btn" onClick={() => setMode('idle')}>
                  取消
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {mode === 'concept' && (
        <div className="wb-inline-drawer" role="region" aria-label="保存个人词卡">
          <label className="wb-field">
            <span>词卡名称</span>
            <input
              type="text"
              aria-label="词卡名称"
              value={conceptTitle}
              onChange={event => setConceptTitle(event.target.value)}
              placeholder="输入个人词卡标题"
              maxLength={80}
            />
          </label>
          <div className="wb-drawer-actions">
            <button
              type="button"
              className="solid wb-mini-btn"
              disabled={busy || !conceptTitle.trim()}
              onClick={() =>
                void executeSave(
                  { as: 'concept', title: conceptTitle.trim() },
                  `concept:${conceptTitle.trim()}`,
                )
              }
            >
              {busy ? '正在保存…' : '确认存为词卡'}
            </button>
            <button type="button" className="quiet wb-mini-btn" onClick={() => setMode('idle')}>
              取消
            </button>
          </div>
        </div>
      )}

      {error && <Trouble>{error}</Trouble>}

      {!onSavedAction && localActions.length > 0 && (
        <ActionList
          groupId={groupId}
          actions={localActions}
          onActionUpdated={handleActionUpdated}
          onVisit={onVisit}
          onChanged={onChanged}
        />
      )}
    </div>
  )
}
