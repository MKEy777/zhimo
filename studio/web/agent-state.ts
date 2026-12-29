import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentPreferences, AgentRequest, Compaction, ContextUsage, Message, ModelCatalog,
  ModelSelection, Passage, Thread, TurnContext,
} from '../shared/types'
import type { AgentAction, Artifact, EvidenceLink, PassageRange } from '../shared/workbench'
import { api, change, groupApi, messageOf, streamAgent } from './api'
import { fetchActionsByRequest } from './workbench/api'
import { requestsNoteLookup } from '../shared/note-intent'

// The conversation lives with the reader even when neither panel is mounted.
export const MAX_RANGE_CHARS = 12_000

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
