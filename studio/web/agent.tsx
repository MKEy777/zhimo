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
  FoldVertical,
  History,
  Layers,
  Map as MapIcon,
  Maximize2,
  Paperclip,
  Plus,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  X,
  Zap,
} from 'lucide-react'
import { safeSliceText } from '../shared/annotations'
import type { ReadingTarget } from '../shared/location'
import type { Message, ModelInfo, Passage, ReaderGroup, Thread } from '../shared/types'
import type { AppDestination, RewritePreview } from '../shared/workbench'
import { ModeButton, ApprovalPrompt } from './computer-mode'
import { ModelSwitch } from './model-switch'
import { useSkills } from './skill-menu'
import { FollowUpQueue } from './follow-ups'
import { configured } from './api'
import { MAX_RANGE_CHARS, type AgentState, type Turn } from './agent-state'
import { ReadingCommission } from './reading-commission'
import { CitationLinks } from './concepts'
import type { OpenCitation } from './concepts'
import { Trouble } from './ui'
import { SettingsButton } from './settings'
import { Markdown } from './markdown'
import { thinkingLabels } from './model-profiles'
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
import { ComposerMenu, type ComposerMenuSection } from './composer-menu'

const Compare = deferredComponent(() => import('./compare'), '改写对比')
const Transcript = deferredComponent(() => import('./transcript'), '会话')

export { useAgent, type AgentState, type Turn } from './agent-state'

export type EditAction = (passage: Passage, replacement: string) => Promise<void>

type AgentProps = {
  kind: 'side' | 'work'
  group: ReaderGroup
  model?: ModelInfo
  modelError: string
  refreshModels(): void
  state: AgentState
  chapterId?: string
  onClose: () => void
  onExpand: () => void
  onSettings: (section?: 'codex' | 'model') => void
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
  return { pct }
}

const effortLabels: Record<string, string> = {
  none: '不思考',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
}

/** Research seeds carry exactly one engine selection: Codex or the API model. */
function engineSeed(state: AgentState) {
  return state.engine === 'codex' ? { codex: state.codexSelection } : { selection: state.selection }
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
          disabled={state.sending || state.compacting || state.switchingModel || state.checkingAccount}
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
  refreshModels,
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
  const modelTrigger = useRef<HTMLButtonElement>(null)
  const locked = state.sending || state.compacting || state.switchingModel || state.checkingAccount
  const [contextDialog, setContextDialog] = useState<ContextDialogTab>()
  const [mobilePane, setMobilePane] = useState<'history' | 'chat' | 'canvas'>('chat')
  const [canvasWidth, setCanvasWidth] = useState<number>()

  const reduced =
    state.omit.lookup ||
    state.omit.history ||
    state.omit.preferences ||
    (wbEnabled && (state.omit.map || state.omit.position))
  const { pct } = currentUsage(state)
  // API threads keep the profile meter (a new thread reads 0%); Codex mode has no real window here.
  const usageKnown = state.engine === 'api' && pct !== undefined
  const codexUsable = Boolean(state.codexReady && state.codexSelection)
  const nativeReplying = state.engine === 'codex' && state.sending
  const [picked, pick] = useState<string>()
  const latest = state.turns.findLast(
    turn => turn.message.role === 'assistant' && hasTurnMaterials(turn),
  )
  const view = state.turns.find(turn => turn.message.id === picked) || latest

  const modelDisabled = state.compacting || state.checkingAccount || (state.sending && !nativeReplying)
  const skills = useSkills(inputRef, state.draft, state.setDraft, state.skill, state.setSkill, !!onCommission && !locked, [
    { command: 'compact', label: '压缩上下文', hint: '压缩当前会话的历史', icon: FoldVertical,
      unavailable: locked ? '等当前操作完成' : !state.canCompact ? '当前会话暂无可压缩的历史' : undefined,
      run: () => { void state.compactThread() } },
    { command: 'model', label: '选择模型', hint: '切换模型和思考等级', icon: Cpu,
      unavailable: modelDisabled ? '等当前操作完成' : undefined,
      run: () => { modelTrigger.current?.focus(); modelTrigger.current?.click() } },
  ])
  const selectedResearch = state.skill === 'chat' ? undefined : state.skill
  const researchRequest = Boolean(onCommission && (selectedResearch ||
    (!state.skill && state.intent === 'ask' && !state.passage && !state.range?.parts.length && requestsBookResearch(state.draft))))
  const opensCommission = Boolean(onCommission && (attachments.length || researchRequest))
  const activeRangeParts = state.range?.parts?.length ? state.range.parts : state.passage ? [state.passage] : []
  const rangeChars = activeRangeParts.reduce((sum, part) => sum + part.text.length, 0)
  const followUpText = state.draft.trim()
  const showFollowUp = nativeReplying && Boolean(followUpText || state.intent === 'rewrite')
  const canQueue = showFollowUp && !!state.threadId && !opensCommission && !state.steering && rangeChars <= MAX_RANGE_CHARS
  const canSteer = canQueue && Boolean(state.codexTurnId && followUpText && followUpText.length <= 4000 &&
    !activeRangeParts.length && !state.noteIds.length && !state.artifactIds.length)

  function openCommission(reuse: boolean) {
    const draft = state.draft
    const files = reuse ? undefined : attachments
    onCommission?.({
      question: draft.trim(),
      files,
      ...engineSeed(state),
      mode: selectedResearch ?? (state.skill === 'chat' ? undefined : preferredResearchMode(draft)),
      ...(reuse ? { fromGroupId: group.id, fromGroupTitle: group.title } : {}),
      onCreated: () => {
        state.setSkill(undefined)
        if (files?.length) setAttachments(current => current.filter(file => !files.includes(file)))
        state.setDraft(current => (current === draft ? '' : current))
      },
    })
  }

  function proposeResearch(proposal: NonNullable<Message['research']>) {
    onCommission?.({
      ...proposal,
      ...engineSeed(state),
      fromGroupId: group.id,
      fromGroupTitle: group.title,
    })
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (skills.submit()) return
    if (state.sending) {
      if (canQueue) state.queueMessage(chapterId)
      return
    }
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

  const apiReady = configured(state.profile)
  const apiEffort =
    state.selection?.thinking === 'off' && !state.profile?.levels.off
      ? ''
      : state.selection?.thinking
        ? thinkingLabels[state.selection.thinking]
        : ''
  const modelNeedsSetup = state.engine === 'codex' ? !codexUsable : !apiReady
  const engineLabel = state.engine === 'codex' ? (codexUsable ? 'Codex' : '设置 Codex') : ''
  const modelName =
    state.engine === 'codex'
      ? codexUsable
        ? state.codexSelection?.model ?? ''
        : ''
      : apiReady
        ? (state.profile?.serviceId ? state.profile.model : state.profile?.name ?? selected?.model) ?? '选择模型'
        : modelError
          ? '检查设置'
          : '配置模型'
  const modelEffort =
    state.engine === 'codex'
      ? codexUsable && state.codexSelection?.effort
        ? effortLabels[state.codexSelection.effort] ?? state.codexSelection.effort
        : ''
      : apiReady
        ? apiEffort
        : ''
  const fast = state.engine === 'codex' && state.computer.fast
  const modelText = [[engineLabel, modelName].filter(Boolean).join(' '), modelEffort, fast && 'Fast']
    .filter(Boolean).join(' · ')

  const toolSections: ComposerMenuSection[] = [
    {
      key: 'files',
      items: onCommission
        ? [
            {
              key: 'attach',
              label: '添加原著附件',
              icon: <Paperclip size={15} />,
              disabled: locked,
              onSelect: () => filePicker.current?.click(),
            },
          ]
        : [],
    },
    {
      key: 'group',
      label: '书组',
      items: [
        ...(wbEnabled && state.prefs
          ? [
              {
                key: 'map',
                label: '书组地图',
                icon: <MapIcon size={15} />,
                disabled: state.sending,
                onSelect: () => setContextDialog('map'),
              },
              {
                key: 'preferences',
                label: '偏好列表',
                icon: <SlidersHorizontal size={15} />,
                disabled: state.sending,
                onSelect: () => setContextDialog('preferences'),
              },
            ]
          : []),
        ...(onCommission && !attachments.length
          ? [
              {
                key: 'research',
                label: '研究本书组',
                icon: <BookOpen size={15} />,
                disabled: locked,
                onSelect: () => openCommission(true),
              },
            ]
          : []),
      ],
    },
  ]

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
            disabled={locked}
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
          {workspace && <SettingsButton onClick={() => onSettings()} />}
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
              question: '', mode, ...engineSeed(state), fromGroupId: group.id, fromGroupTitle: group.title,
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
                  <h3>{ready ? '一起读这本书' : state.engine === 'codex' ? '先连上本机 Codex' : '从读本里的问题开始'}</h3>
                  <p>
                    {state.engine === 'codex'
                      ? ready
                        ? '可以直接问，也可以先从正文划选一段。'
                        : '登录本机 Codex 并选好模型后就能提问。读本、概念与引文现在就能打开。'
                      : ready
                        ? '可以直接问，也可以先从正文划选一段。'
                        : '读本、概念与引文现在就能打开。使用问答或改写时，再配置你的主模型。'}
                  </p>
                  {state.codexNotice && <p className="subtle">{state.codexNotice}</p>}
                  {state.engine === 'codex' && !codexUsable && (
                    <button type="button" className="outline welcome-setup" onClick={() => onSettings('codex')}>
                      <Settings2 size={15} aria-hidden="true" />
                      设置 Codex
                    </button>
                  )}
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
                  <div className="turn-label">{turn.message.role === 'user' ? turn.guided ? '你 · 本轮引导' : '你' : '知墨 Agent'}</div>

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

            {skills.menu}
            {skills.chip}
            <ApprovalPrompt computer={state.computer} />
            <FollowUpQueue queue={state.followUps} blocked={locked || state.steering || state.accountChanged || !state.codexReady || !state.codexSelection}
              onResume={() => void state.resumeFollowUps()} />
            {state.openQueuedReading && <button type="button" className="quiet" disabled={locked || state.steering}
              onClick={state.openQueuedReading}>打开待发会话</button>}
            {state.engine === 'codex' && (state.accountChanged || state.followUps.elsewhere) &&
              <button type="button" className="quiet" disabled={locked || state.steering}
                onClick={() => void state.openCurrentAccount()}>打开当前 Codex 账号</button>}
            {state.followUps.elsewhere && <p className="follow-up-note">待发消息保留在原会话中。</p>}
            {state.turnNotice && <p className="follow-up-note" role="status">{state.turnNotice}</p>}
            {state.compacting && !contextDialog && <p className="follow-up-note" role="status">正在压缩上下文… <button type="button" className="quiet" onClick={state.stopCompaction}>停止</button></p>}
            {state.compactionError && !contextDialog && <p className="follow-up-note" role="alert">{state.compactionError}</p>}
            <textarea
              ref={inputRef}
              aria-label="给 Agent 的消息"
              value={state.draft}
              onChange={event => skills.change(event.target.value)}
              rows={3}
              placeholder={state.intent === 'rewrite' ? '想怎样改写这段？' : nativeReplying
                ? '输入下一条消息，或引导当前回复…' : '关于这本读本，你想问什么？输入 / 查看命令'}
              onKeyDown={event => {
                if (skills.key(event)) return
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  event.nativeEvent.keyCode !== 229
                ) {
                  event.preventDefault()
                  if (event.repeat) return
                  if (nativeReplying && (event.ctrlKey || event.metaKey)) {
                    event.stopPropagation()
                    if (canSteer && !skills.submit()) void state.steer(state.draft)
                  } else event.currentTarget.form?.requestSubmit()
                }
              }}
            />

            {showFollowUp && (
              <div className="follow-up-actions">
                <button type="submit" className="outline" disabled={!canQueue}
                  title={state.threadId ? '当前回复结束后发送（Enter）' : '会话连接后可排队'}>排队</button>
                <button type="button" className="quiet" disabled={!canSteer}
                  title="将文字加入当前回复（Ctrl+Enter）"
                  onClick={() => { if (!skills.submit()) void state.steer(state.draft) }}>
                  {state.steering ? '正在引导…' : '引导本轮'}
                </button>
              </div>
            )}

            <div className="composer-foot">
              <ComposerMenu
                label="书组工具"
                className="composer-tools"
                buttonClassName="composer-round"
                sections={toolSections}
              >
                <Plus size={18} aria-hidden="true" />
              </ComposerMenu>

              {codexUsable && state.engine === 'codex' && !opensCommission &&
                <ModeButton computer={state.computer} disabled={locked} />}
              <span className="composer-spacer" />
              <ModelSwitch label={`模型：${modelText}`}
                className={`composer-menu-button composer-model-button${modelNeedsSetup ? ' needs-setup' : ''}`}
                triggerRef={modelTrigger} disabled={modelDisabled} codexOnly={nativeReplying}
                catalog={state.catalog} refresh={refreshModels} settings={onSettings}
                codex={state.engine === 'codex' ? state.codexSelection : undefined} preferCodex={state.engine === 'codex'}
                fast={state.computer.fast} chooseCodex={codexUsable ? state.chooseCodex : undefined}
                selection={state.engine === 'api' ? state.selection : undefined} chooseApi={state.chooseModel}>
                {state.engine === 'codex' ? (
                  fast ? <Zap size={14} aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />
                ) : (
                  <Cpu size={14} aria-hidden="true" />
                )}
                {engineLabel && <span className="composer-engine">{engineLabel}</span>}
                {modelName && <span className="composer-model-name">{modelName}</span>}
                {modelEffort && <span className="composer-model-effort">{modelEffort}</span>}
                <ChevronDown size={13} aria-hidden="true" />
              </ModelSwitch>

              {state.prefs && (
                <button
                  type="button"
                  className={`composer-icon context-link${usageKnown && pct! >= 80 ? ' near-limit' : ''}${reduced ? ' reduced' : ''}`}
                  aria-haspopup="dialog"
                  aria-label="本次上下文"
                  title={
                    state.compacting
                      ? '正在压缩'
                      : reduced
                        ? '本次上下文已精简'
                        : usageKnown
                          ? `上下文占用 ${pct}% · ${state.contextTokens?.toLocaleString('zh-CN')} / ${state.contextWindow?.toLocaleString('zh-CN')} tokens`
                          : '本次上下文'
                  }
                  disabled={state.sending}
                  onClick={() => setContextDialog('context')}
                >
                  <Layers size={16} aria-hidden="true" />
                  {usageKnown && pct! > 0 && <small className="context-percent">{pct}%</small>}
                </button>
              )}
              {state.sending ? (
                <button
                  className="send-btn stop-btn"
                  type="button"
                  aria-label="停止回复"
                  title="停止回复"
                  onClick={state.cancel}
                >
                  <CircleStop size={17} />
                </button>
              ) : (
                <button
                  className="send-btn"
                  type="submit"
                  aria-label={opensCommission ? '另开委托' : '发送消息'}
                  title={opensCommission ? '另开委托' : '发送'}
                  disabled={
                    locked ||
                    rangeChars > MAX_RANGE_CHARS ||
                    (!opensCommission &&
                      (!ready || !state.prefs || (!state.draft.trim() && state.intent !== 'rewrite')))
                  }
                >
                  <ArrowUp size={18} strokeWidth={2.4} />
                </button>
              )}
            </div>
          </form>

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
