import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  CircleStop,
  Cpu,
  History,
  Map as MapIcon,
  Maximize2,
  Paperclip,
  Plus,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import { safeSliceText } from '../shared/annotations'
import type { ReadingTarget } from '../shared/location'
import type { Message, ModelInfo, Passage, ReaderGroup, Thread } from '../shared/types'
import type { AppDestination, RewritePreview } from '../shared/workbench'
import { configured } from './api'
import { MAX_RANGE_CHARS, type AgentState, type Turn } from './agent-state'
import { ReadingCommission } from './reading-commission'
import { CitationLinks } from './concepts'
import type { OpenCitation } from './concepts'
import { Trouble } from './ui'
import { SettingsButton } from './settings'
import { Markdown } from './markdown'
import { thinkingLabels } from './model-profiles'
import { ModelPicker } from './model-picker'
import {
  ACCEPT_BOOKS,
  allowBookDrop,
  filesFromDrop,
  preferredResearchMode,
  requestsBookResearch,
  type CommissionSeed,
} from './commission-files'
import {
  ActionList,
  ArtifactSaveBar,
  ArtifactView,
  ContextWorkbenchDialog,
  destinationLabel,
  EvidenceList,
  passageRangeSummary,
  WorkbenchCanvas,
  type ContextDialogTab,
} from './workbench'
import { deferredComponent } from './deferred-component'

const Compare = deferredComponent(() => import('./compare'), '改写对比')
const Transcript = deferredComponent(() => import('./transcript'), '会话')

export { useAgent, type AgentState, type Turn } from './agent-state'

export type EditAction = (passage: Passage, replacement: string) => Promise<void>

type AgentProps = {
  kind: 'side' | 'work'
  group: ReaderGroup
  model?: ModelInfo
  modelError: string
  state: AgentState
  chapterId?: string
  onClose: () => void
  onExpand: () => void
  onSettings: () => void
  onSource: OpenCitation
  onReplace: EditAction
  onCommission?: (seed: CommissionSeed) => void
  onTasks?: () => void
  onRead: (passage: Passage) => void
  onVisit?: (target: ReadingTarget) => void
  onDestination?: (destination: AppDestination) => void
  onChanged?: () => void
  onApply?: (preview: RewritePreview) => Promise<void>
  onReady?: () => void
  closeRef?: React.Ref<HTMLButtonElement>
  composerRef?: React.RefObject<HTMLTextAreaElement | null>
}

function currentUsage(state: AgentState) {
  const pct =
    state.contextWindow && state.contextTokens !== undefined
      ? Math.round((100 * state.contextTokens) / state.contextWindow)
      : undefined
  const fraction = pct === undefined ? 0 : Math.min(100, pct)
  return { pct, fraction }
}

function HistoryList({
  state,
  workspace,
  group,
  onOpen,
  onResearch,
}: {
  state: AgentState
  workspace?: boolean
  group?: ReaderGroup
  onOpen: (thread: Thread) => void
  onResearch?: (mode: 'light' | 'deep') => void
}) {
  useEffect(() => {
    if (workspace) void state.refreshHistory()
  }, [workspace])
  return (
    <div className={`history-list${workspace ? ' work-history' : ''}`}>
      {workspace && group && (
        <ReadingCommission groupId={group.id} onOpenSession={id => void state.openCommissionSession(id)} onResearch={onResearch} />
      )}
      {workspace && (
        <div className="history-heading">
          <h3>会话</h3>
        </div>
      )}
      {state.historyError && <Trouble retry={() => void state.refreshHistory()}>{state.historyError}</Trouble>}
      {!state.historyError && !state.threads.length && <p className="subtle">暂无历史会话</p>}
      {state.threads.map(thread => (
        <button
          className="history-item"
          key={thread.id}
          aria-current={thread.id === state.threadId || undefined}
          disabled={state.sending || state.compacting || state.switchingModel}
          onClick={() => onOpen(thread)}
        >
          <span>{thread.title || '未命名会话'}</span>
          <small>{thread.engine === 'codex' ? 'Codex' : '原模型'} · {thread.messages.length} 条消息</small>
        </button>
      ))}
    </div>
  )
}

function hasTurnMaterials(turn: Turn): boolean {
  return Boolean(
    turn.message.replacement ||
      turn.message.preview ||
      turn.message.citations?.length ||
      turn.message.artifacts?.length ||
      turn.message.actions?.length ||
      turn.message.evidence?.length,
  )
}

export function AgentPanel({
  kind,
  group,
  model,
  modelError,
  state,
  chapterId,
  onClose,
  onExpand,
  onSettings,
  onSource,
  onReplace,
  onCommission,
  onTasks,
  onRead,
  onVisit,
  onDestination,
  onChanged,
  onApply,
  onReady,
  closeRef,
  composerRef,
}: AgentProps) {
  const wbEnabled = Boolean(group.workbench)
  const selected = state.profile ?? model
  const ready = state.engine === 'codex' ? Boolean(state.codexReady && state.codexSelection) : configured(state.profile)
  const workspace = kind === 'work'
  const localInput = useRef<HTMLTextAreaElement>(null)
  const inputRef = composerRef || localInput
  const layoutRef = useRef<HTMLDivElement>(null)
  useEffect(() => { onReady?.() }, [onReady])

  const { syncWorkbench } = state
  useEffect(() => {
    syncWorkbench(wbEnabled)
  }, [wbEnabled, syncWorkbench])

  // Fire explicit navigation once per completed live turn; never replay when reopening history.
  const onDestinationRef = useRef(onDestination)
  onDestinationRef.current = onDestination
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged

  useEffect(() => {
    for (const turn of state.turns) {
      if (!turn.live || turn.message.role !== 'assistant') continue
      for (const action of turn.message.actions ?? []) {
        const key = `${action.id}:${action.status}`
        if (action.status === 'applied' && !state.handledActionEvents.has(key)) {
          state.handledActionEvents.add(key)
          onChangedRef.current?.()
        }
      }
      if (
        !turn.pending &&
        !turn.stopped &&
        turn.message.destination &&
        !state.handledDestinations.has(turn.message.id)
      ) {
        state.handledDestinations.add(turn.message.id)
        onDestinationRef.current?.(turn.message.destination)
      }
    }
  }, [state.turns, state.handledActionEvents, state.handledDestinations])

  function openThread(thread?: Thread) {
    state.openThread(thread)
    setMobilePane('chat')
    inputRef.current?.focus({ preventScroll: true })
  }

  const { attachments, setAttachments } = state
  const filePicker = useRef<HTMLInputElement>(null)
  const locked = state.sending || state.compacting || state.switchingModel
  const [contextDialog, setContextDialog] = useState<ContextDialogTab>()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [mobilePane, setMobilePane] = useState<'history' | 'chat' | 'canvas'>('chat')
  const [canvasWidth, setCanvasWidth] = useState<number>()
  const [steerText, setSteerText] = useState('')
  const [steering, setSteering] = useState(false)

  const reduced =
    state.omit.lookup ||
    state.omit.history ||
    state.omit.preferences ||
    (wbEnabled && (state.omit.map || state.omit.position))
  const { pct, fraction } = currentUsage(state)
  const [picked, pick] = useState<string>()
  const latest = state.turns.findLast(
    turn => turn.message.role === 'assistant' && hasTurnMaterials(turn),
  )
  const view = state.turns.find(turn => turn.message.id === picked) || latest

  const researchRequest = Boolean(
    onCommission && state.intent === 'ask' && !state.passage && !state.range?.parts.length && requestsBookResearch(state.draft),
  )
  const opensCommission = Boolean(onCommission && (attachments.length || researchRequest))

  function openCommission(reuse: boolean) {
    const draft = state.draft
    const files = reuse ? undefined : attachments
    onCommission?.({
      question: draft.trim(),
      files,
      selection: state.selection,
      mode: preferredResearchMode(draft),
      ...(reuse ? { fromGroupId: group.id, fromGroupTitle: group.title } : {}),
      onCreated: () => {
        if (files?.length) setAttachments(current => current.filter(file => !files.includes(file)))
        state.setDraft(current => (current === draft ? '' : current))
      },
    })
  }

  function proposeResearch(proposal: NonNullable<Message['research']>) {
    onCommission?.({
      ...proposal,
      selection: state.selection,
      fromGroupId: group.id,
      fromGroupTitle: group.title,
    })
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (locked) return
    if (opensCommission) {
      openCommission(!attachments.length)
      return
    }
    if (ready) void state.send(chapterId)
  }

  const handleReadPassage = useCallback(
    (passage: Passage) => {
      if (onVisit) onVisit({ kind: 'reader', ...passage })
      else onRead(passage)
    },
    [onVisit, onRead],
  )

  function renderLegacyCompare(turn: Turn): ReactNode {
    return (
      !turn.message.preview &&
      turn.message.replacement &&
      turn.passage && (
        <Compare
          key={turn.message.id}
          group={group}
          passage={turn.passage}
          replacement={turn.message.replacement}
          onReplace={onReplace}
        />
      )
    )
  }

  function renderPreviewCompare(turn: Turn): ReactNode {
    return (
      turn.message.preview && (
        <Compare
          key={turn.message.preview.id}
          group={group}
          preview={turn.message.preview}
          onApply={turn.pending ? undefined : onApply}
          onSource={onSource}
          onVisit={onVisit}
          onChanged={onChanged}
        />
      )
    )
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!layoutRef.current) return
    const layoutRect = layoutRef.current.getBoundingClientRect()
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.round(layoutRect.right - moveEvent.clientX)
      const min = 260
      const max = Math.max(min, Math.round(layoutRect.width * 0.62))
      setCanvasWidth(Math.min(max, Math.max(min, next)))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const activeRangeParts = state.range?.parts?.length ? state.range.parts : state.passage ? [state.passage] : []
  const rangeChars = activeRangeParts.reduce((sum, part) => sum + part.text.length, 0)

  const layoutStyle =
    workspace && wbEnabled && canvasWidth
      ? ({ '--wb-canvas-width': `${canvasWidth}px` } as React.CSSProperties)
      : undefined

  return (
    <section
      className={`agent-panel ${workspace ? 'agent-work' : 'agent-side'}${workspace && wbEnabled ? ` wb-work-active wb-mobile-pane-${mobilePane}` : ''}`}
      aria-label={workspace ? 'Agent 工作台' : '精读 Agent'}
    >
      <header className="agent-bar">
        <div className="agent-title">
          {workspace && (
            <button type="button" className="quiet work-back" ref={closeRef} onClick={onClose}>
              <ArrowLeft size={17} />
              返回精读
            </button>
          )}
          <span className="agent-symbol">
            <Sparkles size={18} />
          </span>
          <div>
            <strong>{workspace ? 'Agent 工作台' : '精读 Agent'}</strong>
            <small title={state.turns[0]?.message.text}>{state.turns[0]?.message.text || '新会话'}</small>
          </div>
        </div>
        <div className="agent-actions">
          <button
            type="button"
            className={workspace ? 'quiet' : 'icon-btn'}
            aria-label="新会话"
            title="新会话"
            disabled={state.sending || state.compacting || state.switchingModel}
            onClick={() => openThread()}
          >
            <Plus size={18} />
            {workspace && <span>新会话</span>}
          </button>
          {!workspace && (
            <>
              <button
                className="icon-btn"
                aria-label="历史会话"
                aria-expanded={state.historyOpen}
                onClick={state.showHistory}
              >
                <History size={17} />
              </button>
              <button className="icon-btn" aria-label="展开 Agent 工作台" onClick={onExpand}>
                <Maximize2 size={16} />
              </button>
              <button className="icon-btn" aria-label="收起 Agent" ref={closeRef} onClick={onClose}>
                <X size={20} />
              </button>
            </>
          )}
          {workspace && onTasks && (
            <button className="quiet" onClick={onTasks}>
              编书委托
            </button>
          )}
          {workspace && <SettingsButton onClick={onSettings} />}
        </div>
      </header>

      {workspace && wbEnabled && (
        <div className="wb-mobile-switcher" role="group" aria-label="工作台视图">
          <button
            type="button"
            aria-pressed={mobilePane === 'history'}
            onClick={() => setMobilePane('history')}
          >
            历史会话
          </button>
          <button
            type="button"
            aria-pressed={mobilePane === 'chat'}
            onClick={() => setMobilePane('chat')}
          >
            精读对话
          </button>
          <button
            type="button"
            aria-pressed={mobilePane === 'canvas'}
            onClick={() => setMobilePane('canvas')}
          >
            展示画布
          </button>
        </div>
      )}

      {!workspace && state.historyOpen && <HistoryList state={state} onOpen={openThread} />}

      <div className="agent-layout" ref={layoutRef} style={layoutStyle}>
        {workspace && (
          <HistoryList
            state={state}
            workspace
            group={group}
            onOpen={openThread}
            onResearch={onCommission ? mode => onCommission({
              question: '', mode, fromGroupId: group.id, fromGroupTitle: group.title,
            }) : undefined}
          />
        )}
        <div className="agent-conversation">
          <Transcript
            state={state}
            chapterId={chapterId}
            loadFrame={status => <div className="transcript">{status}</div>}
            welcome={
              state.turns.length === 0 && (
                <div className="agent-welcome">
                  <span className="welcome-icon">
                    <BookOpen size={23} />
                  </span>
                  <h3>{ready ? '一起读这本书' : '从读本里的问题开始'}</h3>
                  <p>
                    {state.engine === 'codex'
                      ? '这一对话使用本机 Codex。可以直接问，也可以先从正文划选一段。'
                      : ready
                        ? '可以直接问，也可以先从正文划选一段。'
                        : '读本、概念与引文现在就能打开。使用问答或改写时，再配置你的主模型。'}
                  </p>
                  {state.codexNotice && <p className="subtle">{state.codexNotice}</p>}
                </div>
              )
            }
          >
            {turn => {
              const proposal = turn.message.role === 'assistant' ? turn.message.research : undefined
              const userRange = turn.message.role === 'user' ? turn.message.range : undefined
              const userPassage = turn.message.role === 'user' ? turn.message.passage : undefined
              const turnMaterials = turn.message.role === 'assistant' && hasTurnMaterials(turn)
              const answerTitle = safeSliceText(
                turn.message.text.replace(/[#>*`[\]()]+/gu, ' ').replace(/\s+/gu, ' ').trim(),
                28,
              )
              return (
                <article className={`turn ${turn.message.role}`} key={turn.message.id}>
                  <div className="turn-label">{turn.message.role === 'user' ? '你' : '知墨 Agent'}</div>

                  {turn.message.role === 'user' && (userRange?.parts.length || userPassage) && (
                    <button
                      className="message-passage"
                      onClick={() => {
                        const target = userRange?.parts[0] ?? userPassage
                        if (target) handleReadPassage(target)
                      }}
                    >
                      <BookOpen size={14} />
                      <span>
                        {userRange && userRange.parts.length > 1
                          ? passageRangeSummary(userRange)
                          : userPassage?.text || userRange?.parts[0]?.text}
                      </span>
                    </button>
                  )}

                  {turn.steps?.length ? (
                    <details className="agent-steps" open={turn.pending || undefined}>
                      <summary>
                        查阅步骤 <ChevronDown size={14} />
                      </summary>
                      <ul>
                        {turn.steps.map((step, index) => (
                          <li key={index}>{step}</li>
                        ))}
                      </ul>
                    </details>
                  ) : null}

                  {turn.message.text &&
                    (turn.message.role === 'user' ? (
                      <p>{turn.message.text}</p>
                    ) : (
                      <Markdown content={turn.message.text} streaming={turn.pending} rich={wbEnabled} />
                    ))}

                  {turn.pending && (
                    <p className="subtle waiting" role="status">
                      {turn.message.text ? '正在回复…' : '正在查阅读本…'}
                    </p>
                  )}
                  {turn.stopped && (
                    <p className="subtle" role="status">
                      已停止回复
                    </p>
                  )}

                  {turn.recoveredActions && turn.recoveredActions.length > 0 && (
                    <div className="wb-recovered-banner" role="status">
                      <strong>已恢复中断前提交的操作回执，可核对或撤销：</strong>
                    </div>
                  )}

                  {!workspace && turn.message.artifacts && turn.message.artifacts.length > 0 && (
                    <div className="wb-turn-artifacts">
                      {turn.message.artifacts.map(artifact => (
                        <ArtifactView
                          key={artifact.id}
                          groupId={group.id}
                          artifact={artifact}
                          group={group}
                          onVisit={onVisit}
                          onSource={onSource}
                          onChanged={onChanged}
                          onSavedAction={action => state.updateTurnAction(turn.message.id, action)}
                          onAttach={wbEnabled ? state.attachArtifact : undefined}
                          compact
                          showSave={wbEnabled}
                        />
                      ))}
                    </div>
                  )}

                  {turn.message.actions && turn.message.actions.length > 0 && (
                    <ActionList
                      groupId={group.id}
                      actions={turn.message.actions}
                      onActionUpdated={updated => state.updateTurnAction(turn.message.id, updated)}
                      onVisit={onVisit}
                      onChanged={onChanged}
                    />
                  )}

                  {!workspace && turn.message.evidence && turn.message.evidence.length > 0 && (
                    <EvidenceList
                      evidence={turn.message.evidence}
                      onVisit={onVisit}
                      onReadFallback={target => onRead(target)}
                    />
                  )}

                  {Boolean(turn.message.citations?.length) && (
                    <div className="answer-refs">
                      <CitationLinks ids={turn.message.citations || []} group={group} onSource={onSource} />
                    </div>
                  )}

                  {turn.message.destination && onDestination && (
                    <div className="wb-destination-bar">
                      <button
                        type="button"
                        className="outline wb-mini-btn"
                        onClick={() => onDestination(turn.message.destination!)}
                      >
                        <ArrowUpRight size={13} />
                        <span>前往{destinationLabel[turn.message.destination]}</span>
                      </button>
                    </div>
                  )}

                  {onCommission &&
                    proposal?.question.trim() &&
                    (proposal.mode === 'deep' || proposal.mode === 'light') && (
                      <div className="agent-proposal">
                        <p>{proposal.question}</p>
                        <button className="outline" disabled={locked} onClick={() => proposeResearch(proposal)}>
                          <BookOpen size={15} />
                          用这组原著拟定{proposal.mode === 'deep' ? '重度' : '轻量'}研究计划
                        </button>
                      </div>
                    )}

                  {!workspace && renderPreviewCompare(turn)}
                  {!workspace && renderLegacyCompare(turn)}

                  {wbEnabled &&
                    turn.message.role === 'assistant' &&
                    !turn.pending &&
                    !turn.stopped &&
                    Boolean(turn.message.text.trim() || turn.message.preview?.paragraphs.length) &&
                    Boolean(state.threadId) && (
                      <ArtifactSaveBar
                        groupId={group.id}
                        messageRef={{ messageId: turn.message.id, threadId: state.threadId! }}
                        defaultTitle={answerTitle}
                        onArtifactCreated={artifact => state.addTurnArtifact(turn.message.id, artifact)}
                        onSavedAction={action => state.updateTurnAction(turn.message.id, action)}
                        onVisit={onVisit}
                        onChanged={onChanged}
                        compact
                      />
                    )}

                  {workspace && turnMaterials && (
                    <button
                      className="quiet"
                      onClick={() => {
                        pick(turn.message.id)
                        setMobilePane('canvas')
                        requestAnimationFrame(() =>
                          document.getElementById('agent-material')?.focus({ preventScroll: false }),
                        )
                      }}
                    >
                      查看此回复的读本材料
                    </button>
                  )}

                  {turn.message.usage !== undefined ? (
                    <small className="usage">{turn.message.usage.toLocaleString('zh-CN')} tokens</small>
                  ) : turn.usageUnknown ? (
                    <small className="usage">用量未知</small>
                  ) : null}
                </article>
              )
            }}
          </Transcript>

          <form
            className="composer"
            onSubmit={submit}
            onDragOver={onCommission ? allowBookDrop : undefined}
            onDrop={
              onCommission
                ? event => {
                    const files = filesFromDrop(event)
                    if (!locked && files.length) setAttachments(current => [...current, ...files])
                  }
                : undefined
            }
          >
            {onCommission && (
              <input
                hidden
                ref={filePicker}
                type="file"
                accept={ACCEPT_BOOKS}
                multiple
                aria-label="选择原著附件"
                onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  setAttachments(current => [...current, ...files])
                  event.currentTarget.value = ''
                }}
              />
            )}

            {attachments.length > 0 && (
              <div className="agent-attachments">
                <p className="subtle">这些原著将用于新委托。发送后可选择研究方式。</p>
                <ul>
                  {attachments.map((file, index) => (
                    <li key={index}>
                      <span>{file.name}</span>
                      <button
                        type="button"
                        className="icon-btn small"
                        aria-label={`移除附件 ${file.name}`}
                        onClick={() => setAttachments(current => current.filter((_, at) => at !== index))}
                      >
                        <X size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {researchRequest && !attachments.length && (
              <p className="subtle agent-attachments" role="status">
                发送后将打开新委托，沿用当前书组的原著。
              </p>
            )}

            {activeRangeParts.length > 0 && (
              <div className="draft-passage">
                <BookOpen size={15} />
                <button
                  type="button"
                  className="quiet"
                  onClick={() => handleReadPassage(activeRangeParts[0])}
                  title={activeRangeParts.map(p => p.text).join('\n')}
                >
                  {activeRangeParts.length > 1
                    ? passageRangeSummary({ parts: activeRangeParts })
                    : activeRangeParts[0].text}
                </button>
                <button
                  type="button"
                  className="icon-btn small"
                  aria-label="移除选区"
                  onClick={() => state.attach()}
                >
                  <X size={16} />
                </button>
              </div>
            )}

            {rangeChars > MAX_RANGE_CHARS && (
              <p className="subtle wb-danger-text" role="alert">
                当前选区共 {rangeChars.toLocaleString('zh-CN')} 字符，超过单次发送 12,000 字符上限，请缩小选区。
              </p>
            )}

            {wbEnabled && (state.noteIds.length > 0 || state.artifactIds.length > 0) && (
              <div className="wb-draft-chips" aria-label="本轮附加材料">
                {state.noteIds.map(id => (
                  <span key={`note:${id}`} className="wb-chip">
                    <span>笔记：{state.noteLabels[id] || id.slice(0, 8)}</span>
                    <button
                      type="button"
                      className="icon-btn small"
                      aria-label={`移除普通笔记 ${state.noteLabels[id] || id}`}
                      onClick={() => state.detachNote(id)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
                {state.attachedArtifacts.map(art => (
                  <span key={`art:${art.id}`} className="wb-chip">
                    <span>展示：{art.title}</span>
                    <button
                      type="button"
                      className="icon-btn small"
                      aria-label={`移除展示对象 ${art.title}`}
                      onClick={() => state.detachArtifact(art.id)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {activeRangeParts.length > 0 && (
              <div className="segmented intent" aria-label="选段操作">
                <button
                  type="button"
                  aria-pressed={state.intent === 'ask'}
                  onClick={() => state.setIntent('ask')}
                >
                  问这段
                </button>
                <button
                  type="button"
                  aria-pressed={state.intent === 'rewrite'}
                  onClick={() => state.setIntent('rewrite')}
                >
                  改写选段
                </button>
              </div>
            )}

            <textarea
              ref={inputRef}
              aria-label="给 Agent 的消息"
              value={state.draft}
              onChange={event => state.setDraft(event.target.value)}
              rows={2}
              placeholder={state.intent === 'rewrite' ? '想怎样改写这段？' : '关于这本读本，你想问什么？'}
              onKeyDown={event => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  event.nativeEvent.keyCode !== 229
                ) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />

            {state.sending && state.engine === 'codex' && (
              <div className="agent-steer">
                <input
                  value={steerText}
                  placeholder="补充当前这一回合"
                  aria-label="补充当前这一回合"
                  disabled={!state.codexTurnId || steering}
                  onChange={event => setSteerText(event.target.value)}
                />
                <button
                  type="button"
                  className="outline"
                  disabled={!state.codexTurnId || steering || !steerText.trim()}
                  onClick={() => {
                    const extra = steerText.trim()
                    if (!extra) return
                    setSteering(true)
                    void state.steer(extra).then(() => setSteerText('')).catch(() => undefined).finally(() => setSteering(false))
                  }}
                >{steering ? '发送中…' : '补充'}</button>
              </div>
            )}

            <div className="composer-foot">
              {onCommission && (
                <button
                  type="button"
                  className="icon-btn small"
                  aria-label="添加原著附件"
                  title="添加原著附件"
                  disabled={locked}
                  onClick={() => filePicker.current?.click()}
                >
                  <Paperclip size={16} />
                </button>
              )}
              {state.engine === 'codex' && state.codexReady && (
                <button type="button" className="quiet model-link" disabled={state.sending} onClick={() => void state.startApiSession()}>
                  改用原来的模型服务
                </button>
              )}
              {state.engine === 'api' && state.codexReady && (
                <button type="button" className="quiet model-link" disabled={state.sending || state.compacting} onClick={() => void state.startCodexSession()}>
                  改用 Codex
                </button>
              )}
              {state.engine === 'codex' ? (
                <span className="current-effort">{state.codexSelection?.model || 'Codex'}</span>
              ) : state.catalog?.profiles.length ? (
                <button
                  type="button"
                  className="quiet model-link select-session-model"
                  aria-label="切换模型与思考等级"
                  aria-haspopup="dialog"
                  disabled={state.sending || state.compacting}
                  onClick={() => setPickerOpen(true)}
                >
                  <Cpu size={15} aria-hidden="true" />
                  <span>{state.profile?.name ?? selected?.model ?? '选择模型'}</span>
                  <span className="current-effort">
                    {state.selection?.thinking === 'off' && !state.profile?.levels.off
                      ? '默认'
                      : state.selection?.thinking
                        ? thinkingLabels[state.selection.thinking]
                        : ''}
                  </span>
                  <ChevronDown size={13} />
                </button>
              ) : modelError ? (
                <button type="button" className="quiet model-link" onClick={onSettings}>
                  检查设置
                </button>
              ) : (
                <button type="button" className="quiet model-link" onClick={onSettings}>
                  <Settings2 size={14} />
                  配置主模型
                </button>
              )}
              {state.prefs && (
                <button
                  type="button"
                  className={`quiet model-link context-link${state.contextWindow ? ' context-meter-button' : ''}`}
                  aria-haspopup="dialog"
                  aria-label="本次上下文"
                  title={
                    state.compacting
                      ? '正在压缩'
                      : reduced
                        ? '本次上下文已精简'
                        : pct === undefined
                          ? '本次上下文'
                          : `上下文占用 ${pct}% · ${state.contextTokens?.toLocaleString('zh-CN')} / ${state.contextWindow?.toLocaleString('zh-CN')} tokens`
                  }
                  disabled={state.sending}
                  onClick={() => setContextDialog('context')}
                >
                  {state.contextWindow ? (
                    <span
                      className={`context-ring${pct !== undefined && pct >= 80 ? ' near-limit' : ''}${reduced ? ' reduced' : ''}`}
                      style={{ '--context-percent': `${fraction}%` } as React.CSSProperties}
                      aria-hidden="true"
                    />
                  ) : (
                    '本次上下文'
                  )}
                </button>
              )}
              {state.sending ? (
                <button
                  className="send-btn stop-btn"
                  type="button"
                  aria-label="停止回复"
                  onClick={state.cancel}
                >
                  <CircleStop size={19} />
                </button>
              ) : (
                <button
                  className="send-btn"
                  type="submit"
                  aria-label={opensCommission ? '另开委托' : '发送消息'}
                  disabled={
                    locked ||
                    rangeChars > MAX_RANGE_CHARS ||
                    (!opensCommission &&
                      (!ready || !state.prefs || (!state.draft.trim() && state.intent !== 'rewrite')))
                  }
                >
                  <ArrowUp size={20} />
                </button>
              )}
            </div>

            {wbEnabled && state.prefs && (
              <div className="wb-composer-shortcuts" aria-label="书组快捷入口">
                <button
                  type="button"
                  className="quiet wb-mini-btn"
                  disabled={state.sending}
                  onClick={() => setContextDialog('map')}
                >
                  <MapIcon size={13} />
                  <span>书组地图</span>
                </button>
                <button
                  type="button"
                  className="quiet wb-mini-btn"
                  disabled={state.sending}
                  onClick={() => setContextDialog('preferences')}
                >
                  <SlidersHorizontal size={13} />
                  <span>偏好列表</span>
                </button>
              </div>
            )}

            {onCommission && !attachments.length && (
              <button
                type="button"
                className="quiet agent-research"
                disabled={locked}
                onClick={() => openCommission(true)}
              >
                <BookOpen size={15} />
                研究本书组
              </button>
            )}
          </form>

          {pickerOpen && (
            <ModelPicker
              catalog={state.catalog}
              selection={state.selection}
              title="会话模型"
              applyLabel="应用到当前会话"
              note="继续发送消息时，默认会把此会话的上下文交给所选服务。"
              onApply={state.chooseModel}
              onSettings={onSettings}
              onClose={() => setPickerOpen(false)}
            />
          )}

          {contextDialog && (
            <ContextWorkbenchDialog
              state={state}
              group={group}
              ready={ready}
              initialTab={contextDialog}
              onVisit={onVisit}
              onChanged={onChanged}
              onClose={() => {
                if (!state.compacting) setContextDialog(undefined)
              }}
            />
          )}
        </div>

        {workspace && wbEnabled && (
          <div
            className="wb-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整对话与画布宽度"
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={event => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault()
                setCanvasWidth(w => Math.min(760, (w ?? 400) + 28))
              } else if (event.key === 'ArrowRight') {
                event.preventDefault()
                setCanvasWidth(w => Math.max(260, (w ?? 400) - 28))
              }
            }}
          />
        )}

        {workspace && (
          <WorkbenchCanvas
            group={group}
            artifacts={view?.message.artifacts ?? []}
            actions={view?.message.actions ?? []}
            evidence={view?.message.evidence ?? []}
            citations={view?.message.citations ?? []}
            preview={view?.message.preview}
            legacyCompare={view ? renderLegacyCompare(view) : undefined}
            previewCompare={view ? renderPreviewCompare(view) : undefined}
            onSource={onSource}
            onVisit={onVisit}
            onReadFallback={target => onRead(target)}
            onActionUpdated={updated => {
              if (view) state.updateTurnAction(view.message.id, updated)
            }}
            onSavedAction={action => {
              if (view) state.updateTurnAction(view.message.id, action)
            }}
            onChanged={onChanged}
            onAttachArtifact={state.attachArtifact}
          />
        )}
      </div>
    </section>
  )
}
