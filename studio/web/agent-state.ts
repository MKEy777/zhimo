import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentSelection, ProjectEvent, ProjectSession, ProjectView } from '../shared/agent-provider'
import type {
  AgentPreferences, AgentRequest, Compaction, ContextUsage, Message, ModelCatalog,
  ModelSelection, Passage, Thread, TurnContext,
} from '../shared/types'
import type { AgentAction, Artifact, EvidenceLink, PassageRange } from '../shared/workbench'
import { api, change, groupApi, messageOf, streamAgent, streamEvents } from './api'
import { libraryId } from './library'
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
  usageUnknown?: boolean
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

const toolLabels: Record<string, string> = {
  list_groups: '查看书架', get_group_map: '查阅书组地图', read_skill: '查阅阅读方法',
  find_concept: '查找概念', find_concept_relations: '分析概念关系', get_toc: '查阅目录',
  get_reading_progress: '读取阅读进度', search_sources: '检索原著', find_source: '查找出处',
  read_source_context: '回查原文', verify_citation: '核对引文', record_evidence: '保存原句',
  submit_research_result: '保存查证小结', list_preferences: '读取已授权偏好',
  get_task_status: '查看任务', inspect_materials: '检查材料', get_research_coverage: '检查覆盖',
  get_material_overview: '查看书稿', read_paragraph: '查阅读本', read_paragraphs: '查阅读本',
  search_reader: '检索读本', search_notes: '查阅笔记', list_source_images: '查看原书插图',
  open_location: '打开位置', propose_rewrite: '生成改写预览', create_artifact: '生成展示对象',
  save_personal_change: '保存个人记录', open_app_view: '准备界面入口',
}

function toolStep(name: string, status: 'running' | 'completed' | 'failed') {
  const label = toolLabels[name] ?? name
  return label + (status === 'failed' ? '未完成' : status === 'running' ? '进行中' : '完成')
}

function evidenceFromResults(results: ProjectView['current']['results']): EvidenceLink[] {
  const links: EvidenceLink[] = []
  for (const result of results ?? []) {
    for (const cite of result.citations) {
      links.push({
        label: cite.label,
        target: {
          kind: 'source', sourceId: cite.sourceId, block: cite.block,
          from: cite.offset, to: cite.offset + cite.quote.length, text: cite.quote,
        },
      })
    }
  }
  return links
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
  const [engine, setEngine] = useState<'api' | 'codex'>('api')
  const [codexTurnId, setCodexTurnId] = useState('')
  const [codexKind, setCodexKind] = useState<ProjectSession['kind']>('reading')
  const [codexReady, setCodexReady] = useState(false)
  const [codexSelection, setCodexSelection] = useState<AgentSelection>()
  const [codexNotice, setCodexNotice] = useState('')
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
  const codexWorkspace = useRef('')
  const codexRevision = useRef(0)
  const projectPath = '/api/agent/codex/project'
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
      let codexSessions: Thread[] = []
      if (codexWorkspace.current) {
        const listed = await api<{ sessions: ProjectSession[] }>(projectPath + '/' + codexWorkspace.current + '/sessions', { signal })
        codexSessions = listed.sessions.filter(item =>
          (item.kind === 'reading' || item.kind === 'commission') && item.scope === groupId).map(item => ({
          id: item.id, title: item.title, messages: item.id === threadId && engine === 'codex' ? turns.map(turn => turn.message) : [], engine: 'codex' as const,
        }))
      }
      if (!signal?.aborted && generation === currentHistory.current) setThreads([...codexSessions, ...saved.map(thread => ({ ...thread, engine: 'api' as const }))])
    } catch (failure) {
      if (!signal?.aborted && generation === currentHistory.current) setHistoryError(messageOf(failure))
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    codexWorkspace.current = ''
    setEngine('api')
    setCodexKind('reading')
    setCodexTurnId('')
    setCodexReady(false)
    return () => {
      controller.abort()
      pending.current?.abort()
      compression.current?.abort()
    }
  }, [groupId])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        // Opening the project checks the native account. API-only readers need just the local preference.
        const { saved } = await api<{ saved?: AgentSelection }>('/api/agent/codex/selection', { signal })
        if (signal.aborted || !saved) return
        const view = await change<ProjectView>(projectPath, 'POST', {}, { signal })
        if (signal.aborted) return
        codexWorkspace.current = view.workspace
        setCodexSelection(saved)
        setCodexReady(true)
        setCodexNotice(view.current.warning || '')
        void refreshHistory()
      } catch {
        if (!signal.aborted) setCodexReady(false)
      }
    })()
    return () => controller.abort()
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

  function draftKey(session = threadId) {
    const library = libraryId()
    return library && session ? `zhimo:reading:${library}:${groupId}:${session}` : ''
  }

  function rememberDraft(session: string, text: string) {
    const key = draftKey(session)
    if (!key) return
    try { localStorage.setItem(key, text) } catch { /* The server draft remains the copy that survives a new browser profile. */ }
  }

  function rememberedDraft(session: string) {
    const key = draftKey(session)
    if (!key) return ''
    try { return localStorage.getItem(key) || '' } catch { return '' }
  }

  function adoptCodex(view: ProjectView) {
    const current = view.current
    codexWorkspace.current = view.workspace
    codexRevision.current = current.revision
    setEngine('codex')
    setThreadId(current.id)
    setCodexKind(current.kind)
    setCodexTurnId('')
    const savedEvidence = evidenceFromResults(current.results)
    setTurns(fromMessages(current.messages.map((message, index) => ({
      id: current.id + ':' + index, role: message.role, text: message.text,
    }))).map((turn, index, all) => {
      const lastAssistant = all.findLastIndex(item => item.message.role === 'assistant')
      if (index !== lastAssistant) return turn
      return {
        ...turn,
        message: {
          ...turn.message,
          ...(current.artifacts?.length ? { artifacts: current.artifacts } : {}),
          ...(current.actions?.length ? { actions: current.actions } : {}),
          ...(savedEvidence.length ? { evidence: savedEvidence } : {}),
        },
      }
    }))
    setDraft(current.draft || rememberedDraft(current.id))
    setSummary(undefined)
    setMeter(undefined)
    setError(current.warning || '')
    setHistoryOpen(false)
    resetContext()
  }

  async function startCodexSession() {
    if (pending.current || compression.current || busySwitch.current) return
    if (!codexReady || !codexSelection || !codexWorkspace.current) {
      setCodexNotice('请在本机 Codex 登录并选择模型后，再开始新的精读对话。已有对话仍可继续。')
      return
    }
    resetContext()
    setError('')
    try {
      const view = await change<ProjectView>(projectPath + '/' + codexWorkspace.current + '/sessions', 'POST',
        { kind: 'reading', scope: groupId }, { signal: lifecycle.current?.signal })
      adoptCodex(view)
      void refreshHistory()
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  function startApiSession() {
    if (pending.current || compression.current || busySwitch.current) return
    resetContext()
    setEngine('api')
    setCodexKind('reading')
    setCodexTurnId('')
    setThreadId(undefined)
    setPickedModel(undefined)
    setCompactionError('')
    setTurns([])
    setAttachments([])
    attach(undefined)
    setDraft('')
    setSummary(undefined)
    setMeter(undefined)
    setError('')
    setHistoryOpen(false)
  }

  async function resumeCodex(id: string) {
    if (!codexWorkspace.current) return
    resetContext()
    setError('')
    try {
      const view = await change<ProjectView>(projectPath + '/' + codexWorkspace.current + '/sessions/' + id + '/sync',
        'POST', {}, { signal: lifecycle.current?.signal })
      adoptCodex(view)
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  function openThread(thread?: Thread) {
    if (pending.current || compression.current || busySwitch.current) return
    if (!thread) {
      if (codexReady) void startCodexSession()
      else startApiSession()
      return
    }
    if (thread.engine === 'codex') {
      void resumeCodex(thread.id)
      return
    }
    setEngine('api')
    setCodexKind('reading')
    setCodexTurnId('')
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

  async function recoverCodexReceipt(requestId: string, sawUsage: boolean) {
    const workspace = codexWorkspace.current
    const id = threadId
    if (!workspace || !id) return false
    try {
      const view = await change<ProjectView>(projectPath + '/' + workspace + '/sessions/' + id + '/sync', 'POST', {})
      if (view.current.completedRequest !== requestId) return false
      adoptCodex(view)
      if (!sawUsage) {
        setTurns(items => items.map((turn, index) => (
          index === items.length - 1 && turn.message.role === 'assistant' ? { ...turn, usageUnknown: true } : turn
        )))
      }
      rememberDraft(id, '')
      return true
    } catch {
      return false
    }
  }

  async function send(chapterId?: string, text = draft) {
    const question = text.trim()
    const currentPassage = passage ?? range?.parts[0]
    const currentRange = range?.parts.length ? range : undefined
    const codexTurn = engine === 'codex'
    if (
      pending.current ||
      compression.current ||
      busySwitch.current ||
      (!question && intent !== 'rewrite') ||
      (intent === 'rewrite' && !currentPassage) ||
      (currentRange ? currentRange.parts.reduce((sum, part) => sum + part.text.length, 0) : currentPassage?.text.length ?? 0) > MAX_RANGE_CHARS ||
      (codexTurn ? !codexReady || !codexSelection || !threadId || !codexWorkspace.current : !prefs || !selection)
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
    let receiptChecked = false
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
      if (codexTurn) {
        let received = false
        let sawUsage = false
        setCodexTurnId('')
        await streamEvents<ProjectEvent>(projectPath + '/' + codexWorkspace.current + '/sessions/' + threadId + '/send', {
          requestId, revision: codexRevision.current, text: input.question, selection: codexSelection,
          ...(codexKind === 'reading' ? { reading: {
            intent, ...(input.chapterId ? { chapterId: input.chapterId } : {}),
            ...(currentPassage ? { passage: currentPassage } : {}),
            ...(currentRange ? { range: currentRange } : {}),
            ...(sentNoteIds ? { noteIds: sentNoteIds } : {}),
            includeHistory: context.includeHistory, includeNotes: Boolean(context.includeNotes),
          } } : {}),
        }, controller.signal, event => {
          if (signal?.aborted) return
          if (event.type === 'delta') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, text: turn.message.text + event.text } }))
          } else if (event.type === 'message' && event.phase === 'answer') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, text: event.text } }))
          } else if (event.type === 'tool') {
            started = true
            const step = toolStep(event.tool, event.status)
            const label = toolLabels[event.tool] ?? event.tool
            patch(turn => {
              const steps = [...(turn.steps || [])]
              if (steps.at(-1)?.startsWith(label)) steps[steps.length - 1] = step
              else steps.push(step)
              return { ...turn, steps }
            })
          } else if (event.type === 'usage' && Number.isFinite(event.usage.totalTokens)) {
            sawUsage = true
            patch(turn => ({ ...turn, message: { ...turn.message, usage: event.usage.totalTokens }, usageUnknown: false }))
          } else if (event.type === 'turn') {
            setCodexTurnId(event.turnId)
          } else if (event.type === 'evidence') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, evidence: mergeEvidence(turn.message.evidence, event.evidence) } }))
          } else if (event.type === 'action') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, actions: mergeAction(turn.message.actions, event.action) } }))
          } else if (event.type === 'artifact') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, artifacts: mergeArtifact(turn.message.artifacts, event.artifact) } }))
          } else if (event.type === 'rewrite_preview') {
            started = true
            patch(turn => ({ ...turn, message: { ...turn.message, preview: event.preview } }))
          } else if (event.type === 'synced') {
            codexRevision.current = event.view.current.revision
            received = event.view.current.completedRequest === requestId
          } else if (event.type === 'done') {
            finished = event.status === 'completed' && received
            setCodexTurnId('')
            patch(turn => ({
              ...turn, pending: false, stopped: event.status !== 'completed',
              usageUnknown: !sawUsage,
            }))
            if (finished) {
              resetContext()
              rememberDraft(threadId!, '')
            }
          }
        })
        if (!finished && !signal?.aborted) {
          receiptChecked = true
          finished = await recoverCodexReceipt(requestId, sawUsage)
        }
        if (!finished) throw Error('请同步对话，核对上次发送的结果。')
      } else await streamAgent(groupId, input, controller.signal, event => {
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
      if (codexTurn && !signal?.aborted && !finished && !receiptChecked) {
        finished = await recoverCodexReceipt(requestId, false)
      }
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
    if (engine === 'codex') {
      startApiSession()
      setPickedModel(value)
      return
    }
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

  useEffect(() => {
    if (engine !== 'codex' || !threadId || !codexWorkspace.current || pending.current) return
    rememberDraft(threadId, draft)
    const handle = window.setTimeout(() => {
      const workspace = codexWorkspace.current
      if (!workspace || pending.current) return
      void change(projectPath + '/' + workspace + '/sessions/' + threadId + '/draft', 'PUT', { text: draft }).catch(() => {})
    }, 400)
    return () => window.clearTimeout(handle)
  }, [draft, engine, threadId])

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
    engine,
    codexReady,
    codexSelection,
    codexNotice,
    startCodexSession,
    startApiSession,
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
    codexTurnId,
    steer: async (text: string) => {
      const workspace = codexWorkspace.current
      const extra = text.trim()
      if (engine !== 'codex' || !codexTurnId || !threadId || !workspace || !extra) return
      try {
        await change(projectPath + '/' + workspace + '/sessions/' + threadId + '/control', 'POST',
          { action: 'steer', turnId: codexTurnId, text: extra })
      } catch (failure) {
        setError(messageOf(failure))
        throw failure
      }
    },
    openCommissionSession: async (scope: string) => {
      if (pending.current || compression.current || busySwitch.current) return
      if (!codexReady || !codexSelection || !codexWorkspace.current) {
        setCodexNotice('请在本机 Codex 登录并选择模型后，再打开委托对话。')
        return
      }
      resetContext()
      setError('')
      try {
        const view = await change<ProjectView>(projectPath + '/' + codexWorkspace.current + '/sessions', 'POST',
          { kind: 'commission', scope }, { signal: lifecycle.current?.signal })
        adoptCodex(view)
        void refreshHistory()
      } catch (failure) {
        setError(messageOf(failure))
      }
    },
    cancel: () => {
      const workspace = codexWorkspace.current
      if (engine === 'codex' && codexTurnId && threadId && workspace) {
        void change(projectPath + '/' + workspace + '/sessions/' + threadId + '/control', 'POST',
          { action: 'interrupt', turnId: codexTurnId }).catch(failure => setError(messageOf(failure)))
        return
      }
      pending.current?.abort()
    },
  }
}

export type AgentState = ReturnType<typeof useAgent>
