import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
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
import {
  type AgentPreferences,
  type AgentRequest,
  type Compaction,
  type ContextUsage,
  type Message,
  type ModelCatalog,
  type ModelInfo,
  type ModelSelection,
  type Passage,
  type ReaderGroup,
  type Thread,
  type TurnContext,
} from '../shared/types'
import type {
  AgentAction,
  AppDestination,
  Artifact,
  EvidenceLink,
  PassageRange,
  RewritePreview,
} from '../shared/workbench'
import { api, change, configured, groupApi, messageOf, streamAgent } from './api'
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
import { fetchActionsByRequest } from './workbench/api'
import { requestsNoteLookup } from '../shared/note-intent'

const Compare = lazy(() => import('./compare'))
const Transcript = lazy(() => import('./transcript'))

const MAX_RANGE_CHARS = 12_000

export type Turn = {
  message: Message
  passage?: Passage
  range?: PassageRange
  steps?: string[]
  pending?: boolean
  stopped?: boolean
  live?: boolean
  requestId?: string
  recoveredActions?: AgentAction[]
}

const fromMessages = (messages: Message[]): Turn[] => {
  let passage: Passage | undefined
  let range: PassageRange | undefined
  return messages.map(message => {
    if (message.role === 'user') {
      passage = message.passage ?? message.range?.parts[0]
      range = message.range
    }
    return { message, passage: message.passage ?? passage, range: message.range ?? range, live: false }
  })
}

function mergeArtifact(list: Artifact[] | undefined, next: Artifact): Artifact[] {
  const existing = list ?? []
  const index = existing.findIndex(item => item.id === next.id)
  if (index >= 0) return existing.map(item => (item.id === next.id ? next : item))
  return [...existing, next]
}

function mergeAction(list: AgentAction[] | undefined, next: AgentAction): AgentAction[] {
  const existing = list ?? []
  const index = existing.findIndex(item => item.id === next.id)
  if (index >= 0) return existing.map(item => (item.id === next.id ? next : item))
  return [...existing, next]
}

function mergeEvidence(list: EvidenceLink[] | undefined, next: EvidenceLink): EvidenceLink[] {
  const existing = list ?? []
  const key = `${next.label}:${JSON.stringify(next.target)}`
  if (existing.some(item => `${item.label}:${JSON.stringify(item.target)}` === key)) return existing
  return [...existing, next]
}

function mergeDoneMessage(streamed: Message, final: Message): Message {
  return {
    ...final,
    range: final.range ?? streamed.range,
    artifacts: final.artifacts?.reduce(mergeArtifact, streamed.artifacts) ?? streamed.artifacts,
    actions: final.actions?.reduce(mergeAction, streamed.actions) ?? streamed.actions,
    evidence: final.evidence?.reduce(mergeEvidence, streamed.evidence) ?? streamed.evidence,
    preview: final.preview ?? streamed.preview,
  }
}

export function useAgent(
  groupId: string,
  prefs?: AgentPreferences,
  catalog?: ModelCatalog,
  researchEnabled = false,
  workbench = false,
) {
  const [syncedWorkbench, setSyncedWorkbench] = useState(workbench)
  const wbActive = Boolean(workbench || syncedWorkbench)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<File[]>([])
  const [passage, setPassage] = useState<Passage>()
  const [range, setRange] = useState<PassageRange>()
  const [noteIds, setNoteIds] = useState<string[]>([])
  const [noteLabels, setNoteLabels] = useState<Record<string, string>>({})
  const [attachedArtifacts, setAttachedArtifacts] = useState<Artifact[]>([])
  const [includeNotes, setIncludeNotes] = useState<boolean>()
  const [intent, setIntent] = useState<AgentRequest['intent']>('ask')
  const [threads, setThreads] = useState<Thread[]>([])
  const [historyError, setHistoryError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [threadId, setThreadId] = useState<string>()
  const [pickedModel, setPickedModel] = useState<ModelSelection>()
  const [switchingModel, setSwitchingModel] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [summary, setSummary] = useState<Compaction>()
  const [meter, setMeter] = useState<ContextUsage>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [compactionError, setCompactionError] = useState('')
  const [omit, setOmit] = useState({
    lookup: false,
    history: false,
    preferences: false,
    map: false,
    position: false,
  })

  const artifactIds = attachedArtifacts.map(item => item.id)

  const context: TurnContext = wbActive
    ? {
        lookup: Boolean(prefs?.lookup && !omit.lookup),
        includeMap: Boolean(prefs?.lookup && !omit.lookup && !omit.map),
        includeNotes: Boolean(prefs?.lookup && !omit.lookup &&
          (noteIds.length > 0 || (includeNotes ?? requestsNoteLookup(draft)))),
        includePosition: Boolean(!omit.position),
        includeHistory: Boolean(threadId && prefs && prefs.memory !== 'off' && !omit.history),
        includePreferences: Boolean(prefs && !omit.preferences),
      }
    : {
        lookup: Boolean(prefs?.lookup && !omit.lookup),
        includeHistory: Boolean(threadId && prefs && prefs.memory !== 'off' && !omit.history),
        includePreferences: Boolean(prefs && !omit.preferences),
      }

  const profile = catalog?.profiles.find(item => item.id === (pickedModel?.profileId || catalog.defaultId))
  const selection = pickedModel ?? (profile ? { profileId: profile.id, thinking: profile.defaultThinking } : undefined)
  const contextWindow = profile?.contextWindow ?? meter?.contextWindow
  const contextTokens = meter?.tokens ?? (!threadId ? 0 : undefined)
  const busySwitch = useRef(false)
  const handledDestinations = useRef(new Set<string>())
  const handledActionEvents = useRef(new Set<string>())
  const localActions = useRef(new Map<string, AgentAction[]>())
  const localArtifacts = useRef(new Map<string, Artifact[]>())

  const syncWorkbench = useCallback((enabled: boolean) => {
    setSyncedWorkbench(current => (current === enabled ? current : enabled))
  }, [])

  function resetContext() {
    setOmit({ lookup: false, history: false, preferences: false, map: false, position: false })
    setIncludeNotes(undefined)
    setNoteIds([])
    setNoteLabels({})
    setAttachedArtifacts([])
  }

  const pending = useRef<AbortController | null>(null)
  const compression = useRef<AbortController | null>(null)
  const lifecycle = useRef<AbortController | null>(null)
  const currentHistory = useRef(0)
  const currentGroup = groupApi(groupId)

  async function refreshHistory() {
    const generation = ++currentHistory.current
    const signal = lifecycle.current?.signal
    setHistoryError('')
    try {
      const saved = await api<Thread[]>(`${currentGroup}/threads`, { signal })
      if (!signal?.aborted && generation === currentHistory.current) setThreads(saved)
    } catch (failure) {
      if (!signal?.aborted && generation === currentHistory.current) setHistoryError(messageOf(failure))
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    return () => {
      controller.abort()
      pending.current?.abort()
      compression.current?.abort()
    }
  }, [groupId])

  function attach(next?: Passage, nextRange?: PassageRange) {
    const validRange = nextRange && nextRange.parts.length > 0 ? nextRange : undefined
    const primary = next ?? validRange?.parts[0]
    setPassage(primary)
    setRange(validRange)
    if (!primary) setIntent('ask')
  }

  function attachNote(id: string, label?: string) {
    if (!id) return
    setNoteIds(current => (current.includes(id) ? current : [...current, id]))
    if (label) setNoteLabels(current => ({ ...current, [id]: label }))
  }

  function detachNote(id: string) {
    setNoteIds(current => current.filter(item => item !== id))
  }

  function clearNotes() {
    setNoteIds([])
  }

  function attachArtifact(artifact: Artifact) {
    setAttachedArtifacts(current =>
      current.some(item => item.id === artifact.id) ? current : [...current, artifact],
    )
  }

  function detachArtifact(id: string) {
    setAttachedArtifacts(current => current.filter(item => item.id !== id))
  }

  function updateTurnAction(messageId: string, updated: AgentAction) {
    handledActionEvents.current.add(`${updated.id}:${updated.status}`)
    localActions.current.set(messageId, mergeAction(localActions.current.get(messageId), updated))
    setTurns(items =>
      items.map(turn => {
        if (turn.message.id !== messageId) return turn
        return {
          ...turn,
          message: { ...turn.message, actions: mergeAction(turn.message.actions, updated) },
          recoveredActions: turn.recoveredActions
            ? mergeAction(turn.recoveredActions, updated)
            : undefined,
        }
      }),
    )
  }

  function addTurnArtifact(messageId: string, artifact: Artifact) {
    localArtifacts.current.set(messageId, mergeArtifact(localArtifacts.current.get(messageId), artifact))
    setTurns(current => current.map(turn => turn.message.id === messageId
      ? { ...turn, message: { ...turn.message, artifacts: mergeArtifact(turn.message.artifacts, artifact) } }
      : turn))
  }

  function openThread(thread?: Thread) {
    if (pending.current || compression.current || busySwitch.current) return
    resetContext()
    setThreadId(thread?.id)
    setPickedModel(thread?.selection)
    setTurns(fromMessages(thread?.messages || []).map(turn => {
      const { id, artifacts, actions } = turn.message
      return { ...turn, message: { ...turn.message,
        artifacts: localArtifacts.current.get(id)?.reduce(mergeArtifact, artifacts) ?? artifacts,
        actions: localActions.current.get(id)?.reduce(mergeAction, actions) ?? actions,
      } }
    }))
    setSummary(thread?.compaction)
    setMeter(thread?.contextUsage)
    setCompactionError('')
    setError('')
    setDraft('')
    setAttachments([])
    attach(undefined)
    setHistoryOpen(false)
  }

  async function send(chapterId?: string, text = draft) {
    const question = text.trim()
    const currentPassage = passage ?? range?.parts[0]
    const currentRange = range?.parts.length ? range : undefined
    if (
      !prefs ||
      !selection ||
      pending.current ||
      compression.current ||
      busySwitch.current ||
      (!question && intent !== 'rewrite') ||
      (intent === 'rewrite' && !currentPassage) ||
      (currentRange ? currentRange.parts.reduce((sum, part) => sum + part.text.length, 0) : currentPassage?.text.length ?? 0) > MAX_RANGE_CHARS
    ) {
      return
    }
    const controller = new AbortController()
    const signal = lifecycle.current?.signal
    pending.current = controller
    const requestId = crypto.randomUUID()
    const sentNoteIds = wbActive && context.includeNotes && noteIds.length ? [...noteIds] : undefined
    const sentArtifactIds = wbActive && artifactIds.length ? [...artifactIds] : undefined
    const savedNoteLabels = { ...noteLabels }
    const savedArtifacts = [...attachedArtifacts]
    const savedIncludeNotes = includeNotes

    const input: AgentRequest = {
      question: question || '请把选中的文字改写得更清楚。',
      requestId,
      intent,
      chapterId: currentRange?.parts[0]?.chapterId || currentPassage?.chapterId || chapterId,
      passage: currentPassage,
      ...(currentRange ? { range: currentRange } : {}),
      ...(sentNoteIds ? { noteIds: sentNoteIds } : {}),
      ...(sentArtifactIds ? { artifactIds: sentArtifactIds } : {}),
      threadId,
      context,
      selection,
      ...(researchEnabled && intent === 'ask' && !currentPassage && !currentRange && context.lookup
        ? { research: true }
        : {}),
    }

    const user: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      text: input.question,
      passage: currentPassage,
      ...(currentRange ? { range: currentRange } : {}),
    }
    const answerId = crypto.randomUUID()
    let started = false
    let finished = false
    const patch = (update: (turn: Turn) => Turn) =>
      setTurns(items => items.map(turn => (turn.message.id === answerId ? update(turn) : turn)))

    setSending(true)
    setError('')
    setDraft('')
    attach(undefined)
    setTurns(current => [
      ...current,
      { message: user, passage: currentPassage, range: currentRange, live: true },
      {
        message: { id: answerId, role: 'assistant', text: '' },
        passage: currentPassage,
        range: currentRange,
        pending: true,
        live: true,
        requestId,
      },
    ])

    try {
      await streamAgent(groupId, input, controller.signal, event => {
        if (signal?.aborted) return
        switch (event.type) {
          case 'start':
            started = true
            setThreadId(event.threadId)
            setPickedModel(selection)
            break
          case 'compacted':
            setSummary(event.compaction)
            break
          case 'step':
            patch(turn => ({ ...turn, steps: [...(turn.steps || []), event.text] }))
            break
          case 'delta':
            patch(turn => ({ ...turn, message: { ...turn.message, text: turn.message.text + event.text } }))
            break
          case 'artifact':
            patch(turn => ({
              ...turn,
              message: {
                ...turn.message,
                artifacts: mergeArtifact(turn.message.artifacts, event.artifact),
              },
            }))
            break
          case 'action':
            patch(turn => ({
              ...turn,
              message: {
                ...turn.message,
                actions: mergeAction(turn.message.actions, event.action),
              },
            }))
            break
          case 'evidence':
            patch(turn => ({
              ...turn,
              message: {
                ...turn.message,
                evidence: mergeEvidence(turn.message.evidence, event.evidence),
              },
            }))
            break
          case 'rewrite_preview':
            patch(turn => ({
              ...turn,
              message: { ...turn.message, preview: event.preview },
            }))
            break
          case 'done':
            finished = true
            setMeter(event.contextUsage)
            resetContext()
            patch(turn => ({
              ...turn,
              message: mergeDoneMessage(turn.message, event.message),
              passage: event.message.passage ?? turn.passage,
              range: event.message.range ?? turn.range,
              pending: false,
            }))
            break
        }
      })
    } catch (failure) {
      if (!signal?.aborted && !finished) {
        let recovered: AgentAction[] = []
        if (wbActive) {
          try {
            recovered = await fetchActionsByRequest(groupId, requestId, signal)
          } catch {
            recovered = []
          }
        }
        if (signal?.aborted) return

        if (recovered.length > 0) {
          started = true
          patch(turn => {
            let nextActions = turn.message.actions
            for (const act of recovered) nextActions = mergeAction(nextActions, act)
            return {
              ...turn,
              message: { ...turn.message, actions: nextActions },
              recoveredActions: recovered,
              pending: false,
              stopped: controller.signal.aborted,
            }
          })
          if (!controller.signal.aborted) setError(messageOf(failure))
        } else if (controller.signal.aborted) {
          patch(turn => ({ ...turn, pending: false, stopped: true }))
        } else {
          setError(messageOf(failure))
          setTurns(items =>
            items.filter(turn => turn.message.id !== answerId && (started || turn.message.id !== user.id)),
          )
        }
        setDraft(current => current || question)
        setPassage(current => current || currentPassage)
        setRange(current => current || currentRange)
        if (sentNoteIds?.length) {
          setNoteIds(current => (current.length ? current : sentNoteIds))
          setNoteLabels(current => (Object.keys(current).length ? current : savedNoteLabels))
          setIncludeNotes(savedIncludeNotes)
        }
        if (savedArtifacts.length) {
          setAttachedArtifacts(current => (current.length ? current : savedArtifacts))
        }
        setIntent(current => (current === 'rewrite' ? current : intent))
      }
    } finally {
      pending.current = null
      if (!signal?.aborted) {
        setSending(false)
        if (started || finished) void refreshHistory()
      }
    }
  }

  async function chooseModel(value: ModelSelection) {
    if (pending.current || compression.current || busySwitch.current) return
    if (!threadId) {
      setPickedModel(value)
      return
    }
    busySwitch.current = true
    setSwitchingModel(true)
    try {
      const { contextUsage, ...saved } = await change<ModelSelection & { contextUsage?: ContextUsage }>(
        `${currentGroup}/threads/${encodeURIComponent(threadId)}/model`,
        'PUT',
        value,
        { signal: lifecycle.current?.signal },
      )
      setPickedModel(saved)
      setMeter(contextUsage)
      setThreads(current =>
        current.map(thread => (thread.id === threadId ? { ...thread, selection: saved, contextUsage } : thread)),
      )
    } finally {
      busySwitch.current = false
      setSwitchingModel(false)
    }
  }

  async function compactThread() {
    if (!threadId || !context.includeHistory || compression.current || pending.current || busySwitch.current) return
    const controller = new AbortController()
    compression.current = controller
    setCompactionError('')
    setCompacting(true)
    try {
      const { contextUsage, ...value } = await change<Compaction & { contextUsage?: ContextUsage }>(
        `${currentGroup}/threads/${encodeURIComponent(threadId)}/compact`,
        'POST',
        {},
        { signal: controller.signal },
      )
      setSummary(value)
      setMeter(contextUsage)
      void refreshHistory()
    } catch (failure) {
      if (!controller.signal.aborted) setCompactionError(messageOf(failure))
    } finally {
      compression.current = null
      setCompacting(false)
    }
  }

  function showHistory() {
    setHistoryOpen(open => !open)
    void refreshHistory()
  }

  return {
    draft,
    setDraft,
    attachments,
    setAttachments,
    passage,
    range,
    attach,
    noteIds,
    noteLabels,
    attachNote,
    detachNote,
    clearNotes,
    includeNotes,
    setIncludeNotes,
    artifactIds,
    attachedArtifacts,
    attachArtifact,
    detachArtifact,
    updateTurnAction,
    addTurnArtifact,
    syncWorkbench,
    handledDestinations: handledDestinations.current,
    handledActionEvents: handledActionEvents.current,
    intent,
    setIntent,
    historyOpen,
    showHistory,
    threads,
    historyError,
    refreshHistory,
    threadId,
    turns,
    summary,
    contextWindow,
    contextTokens,
    error,
    sending,
    send,
    openThread,
    prefs,
    context,
    omit,
    setOmit,
    profile,
    selection,
    catalog,
    chooseModel,
    switchingModel,
    compactThread,
    compacting,
    compactionError,
    stopCompaction: () => compression.current?.abort(),
    cancel: () => pending.current?.abort(),
  }
}

export type AgentState = ReturnType<typeof useAgent>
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
  onOpen,
}: {
  state: AgentState
  workspace?: boolean
  onOpen: (thread: Thread) => void
}) {
  useEffect(() => {
    if (workspace) void state.refreshHistory()
  }, [workspace])
  return (
    <div className={`history-list${workspace ? ' work-history' : ''}`}>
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
          <small>{thread.messages.length} 条消息</small>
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
  closeRef,
  composerRef,
}: AgentProps) {
  const wbEnabled = Boolean(group.workbench)
  const selected = state.profile ?? model
  const ready = configured(state.profile)
  const workspace = kind === 'work'
  const localInput = useRef<HTMLTextAreaElement>(null)
  const inputRef = composerRef || localInput
  const layoutRef = useRef<HTMLDivElement>(null)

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
        <Suspense fallback={<p role="status">正在对比修改…</p>}>
          <Compare
            key={turn.message.id}
            group={group}
            passage={turn.passage}
            replacement={turn.message.replacement}
            onReplace={onReplace}
          />
        </Suspense>
      )
    )
  }

  function renderPreviewCompare(turn: Turn): ReactNode {
    return (
      turn.message.preview && (
        <Suspense fallback={<p role="status">正在对比修改…</p>}>
          <Compare
            key={turn.message.preview.id}
            group={group}
            preview={turn.message.preview}
            onApply={turn.pending ? undefined : onApply}
            onSource={onSource}
            onVisit={onVisit}
            onChanged={onChanged}
          />
        </Suspense>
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
        {workspace && <HistoryList state={state} workspace onOpen={openThread} />}
        <div className="agent-conversation">
          <Suspense fallback={<div className="transcript" role="status">正在打开会话…</div>}>
            <Transcript
              state={state}
              chapterId={chapterId}
              welcome={
                state.turns.length === 0 && (
                  <div className="agent-welcome">
                    <span className="welcome-icon">
                      <BookOpen size={23} />
                    </span>
                    <h3>{ready ? '一起读这本书' : '从读本里的问题开始'}</h3>
                    <p>
                      {ready
                        ? '可以直接问，也可以先从正文划选一段。'
                        : '读本、概念与引文现在就能打开。使用问答或改写时，再配置你的主模型。'}
                    </p>
                    {!ready && (
                      <button className="outline" onClick={onSettings}>
                        <Settings2 size={16} />
                        配置主模型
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

                    {turn.message.usage !== undefined && (
                      <small className="usage">{turn.message.usage.toLocaleString('zh-CN')} tokens</small>
                    )}
                  </article>
                )
              }}
            </Transcript>
          </Suspense>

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
              {state.catalog?.profiles.length ? (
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
