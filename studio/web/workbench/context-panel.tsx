import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, BookOpen, Check, Edit3, Map as MapIcon, Plus, RefreshCw, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { safeSliceText, type AnnotationRecord } from '../../shared/annotations'
import type { ReadingTarget } from '../../shared/location'
import type { ReaderGroup } from '../../shared/types'
import type { Artifact, GroupMap, PreferenceEntry } from '../../shared/workbench'
import type { AgentState } from '../agent'
import { messageOf } from '../api'
import { answerStyles } from '../settings'
import { Dialog, Trouble } from '../ui'
import {
  createPreference,
  deletePreference,
  fetchGroupMap,
  fetchNormalNotes,
  fetchPreferences,
  updatePreference,
} from './api'

export type ContextDialogTab = 'context' | 'map' | 'preferences'

export interface ContextWorkbenchDialogProps {
  state: AgentState
  group: ReaderGroup
  ready: boolean
  initialTab?: ContextDialogTab
  onClose: () => void
  onVisit?: (target: ReadingTarget) => void
  onChanged?: () => void
}

function currentUsage(state: AgentState) {
  const pct =
    state.contextWindow && state.contextTokens !== undefined
      ? Math.round((100 * state.contextTokens) / state.contextWindow)
      : undefined
  const fraction = pct === undefined ? 0 : Math.min(100, pct)
  return { pct, fraction }
}

function ContextUsageDetails({ state }: { state: AgentState }) {
  const { pct, fraction } = currentUsage(state)
  const windowSize = state.contextWindow?.toLocaleString('zh-CN')
  const used = state.contextTokens?.toLocaleString('zh-CN')
  return (
    <section className="session-context-usage" aria-label="上下文占用">
      <div>
        <strong>{pct === undefined ? '会话上下文' : `${pct}% 已用`}</strong>
        <span>{used === undefined ? `窗口 ${windowSize} tokens` : `${used} / ${windowSize} tokens`}</span>
      </div>
      <progress max={100} value={fraction} aria-label="上下文占用比例" />
      <p>{used === undefined ? '发出下一条消息后更新占用。' : '由 Pi 估算，包含用于续聊的历史和压缩摘要。'}</p>
    </section>
  )
}

export function ContextWorkbenchDialog({
  state,
  group,
  ready,
  initialTab = 'context',
  onClose,
  onVisit,
  onChanged,
}: ContextWorkbenchDialogProps) {
  const { prefs, passage, range, omit, setOmit, threadId } = state
  const [tab, setTab] = useState<ContextDialogTab>(initialTab)

  // Ordinary notes picker state
  const [notePickerOpen, setNotePickerOpen] = useState(false)
  const [notes, setNotes] = useState<AnnotationRecord[]>([])
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesError, setNotesError] = useState('')

  // Group map state
  const [groupMap, setGroupMap] = useState<GroupMap>()
  const [mapLoading, setMapLoading] = useState(false)
  const [mapError, setMapError] = useState('')
  const [mapReload, setMapReload] = useState(0)

  // Preferences state
  const [entries, setEntries] = useState<PreferenceEntry[]>([])
  const [prefsLoading, setPrefsLoading] = useState(false)
  const [prefsError, setPrefsError] = useState('')
  const [prefsReload, setPrefsReload] = useState(0)
  const [newPrefText, setNewPrefText] = useState('')
  const [newPrefScope, setNewPrefScope] = useState<'group' | 'global'>('group')
  const [prefBusy, setPrefBusy] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [editingText, setEditingText] = useState('')

  // Collect artifacts available in the current thread so user can attach/remove them before sending
  const threadArtifacts = useMemo(() => {
    const map = new Map<string, Artifact>()
    for (const turn of state.turns) {
      for (const art of turn.message.artifacts ?? []) {
        map.set(art.id, art)
      }
    }
    for (const art of state.attachedArtifacts) {
      map.set(art.id, art)
    }
    return [...map.values()]
  }, [state.turns, state.attachedArtifacts])

  useEffect(() => {
    if (!group.workbench || tab !== 'map') return
    const controller = new AbortController()
    setMapLoading(true)
    setMapError('')
    void fetchGroupMap(group.id, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setGroupMap(data)
      })
      .catch(failure => {
        if (!controller.signal.aborted) setMapError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setMapLoading(false)
      })
    return () => controller.abort()
  }, [group.id, group.workbench, tab, mapReload])

  useEffect(() => {
    if (!group.workbench || tab !== 'preferences') return
    const controller = new AbortController()
    setPrefsLoading(true)
    setPrefsError('')
    void fetchPreferences(group.id, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setEntries(data)
      })
      .catch(failure => {
        if (!controller.signal.aborted) setPrefsError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setPrefsLoading(false)
      })
    return () => controller.abort()
  }, [group.id, group.workbench, tab, prefsReload])

  useEffect(() => {
    if (!group.workbench || !notePickerOpen) return
    const controller = new AbortController()
    setNotesLoading(true)
    setNotesError('')
    void fetchNormalNotes(group.id, controller.signal)
      .then(list => {
        if (!controller.signal.aborted) setNotes(list)
      })
      .catch(failure => {
        if (!controller.signal.aborted) setNotesError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setNotesLoading(false)
      })
    return () => controller.abort()
  }, [group.id, group.workbench, notePickerOpen])

  if (!prefs) return null

  const history = Boolean(threadId && prefs.memory !== 'off')
  const complete = state.turns.filter(turn => turn.message.role === 'assistant' && !turn.pending && !turn.stopped).length
  const canCompact = ready && state.context.includeHistory && complete - (state.summary?.turns ?? 0) >= 2
  const wbEnabled = Boolean(group.workbench)

  async function handleAddPref() {
    const text = newPrefText.trim()
    if (!text || prefBusy) return
    setPrefBusy(true)
    setPrefsError('')
    try {
      const created = await createPreference(group.id, { text, scope: newPrefScope })
      setEntries(current => [created, ...current])
      setNewPrefText('')
      onChanged?.()
    } catch (failure) {
      setPrefsError(messageOf(failure))
    } finally {
      setPrefBusy(false)
    }
  }

  async function handleTogglePref(entry: PreferenceEntry) {
    if (prefBusy) return
    setPrefBusy(true)
    setPrefsError('')
    try {
      const updated = await updatePreference(group.id, entry.id, {
        revision: entry.revision,
        enabled: !entry.enabled,
      })
      setEntries(current => current.map(item => (item.id === updated.id ? updated : item)))
      onChanged?.()
    } catch (failure) {
      setPrefsError(messageOf(failure))
    } finally {
      setPrefBusy(false)
    }
  }

  async function handleSaveEditPref(entry: PreferenceEntry) {
    const text = editingText.trim()
    if (!text || prefBusy) return
    setPrefBusy(true)
    setPrefsError('')
    try {
      const updated = await updatePreference(group.id, entry.id, {
        revision: entry.revision,
        text,
      })
      setEntries(current => current.map(item => (item.id === updated.id ? updated : item)))
      setEditingId('')
      setEditingText('')
      onChanged?.()
    } catch (failure) {
      setPrefsError(messageOf(failure))
    } finally {
      setPrefBusy(false)
    }
  }

  async function handleDeletePref(entry: PreferenceEntry) {
    if (prefBusy) return
    setPrefBusy(true)
    setPrefsError('')
    try {
      await deletePreference(group.id, entry.id, entry.revision)
      setEntries(current => current.filter(item => item.id !== entry.id))
      if (editingId === entry.id) {
        setEditingId('')
        setEditingText('')
      }
      onChanged?.()
    } catch (failure) {
      setPrefsError(messageOf(failure))
    } finally {
      setPrefBusy(false)
    }
  }

  const parts = range?.parts?.length ? range.parts : passage ? [passage] : []

  return (
    <Dialog
      title="本次上下文"
      className={`turn-context${wbEnabled ? ' wb-context-dialog' : ''}`}
      onClose={onClose}
    >
      {wbEnabled && (
        <div className="wb-dialog-tabs" role="tablist" aria-label="上下文与书组信息">
          <button
            type="button"
            role="tab"
            className="wb-dialog-tab"
            aria-selected={tab === 'context'}
            onClick={() => setTab('context')}
          >
            <SlidersHorizontal size={14} />
            <span>本轮上下文</span>
          </button>
          <button
            type="button"
            role="tab"
            className="wb-dialog-tab"
            aria-selected={tab === 'map'}
            onClick={() => setTab('map')}
          >
            <MapIcon size={14} />
            <span>书组地图</span>
          </button>
          <button
            type="button"
            role="tab"
            className="wb-dialog-tab"
            aria-selected={tab === 'preferences'}
            onClick={() => setTab('preferences')}
          >
            <BookOpen size={14} />
            <span>偏好列表</span>
          </button>
        </div>
      )}

      {tab === 'context' && (
        <div className="context-options">
          {state.contextWindow && <ContextUsageDetails state={state} />}
          <p className="subtle">本次会发送你的问题和附加材料。下面的调整只用于下一次回复。</p>

          {parts.length > 0 && (
            <div className="context-passage">
              <p>
                {parts.length > 1
                  ? `已选 ${parts.length} 段：${safeSliceText(parts[0].text, 60)} … ${safeSliceText(parts[parts.length - 1].text, 60)}`
                  : parts[0].text}
              </p>
              <button type="button" className="quiet" onClick={() => state.attach()}>
                移除选段
              </button>
            </div>
          )}

          <label>
            <input
              type="checkbox"
              disabled={!prefs.lookup}
              checked={prefs.lookup && !omit.lookup}
              onChange={event => setOmit({ ...omit, lookup: !event.target.checked })}
            />
            查阅《{group.title}》
          </label>
          <p className="subtle">
            {prefs.lookup
              ? '附带书目、目录、章节和选段出处，允许查读本、概念与原著。'
              : '已在 Agent 设置中关闭书组查阅。'}
          </p>

          {wbEnabled && (
            <>
              <label>
                <input
                  type="checkbox"
                  disabled={!prefs.lookup || omit.lookup}
                  checked={Boolean(state.context.includeMap)}
                  onChange={event => setOmit({ ...omit, map: !event.target.checked })}
                />
                附带书组认知地图
              </label>
              <p className="subtle">附带主题、书目分工、章节要点与缺口摘要，便于快速定位。</p>

              <label>
                <input
                  type="checkbox"
                  checked={Boolean(state.context.includePosition)}
                  onChange={event => setOmit({ ...omit, position: !event.target.checked })}
                />
                附带当前阅读位置
              </label>
              <p className="subtle">让 Agent 知道你当前阅读的章节上下文。</p>

              <label>
                <input
                  type="checkbox"
                  checked={Boolean(state.context.includeNotes)}
                  disabled={!state.context.lookup}
                  onChange={event => {
                    const checked = event.target.checked
                    state.setIncludeNotes(checked)
                    if (!checked) state.clearNotes()
                  }}
                />
                允许查阅普通笔记
              </label>
              <p className="subtle">明确要求查阅时自动开启，可在发送前关闭。只附加笔记时，Agent 仅能读取选中的普通笔记。</p>
            </>
          )}

          <label>
            <input
              type="checkbox"
              disabled={!history || state.compacting}
              checked={state.context.includeHistory}
              onChange={event => setOmit({ ...omit, history: !event.target.checked })}
            />
            附带本会话历史
          </label>
          <p className="subtle">
            {prefs.memory === 'off'
              ? '已在 Agent 设置中关闭。'
              : !threadId
                ? '当前为新会话。'
                : '附带本会话的摘要和近期原话，可能包含之前引用的材料。'}
          </p>

          <label>
            <input
              type="checkbox"
              checked={state.context.includePreferences}
              onChange={event => setOmit({ ...omit, preferences: !event.target.checked })}
            />
            使用回答偏好
          </label>
          <p className="subtle">
            {answerStyles[prefs.style]}
            {prefs.instructions ? ` · ${prefs.instructions}` : wbEnabled ? ' · 包含本组与全局偏好条目' : ''}
          </p>

          {wbEnabled && (
            <section className="wb-ctx-attachments" aria-label="附带普通笔记">
              <div className="wb-ctx-row">
                <strong>附带普通笔记（{state.noteIds.length}）</strong>
                <button
                  type="button"
                  className="outline wb-mini-btn"
                  onClick={() => setNotePickerOpen(open => !open)}
                >
                  {notePickerOpen ? '收起笔记列表' : '选择普通笔记'}
                </button>
              </div>
              {state.noteIds.length > 0 && (
                <ul className="wb-chip-list">
                  {state.noteIds.map(id => (
                    <li key={id} className="wb-chip">
                      <span>{state.noteLabels[id] || `笔记 ${id.slice(0, 8)}`}</span>
                      <button
                        type="button"
                        className="icon-btn small"
                        aria-label={`移除普通笔记 ${state.noteLabels[id] || id}`}
                        onClick={() => state.detachNote(id)}
                      >
                        <X size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {notePickerOpen && (
                <div className="wb-picker-box">
                  {notesLoading && <p className="subtle" role="status">正在读取普通笔记…</p>}
                  {notesError && <Trouble>{notesError}</Trouble>}
                  {!notesLoading && !notesError && notes.length === 0 && (
                    <p className="subtle">暂无可附带的普通笔记。</p>
                  )}
                  {notes.map(note => {
                    const attached = state.noteIds.includes(note.id)
                    const label = safeSliceText(
                      note.body.replace(/\s+/gu, ' ').trim() || note.anchor?.excerpt || '无正文笔记',
                      40,
                    )
                    return (
                      <button
                        type="button"
                        key={note.id}
                        className={`wb-picker-item${attached ? ' is-chosen' : ''}`}
                        aria-pressed={attached}
                        onClick={() => (attached ? state.detachNote(note.id) : state.attachNote(note.id, label))}
                      >
                        <span>{label}</span>
                        <small>{attached ? '已附带' : '点击附带'}</small>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {wbEnabled && (
            <section className="wb-ctx-attachments" aria-label="附带展示对象">
              <div className="wb-ctx-row">
                <strong>附带展示对象（{state.artifactIds.length}）</strong>
              </div>
              {state.artifactIds.length > 0 && (
                <ul className="wb-chip-list">
                  {state.artifactIds.map(id => {
                    const art = threadArtifacts.find(item => item.id === id)
                    const label = art?.title || `展示对象 ${id.slice(0, 8)}`
                    return (
                      <li key={id} className="wb-chip">
                        <span>{label}</span>
                        <button
                          type="button"
                          className="icon-btn small"
                          aria-label={`移除展示对象 ${label}`}
                          onClick={() => state.detachArtifact(id)}
                        >
                          <X size={13} />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              {threadArtifacts.length > 0 ? (
                <div className="wb-picker-box">
                  {threadArtifacts.map(art => {
                    const attached = state.artifactIds.includes(art.id)
                    return (
                      <button
                        type="button"
                        key={art.id}
                        className={`wb-picker-item${attached ? ' is-chosen' : ''}`}
                        aria-pressed={attached}
                        onClick={() => (attached ? state.detachArtifact(art.id) : state.attachArtifact(art))}
                      >
                        <span>{art.title}</span>
                        <small>{attached ? '已附带' : '附带'}</small>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <p className="subtle">本会话暂无展示对象可附带。</p>
              )}
            </section>
          )}

          {state.summary && (
            <details className="session-summary">
              <summary>
                已压缩 {state.summary.turns} 轮
                {state.summary.usage ? ` · 上次 ${state.summary.usage.toLocaleString('zh-CN')} tokens` : ''}
              </summary>
              <p>{state.summary.summary}</p>
            </details>
          )}
          {state.compactionError && <Trouble>{state.compactionError}</Trouble>}
          <div className="form-buttons">
            {canCompact && (
              <button
                type="button"
                className="outline"
                disabled={state.compacting}
                onClick={() => void state.compactThread()}
                title="调用当前会话模型压缩较早的问答"
              >
                {state.compacting ? '正在压缩…' : '压缩会话'}
              </button>
            )}
            {state.compacting && (
              <button type="button" className="quiet" onClick={state.stopCompaction}>
                停止压缩
              </button>
            )}
            <button type="button" className="solid" disabled={state.compacting} onClick={onClose}>
              完成
            </button>
          </div>
        </div>
      )}

      {wbEnabled && tab === 'map' && (
        <div className="wb-tab-body" role="tabpanel" aria-label="书组地图">
          <div className="wb-ctx-row">
            <strong>{groupMap?.title || group.title}</strong>
            <button
              type="button"
              className="quiet wb-mini-btn"
              disabled={mapLoading}
              onClick={() => setMapReload(n => n + 1)}
            >
              <RefreshCw size={13} />
              <span>刷新</span>
            </button>
          </div>
          {mapLoading && <p className="subtle" role="status">正在读取书组认知地图…</p>}
          {mapError && <Trouble retry={() => setMapReload(n => n + 1)}>{mapError}</Trouble>}
          {groupMap && !mapLoading && (
            <div className="wb-map-content">
              {groupMap.summary && <p className="wb-map-summary">{groupMap.summary}</p>}
              {groupMap.books.length > 0 && (
                <section className="wb-map-section">
                  <h4>书目与分工</h4>
                  <ul className="wb-map-list">
                    {groupMap.books.map(book => (
                      <li key={book.id}>
                        <strong>《{book.title}》</strong>
                        {book.author && <span className="subtle"> · {book.author}</span>}
                        {book.role && <p className="subtle">{book.role}</p>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {groupMap.chapters.length > 0 && (
                <section className="wb-map-section">
                  <h4>章节与要点</h4>
                  <ul className="wb-map-list">
                    {groupMap.chapters.map(ch => (
                      <li key={ch.id}>
                        <strong>{ch.title}</strong>
                        {ch.questions.length > 0 && (
                          <ul className="wb-map-sublist">
                            {ch.questions.map((q, idx) => (
                              <li key={idx}>{q}</li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {groupMap.concepts.length > 0 && (
                <section className="wb-map-section">
                  <h4>核心概念（{groupMap.concepts.length}）</h4>
                  <div className="wb-map-concepts">
                    {groupMap.concepts.map(c => (
                      <button
                        type="button"
                        key={c.id}
                        className="quiet wb-mini-btn wb-concept-pill"
                        onClick={() => {
                          onVisit?.({ kind: 'concept', conceptId: c.id })
                          onClose()
                        }}
                      >
                        <span>{c.title}</span>
                        {onVisit && <ArrowUpRight size={12} />}
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {groupMap.gaps.length > 0 && (
                <section className="wb-map-section wb-map-gaps">
                  <h4>待核实缺口</h4>
                  <ul>
                    {groupMap.gaps.map((g, idx) => (
                      <li key={idx}>{g}</li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
          <div className="form-buttons">
            <button type="button" className="solid" onClick={onClose}>完成</button>
          </div>
        </div>
      )}

      {wbEnabled && tab === 'preferences' && (
        <div className="wb-tab-body" role="tabpanel" aria-label="偏好列表">
          <p className="subtle">本轮要求优先于本组偏好，本组偏好优先于全局偏好。</p>
          <div className="wb-pref-form">
            <input
              type="text"
              aria-label="新增对话偏好"
              value={newPrefText}
              onChange={event => setNewPrefText(event.target.value)}
              placeholder="例如：优先引用原著段落并分点比较"
              maxLength={300}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleAddPref()
                }
              }}
            />
            <div className="wb-pref-form-row">
              <select
                aria-label="偏好适用范围"
                value={newPrefScope}
                onChange={event => setNewPrefScope(event.target.value as 'group' | 'global')}
              >
                <option value="group">当前书组</option>
                <option value="global">全部书组（全局）</option>
              </select>
              <button
                type="button"
                className="solid wb-mini-btn"
                disabled={prefBusy || !newPrefText.trim()}
                onClick={() => void handleAddPref()}
              >
                <Plus size={14} />
                <span>添加偏好</span>
              </button>
            </div>
          </div>

          {prefsError && <Trouble retry={() => setPrefsReload(n => n + 1)}>{prefsError}</Trouble>}
          {prefsLoading && <p className="subtle" role="status">正在读取偏好列表…</p>}
          {!prefsLoading && entries.length === 0 && (
            <p className="subtle">尚未保存书组或全局偏好条目。</p>
          )}
          <ul className="wb-pref-list">
            {entries.map(entry => {
              const isEditing = editingId === entry.id
              return (
                <li key={entry.id} className={`wb-pref-item${entry.enabled ? '' : ' is-disabled'}`}>
                  <div className="wb-pref-head">
                    <span className={`wb-badge wb-badge-scope-${entry.scope}`}>
                      {entry.scope === 'global' ? '全局' : '本组'}
                    </span>
                    <span className="subtle">{entry.enabled ? '已启用' : '已禁用'}</span>
                  </div>
                  {isEditing ? (
                    <div className="wb-pref-edit">
                      <input
                        type="text"
                        aria-label="编辑偏好内容"
                        value={editingText}
                        onChange={event => setEditingText(event.target.value)}
                        maxLength={300}
                      />
                      <div className="wb-drawer-actions">
                        <button
                          type="button"
                          className="solid wb-mini-btn"
                          disabled={prefBusy || !editingText.trim()}
                          onClick={() => void handleSaveEditPref(entry)}
                        >
                          <Check size={13} />
                          <span>保存</span>
                        </button>
                        <button
                          type="button"
                          className="quiet wb-mini-btn"
                          onClick={() => {
                            setEditingId('')
                            setEditingText('')
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="wb-pref-text">{entry.text}</p>
                  )}
                  {!isEditing && (
                    <div className="wb-pref-actions">
                      <button
                        type="button"
                        className="quiet wb-mini-btn"
                        disabled={prefBusy}
                        onClick={() => void handleTogglePref(entry)}
                      >
                        {entry.enabled ? '禁用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="quiet wb-mini-btn"
                        disabled={prefBusy}
                        onClick={() => {
                          setEditingId(entry.id)
                          setEditingText(entry.text)
                        }}
                      >
                        <Edit3 size={13} />
                        <span>编辑</span>
                      </button>
                      <button
                        type="button"
                        className="quiet wb-mini-btn wb-danger-text"
                        disabled={prefBusy}
                        onClick={() => void handleDeletePref(entry)}
                      >
                        <Trash2 size={13} />
                        <span>删除</span>
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          <div className="form-buttons">
            <button type="button" className="solid" onClick={onClose}>完成</button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
