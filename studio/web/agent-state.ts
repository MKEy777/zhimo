import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { AgentSelection, ProjectEvent, ProjectSession, ProjectView } from '../shared/agent-provider'
import { useComputer } from './computer-mode'
import { sameFollowUpTarget, useFollowUps, type FollowUp, type FollowUpTarget } from './follow-ups'
import type { ComposerSkill } from './skill-menu'
import type { SettingsProps } from './settings'
import type {
  AgentPreferences, AgentRequest, Compaction, ContextUsage, Message, ModelCatalog,
  ModelSelection, Passage, Thread, TurnContext,
} from '../shared/types'
import type { AgentAction, Artifact, EvidenceLink, PassageRange } from '../shared/workbench'
import { api, change, controlCodexTurn, groupApi, isCodexAccountChanged, messageOf, streamAgent, streamEvents,
  type CodexTurnControl } from './api'
import { refreshCodexCatalog } from './codex-catalog'
import { libraryId } from './library'
import { fetchActionsByRequest } from './workbench/api'
import { requestsNoteLookup } from '../shared/note-intent'

// The conversation lives with the reader even when neither panel is mounted.
export const MAX_RANGE_CHARS = 12_000
type ReadingDraft = Omit<AgentRequest, 'requestId' | 'threadId' | 'selection'> & { context: TurnContext }

function isReadingDraft(value: unknown): value is ReadingDraft {
  if (!value || typeof value !== 'object') return false
  const draft = value as Partial<ReadingDraft>
  return typeof draft.question === 'string' && (draft.intent === 'ask' || draft.intent === 'rewrite') &&
    !!draft.context && typeof draft.context.includeHistory === 'boolean'
}

export type Turn = {
  message: Message
  passage?: Passage
  range?: PassageRange
  steps?: string[]
  pending?: boolean
  stopped?: boolean
  live?: boolean
  requestId?: string
  guided?: boolean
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
  workbench = false,
  codex?: SettingsProps['codex'],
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
  const [chosenEngine, setEngine] = useState<'api' | 'codex'>()
  const defaultEngine = codex ? 'codex' : 'api'
  const engine = chosenEngine ?? defaultEngine
  const [codexTurnId, setCodexTurnId] = useState('')
  const [codexKind, setCodexKind] = useState<ProjectSession['kind']>('reading')
  const [codexReady, setCodexReady] = useState(false)
  const [codexTarget, setCodexTarget] = useState<FollowUpTarget>()
  const [accountChanged, setAccountChanged] = useState(false)
  const [checkingAccount, setCheckingAccount] = useState(false)
  const [pickedCodex, setPickedCodex] = useState<AgentSelection>()
  const codexSelection = pickedCodex ?? codex?.saved
  const computer = useComputer()
  const [skill, setSkill] = useState<ComposerSkill>()
  useEffect(() => { setPickedCodex(undefined); computer.reset() }, [codex?.saved, groupId])
  const [codexNotice, setCodexNotice] = useState('')
  const [pickedModel, setPickedModel] = useState<ModelSelection>()
  const [switchingModel, setSwitchingModel] = useState(false)
  const [turnNotice, setTurnNotice] = useState('')
  const [steering, setSteering] = useState(false)
  const steeringRequest = useRef(false)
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

  const includeHistory = Boolean((threadId || engine === 'codex') && prefs && prefs.memory !== 'off' && !omit.history)
  const context: TurnContext = wbActive
    ? {
        lookup: Boolean(prefs?.lookup && !omit.lookup),
        includeMap: Boolean(prefs?.lookup && !omit.lookup && !omit.map),
        includeNotes: Boolean(prefs?.lookup && !omit.lookup &&
          (noteIds.length > 0 || (includeNotes ?? requestsNoteLookup(draft)))),
        includePosition: Boolean(!omit.position),
        includeHistory,
        includePreferences: Boolean(prefs && !omit.preferences),
      }
    : {
        lookup: Boolean(prefs?.lookup && !omit.lookup),
        includeHistory,
        includePreferences: Boolean(prefs && !omit.preferences),
      }

  const profile = catalog?.profiles.find(item => item.id === (pickedModel?.profileId || catalog.defaultId))
  const selection = pickedModel ?? (profile ? { profileId: profile.id, thinking: profile.defaultThinking } : undefined)
  const contextWindow = engine === 'api' ? profile?.contextWindow ?? meter?.contextWindow : undefined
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
  const turnControl = useRef<CodexTurnControl>(undefined)
  const codexWorkspace = useRef('')
  const codexRevision = useRef(0)
  const projectPath = '/api/agent/codex/project'
  const compression = useRef<AbortController | null>(null)
  const lifecycle = useRef<AbortController | null>(null)
  const currentHistory = useRef(0)
  const currentGroup = groupApi(groupId)
  const followUps = useFollowUps<ReadingDraft>(
    'reading:' + groupId,
    engine === 'codex' ? codexTarget : undefined,
    engine !== 'codex' || !codexReady || !codexSelection || accountChanged || sending || compacting || switchingModel || steering || checkingAccount,
    isReadingDraft,
    entry => send(undefined, entry.text, entry),
  )
  const restoreQueuedReading = useEffectEvent((view: ProjectView) => {
    if (engine !== 'codex' || threadId || busySwitch.current || pending.current) return
    const session = followUps.restoreSession(view.workspace, id => view.sessions.some(item =>
      item.id === id && (item.kind === 'commission' || (item.kind === 'reading' && item.scope === groupId))))
    if (session) void resumeCodex(session)
  })
  const queuedReading = followUps.elsewhere && followUps.restoreSession(codexWorkspace.current, id => id !== threadId)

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
      if (!signal?.aborted && generation === currentHistory.current) {
        setHistoryError(messageOf(failure))
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
      }
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    codexWorkspace.current = ''
    turnControl.current = undefined
    setSkill(undefined)
    setEngine(undefined)
    setCodexKind('reading')
    setCodexTurnId('')
    setCodexReady(false)
    setCodexTarget(undefined)
    setAccountChanged(false)
    return () => {
      controller.abort()
      pending.current?.abort()
      compression.current?.abort()
    }
  }, [groupId])

  useEffect(() => {
    setCodexReady(false)
    setCodexNotice(codex?.issue ?? '')
    if (!codex?.saved) return
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        const view = await change<ProjectView>(projectPath, 'POST', {}, { signal })
        if (signal.aborted) return
        if (codexWorkspace.current && codexWorkspace.current !== view.workspace) {
          setCodexReady(true)
          setAccountChanged(true)
          setCodexNotice('检测到 Codex 已换号。切回原账号可继续此会话。')
          return
        }
        const opening = !codexWorkspace.current
        codexWorkspace.current = view.workspace
        setCodexReady(true)
        setAccountChanged(false)
        setCodexNotice(view.current.warning || '')
        if (opening) restoreQueuedReading(view)
        void refreshHistory()
      } catch (failure) {
        if (!signal.aborted) setCodexNotice(messageOf(failure))
      }
    })()
    return () => controller.abort()
  }, [groupId, codex?.saved, codex?.issue])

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

  function adoptCodex(view: ProjectView, keepDraft = false) {
    const current = view.current
    codexWorkspace.current = view.workspace
    codexRevision.current = current.revision
    const conversation = { workspace: view.workspace, session: current.id }
    followUps.reconcile(conversation, current.completedRequest)
    setCodexTarget(conversation)
    setAccountChanged(false)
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
    if (!keepDraft) setDraft(current.draft || rememberedDraft(current.id))
    setSummary(undefined)
    setMeter(undefined)
    setError(current.warning || '')
    setHistoryOpen(false)
    if (!keepDraft) resetContext()
  }

  function startSession(next: 'api' | 'codex', keepDraft = false) {
    if (pending.current || compression.current || busySwitch.current) return
    setCodexTarget(undefined)
    setTurnNotice('')
    if (!keepDraft) {
      resetContext()
      setAttachments([])
      attach(undefined)
      setDraft('')
    }
    computer.reset()
    setPickedCodex(undefined)
    setSkill(undefined)
    setEngine(next)
    setCodexKind('reading')
    setCodexTurnId('')
    setThreadId(undefined)
    setPickedModel(undefined)
    setCompactionError('')
    setTurns([])
    setSummary(undefined)
    setMeter(undefined)
    setError('')
    setHistoryOpen(false)
  }

  async function openCurrentAccount() {
    if (pending.current || compression.current || busySwitch.current || steeringRequest.current) return
    const signal = lifecycle.current?.signal
    busySwitch.current = true
    setCheckingAccount(true)
    let view: ProjectView
    try {
      view = await change<ProjectView>(projectPath, 'POST', {}, { signal })
      signal?.throwIfAborted()
    } catch (failure) {
      if (!signal?.aborted) setError(messageOf(failure))
      return
    } finally {
      busySwitch.current = false
      setCheckingAccount(false)
    }
    if (view.workspace !== codexWorkspace.current) {
      if (engine === 'codex' && threadId) rememberDraft(threadId, draft)
      startSession('codex')
      codexWorkspace.current = view.workspace
      codexRevision.current = 0
      setThreads(current => current.filter(item => item.engine !== 'codex'))
      void refreshCodexCatalog(true).catch(() => undefined)
    }
    setCodexReady(true)
    setAccountChanged(false)
    setCodexNotice(view.current.warning || '')
    setError('')
    void refreshHistory()
  }

  async function resumeCodex(id: string, keepDraft = false) {
    const workspace = codexWorkspace.current
    const signal = lifecycle.current?.signal
    if (!workspace || pending.current || compression.current || busySwitch.current || steeringRequest.current) return false
    busySwitch.current = true
    setCheckingAccount(true)
    if (!keepDraft) {
      setTurnNotice('')
      computer.reset()
      setPickedCodex(undefined)
      setSkill(undefined)
      resetContext()
    }
    setError('')
    try {
      const view = await change<ProjectView>(projectPath + '/' + workspace + '/sessions/' + id + '/sync', 'POST', {}, { signal })
      if (signal?.aborted) return false
      if (view.workspace !== workspace || view.current.id !== id) throw Error('精读会话与发送目标不匹配。请重新同步。')
      adoptCodex(view, keepDraft)
      if (view.current.pending && !view.current.warning) setError('上次发送的结果尚待核对，请稍后同步对话。')
      return !view.current.pending && !view.current.warning
    } catch (failure) {
      if (!signal?.aborted) {
        setError(messageOf(failure))
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
      }
      return false
    } finally {
      busySwitch.current = false
      setCheckingAccount(false)
    }
  }

  async function resumeFollowUps() {
    const target = codexTarget
    if (target?.session && !accountChanged && await resumeCodex(target.session, true)) followUps.resume(target)
  }

  function openThread(thread?: Thread) {
    if (pending.current || compression.current || busySwitch.current) return
    if (!thread) {
      startSession(defaultEngine)
      return
    }
    if (thread.engine === 'codex') {
      void resumeCodex(thread.id)
      return
    }
    setTurnNotice('')
    computer.reset()
    setPickedCodex(undefined)
    setSkill(undefined)
    setEngine('api')
    setCodexTarget(undefined)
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

  async function recoverCodexReceipt(workspace: string | undefined, id: string | undefined, requestId: string, sawUsage: boolean,
    signal?: AbortSignal) {
    if (!workspace || !id) return false
    try {
      const view = await change<ProjectView>(projectPath + '/' + workspace + '/sessions/' + id + '/sync', 'POST', {}, { signal })
      if (signal?.aborted || view.workspace !== workspace || view.current.id !== id || view.current.completedRequest !== requestId) return false
      adoptCodex(view, true)
      if (!sawUsage) {
        setTurns(items => items.map((turn, index) => (
          index === items.length - 1 && turn.message.role === 'assistant' ? { ...turn, usageUnknown: true } : turn
        )))
      }
      rememberDraft(id, '')
      return true
    } catch (failure) {
      if (!signal?.aborted && isCodexAccountChanged(failure)) setAccountChanged(true)
      return false
    }
  }

  function composeMessage(chapterId: string | undefined, text: string): ReadingDraft | undefined {
    const question = text.trim()
    const currentPassage = passage ?? range?.parts[0]
    const currentRange = range?.parts.length ? range : undefined
    const length = currentRange ? currentRange.parts.reduce((sum, part) => sum + part.text.length, 0) : currentPassage?.text.length ?? 0
    if ((!question && intent !== 'rewrite') || (intent === 'rewrite' && !currentPassage) || length > MAX_RANGE_CHARS) return
    return {
      question: question || '请把选中的文字改写得更清楚。',
      intent,
      chapterId: currentRange?.parts[0]?.chapterId || currentPassage?.chapterId || chapterId,
      passage: currentPassage, range: currentRange,
      ...(wbActive && context.includeNotes && noteIds.length ? { noteIds: [...noteIds] } : {}),
      ...(wbActive && artifactIds.length ? { artifactIds: [...artifactIds] } : {}),
      context,
    }
  }

  function queueMessage(chapterId?: string) {
    const message = composeMessage(chapterId, draft)
    if (engine !== 'codex' || !codexTarget || !pending.current || steeringRequest.current || !message) return
    if (!followUps.enqueue(message.question, message)) return
    setDraft('')
    setSkill(undefined)
    attach(undefined)
    resetContext()
  }

  async function send(chapterId?: string, text = draft, queued?: FollowUp<ReadingDraft>) {
    const message = queued ? { ...queued.data, question: queued.text } : composeMessage(chapterId, text)
    const codexTurn = engine === 'codex'
    const target = codexTurn ? queued?.target ?? codexTarget ?? { workspace: codexWorkspace.current, session: threadId } : undefined
    const workspace = target?.workspace
    let sessionId = codexTurn ? target?.session : threadId
    if (
      !message ||
      pending.current ||
      compression.current ||
      busySwitch.current ||
      steeringRequest.current ||
      (queued && !sameFollowUpTarget(target, codexTarget)) ||
      (codexTurn ? !codexReady || !codexSelection || !workspace : !prefs || !selection)
    ) {
      return
    }
    const controller = new AbortController()
    const signal = lifecycle.current?.signal
    pending.current = controller
    if (target) setCodexTarget(target)
    const requestId = queued?.id ?? crypto.randomUUID()
    const { question, intent, passage: currentPassage, range: currentRange,
      noteIds: sentNoteIds, context: turnContext } = message
    const savedNoteLabels = { ...noteLabels }
    const savedArtifacts = [...attachedArtifacts]
    const savedIncludeNotes = includeNotes

    const input: AgentRequest = { ...message, requestId, threadId, selection }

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
    let interrupted = false
    let receiptChecked = false
    const patch = (update: (turn: Turn) => Turn) =>
      setTurns(items => items.map(turn => (turn.message.id === answerId ? update(turn) : turn)))

    setSending(true)
    setTurnNotice('')
    setError('')
    if (!queued) {
      setSkill(undefined)
      setDraft('')
      attach(undefined)
      if (codexTurn) resetContext()
    }
    setTurns(current => [
      ...current.filter(turn => turn.requestId !== requestId),
      { message: user, passage: currentPassage, range: currentRange, live: true, requestId },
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
      if (codexTurn && target) {
        let received = false
        let sawUsage = false
        const answerItems = new Map<number, string>()
        function renderAnswer() {
          const text = [...answerItems].sort(([left], [right]) => left - right).map(([, value]) => value).join('\n')
          patch(turn => ({ ...turn, message: { ...turn.message, text } }))
        }
        turnControl.current = undefined
        setCodexTurnId('')
        // Opening the reader or changing the model must not create blank sessions.
        const sessions = projectPath + '/' + workspace + '/sessions'
        if (!sessionId) {
          const view = await change<ProjectView>(sessions, 'POST', { kind: 'reading', scope: groupId }, { signal: controller.signal })
          if (signal?.aborted) return
          if (view.workspace !== workspace) throw Error('精读会话与发送目标不匹配。请重新同步。')
          sessionId = target.session = view.current.id
          codexRevision.current = view.current.revision
          setThreadId(sessionId)
        }
        const sessionPath = sessions + '/' + sessionId
        const controlPath = sessionPath + '/control'
        await streamEvents<ProjectEvent>(sessionPath + '/send', {
          requestId, revision: codexRevision.current, text: input.question, selection: codexSelection, ...computer.options,
          ...(codexKind === 'reading' ? { reading: {
            intent, ...(input.chapterId ? { chapterId: input.chapterId } : {}),
            ...(currentPassage ? { passage: currentPassage } : {}),
            ...(currentRange ? { range: currentRange } : {}),
            ...(sentNoteIds ? { noteIds: sentNoteIds } : {}),
            includeHistory: turnContext.includeHistory, includeNotes: Boolean(turnContext.includeNotes),
          } } : {}),
        }, controller.signal, event => {
          if (signal?.aborted) return
          if (event.type === 'approval') {
            computer.request(event.approval, { path: controlPath, id: event.approval.turnId, controlKey: turnControl.current?.controlKey })
          } else if (event.type === 'delta') {
            started = true
            answerItems.set(event.item, (answerItems.get(event.item) ?? '') + event.text)
            renderAnswer()
          } else if (event.type === 'message') {
            if (event.phase === 'answer') {
              started = true
              answerItems.set(event.item, event.text)
              renderAnswer()
            } else if (answerItems.delete(event.item)) renderAnswer()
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
            turnControl.current = { path: controlPath, id: event.turnId, controlKey: event.controlKey }
            setCodexTurnId(event.turnId)
            setAccountChanged(false)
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
            received = (event.requestId ?? event.view.current.completedRequest) === requestId
            if (received && !turnControl.current && !answerItems.size) {
              // The same request may already have been handled before the tab was refreshed.
              adoptCodex(event.view, true)
            }
          } else if (event.type === 'done') {
            finished = event.status === 'completed' && received
            interrupted = event.status === 'interrupted'
            turnControl.current = undefined
            setCodexTurnId('')
            patch(turn => ({
              ...turn, pending: false, stopped: event.status !== 'completed',
              usageUnknown: !sawUsage,
            }))
            if (finished && !queued) rememberDraft(sessionId!, '')
          }
        })
        if (!finished && !interrupted && !signal?.aborted) {
          receiptChecked = true
          finished = await recoverCodexReceipt(workspace, sessionId, requestId, sawUsage, signal)
        }
        if (!finished && !interrupted) throw Error('请同步对话，核对上次发送的结果。')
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
        finished = await recoverCodexReceipt(workspace, sessionId, requestId, false, signal)
      }
      if (!signal?.aborted && !finished) {
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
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
        if (!queued) {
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
      }
    } finally {
      pending.current = null
      turnControl.current = undefined
      computer.clear()
      if (!signal?.aborted) {
        if (target && !finished) followUps.pause(target)
        setCodexTurnId('')
        setSending(false)
        if (started || finished || interrupted) void refreshHistory()
      }
    }
    return finished || interrupted
  }

  async function chooseModel(value: ModelSelection) {
    if (pending.current || compression.current || busySwitch.current) return
    if (engine === 'codex') {
      startSession('api', true)
      setPickedModel(value)
      return
    }
    if (!threadId) {
      setPickedModel(value)
      return
    }
    busySwitch.current = true
    setSwitchingModel(true)
    setError('')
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
    } catch (failure) {
      if (lifecycle.current && !lifecycle.current.signal.aborted) setError(messageOf(failure))
      throw failure
    } finally {
      busySwitch.current = false
      setSwitchingModel(false)
    }
  }

  const completedTurns = turns.filter(turn => turn.message.role === 'assistant' && !turn.pending && !turn.stopped).length
  const canCompact = Boolean(threadId && context.includeHistory && (engine === 'codex'
    ? codexReady && codexSelection && completedTurns > 0
    : completedTurns - (summary?.turns ?? 0) >= 2))

  async function compactThread() {
    if (!canCompact || !threadId || compression.current || pending.current || busySwitch.current) return
    const controller = new AbortController()
    const signal = controller.signal
    compression.current = controller
    setCompactionError('')
    setTurnNotice('')
    setCompacting(true)
    try {
      if (engine === 'codex') {
        const { revision } = await change<{ compacted: true; revision: number }>(
          `${projectPath}/${codexWorkspace.current}/sessions/${threadId}/compact`, 'POST',
          { revision: codexRevision.current, selection: codexSelection }, { signal })
        codexRevision.current = revision
      } else {
        const { contextUsage, ...value } = await change<Compaction & { contextUsage?: ContextUsage }>(
          `${currentGroup}/threads/${encodeURIComponent(threadId)}/compact`, 'POST', {}, { signal },
        )
        setSummary(value)
        setMeter(contextUsage)
      }
      setTurnNotice('上下文已压缩。')
      void refreshHistory()
    } catch (failure) {
      if (!controller.signal.aborted) {
        setCompactionError(messageOf(failure))
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
      }
    } finally {
      compression.current = null
      setCompacting(false)
    }
  }

  async function chooseCodex(choice: AgentSelection, fast: boolean) {
    if (compression.current || busySwitch.current || (engine !== 'codex' && pending.current)) return
    if (engine !== 'codex') startSession('codex', true)
    setPickedCodex(choice)
    computer.setFast(fast)
    if (!pending.current) return
    const control = turnControl.current
    setTurnNotice('已为下一轮选择模型。')
    if (!control) return
    busySwitch.current = true
    setSwitchingModel(true)
    try {
      const { accepted } = await controlCodexTurn<{ accepted: boolean }>(control,
        { action: 'model', selection: choice, fast }, { signal: lifecycle.current?.signal })
      if (accepted) setTurnNotice('模型设置已更新，将用于本轮后续推理和下一轮。')
    } catch (failure) {
      if (!lifecycle.current?.signal.aborted) setTurnNotice(`${messageOf(failure)} 已为下一轮保留选择。`)
    } finally {
      busySwitch.current = false
      setSwitchingModel(false)
    }
  }

  async function steer(text: string) {
    const control = turnControl.current
    const extra = text.trim()
    if (!control || !extra || extra.length > 4000 || steeringRequest.current) return
    steeringRequest.current = true
    setSteering(true)
    setError('')
    try {
      await controlCodexTurn(control, { action: 'steer', text: extra }, { signal: lifecycle.current?.signal })
      setDraft(current => current === text ? '' : current)
      const message: Message = { id: crypto.randomUUID(), role: 'user', text: extra }
      setTurns(items => {
        const answer = items.findLastIndex(turn => turn.message.role === 'assistant')
        return items.toSpliced(answer < 0 ? items.length : answer, 0, { message, live: true, guided: true })
      })
    } catch (failure) {
      if (!lifecycle.current?.signal.aborted) setError(messageOf(failure))
    } finally {
      steeringRequest.current = false
      setSteering(false)
    }
  }

  function showHistory() {
    setHistoryOpen(open => !open)
    void refreshHistory()
  }

  useEffect(() => {
    const workspace = codexWorkspace.current
    if (engine !== 'codex' || !threadId || !workspace || pending.current) return
    rememberDraft(threadId, draft)
    const handle = window.setTimeout(() => {
      if (codexWorkspace.current !== workspace || pending.current) return
      void change(projectPath + '/' + workspace + '/sessions/' + threadId + '/draft', 'PUT', { text: draft }).catch(() => {})
    }, 400)
    return () => window.clearTimeout(handle)
  }, [draft, engine, threadId, sending])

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
    computer, skill, setSkill,
    chooseCodex,
    turns,
    summary,
    contextWindow,
    contextTokens,
    error,
    sending,
    send,
    followUps, queueMessage, resumeFollowUps, steering, steer, turnNotice, accountChanged, checkingAccount, openCurrentAccount,
    openQueuedReading: engine === 'codex' && queuedReading ? () => void resumeCodex(queuedReading) : undefined,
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
    canCompact,
    compacting,
    compactionError,
    stopCompaction: () => compression.current?.abort(),
    codexTurnId,
    openCommissionSession: async (scope: string) => {
      if (pending.current || compression.current || busySwitch.current) return
      if (!codexReady || !codexSelection || !codexWorkspace.current) {
        setCodexNotice('请在本机 Codex 登录并选择模型后，再打开委托对话。')
        return
      }
      computer.reset()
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
      const control = turnControl.current
      const controller = pending.current
      followUps.pause()
      if (control) {
        void controlCodexTurn(control, { action: 'interrupt' }).catch(failure => {
          if (pending.current === controller) controller?.abort()
          setError(messageOf(failure))
        })
        return
      }
      controller?.abort()
    },
  }
}

export type AgentState = ReturnType<typeof useAgent>
