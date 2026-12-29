import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  estimateTokens, getLatestCompactionEntry, type FileEntry, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { normalizeContext, type AssistantMessage, type UserMessage } from '@earendil-works/pi-ai'
import type { Compaction, ContextUsage, Message, ModelSelection } from '../../shared/types.js'
import { formatSelectionText } from '../reading-agent/selection.js'
import type { Conversation } from './history.js'
import { streamSimple, type ModelConnection } from './model.js'

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
export interface NativeState {
  entries: FileEntry[]
  /** This projection was constructed without local-only turns. */
  isolated?: boolean
  preferenceContext?: string | null
  selection: ModelSelection
  compaction?: Compaction
  contextUsage?: ContextUsage
}

export function assistantEntry(text: string, connection: ModelConnection): AssistantMessage {
  const model = connection.model
  return { role: 'assistant', content: [{ type: 'text', text }], api: model.api, provider: model.provider,
    model: model.id, stopReason: 'stop', usage: emptyUsage, timestamp: Date.now() }
}

function userHistoryContent(user: Message): string {
  const selectionText = formatSelectionText(user.range) ?? user.passage?.text
  return selectionText ? JSON.stringify({ 用户请求: user.text, 选中文字: selectionText }) : user.text
}

export function nativeManager(directory: string, connection: ModelConnection, history: Conversation, state?: NativeState) {
  // Pi appends into the supplied entry list. A live turn must own its projection.
  if (state) return SessionManager.inMemory(directory, undefined, structuredClone(state.entries))
  const manager = SessionManager.inMemory(directory)
  if (history.compaction) manager.appendCompaction(history.compaction.summary, null, 0)
  for (const { user, assistant } of history.turns) {
    manager.appendMessage({ role: 'user', content: userHistoryContent(user), timestamp: Date.now() })
    manager.appendMessage(assistantEntry(assistant.text, connection))
  }
  return manager
}

export function modelHistory(history: Conversation, preferenceContext?: string | null): Conversation {
  const turns = history.turns.filter(turn => !turn.isolated && (!turn.preferenceContext || turn.preferenceContext === preferenceContext))
  return turns.length === history.turns.length ? history : { turns, isolated: true }
}

export function saveNative(manager: SessionManager, selection: ModelSelection, key: string, contextUsage?: ContextUsage): NativeState {
  // Provider output can echo authorization. Do not retain it in Pi's raw message or tool entries.
  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') return key ? value.replaceAll(key, '〔凭据已隐藏〕') : value
    if (Array.isArray(value)) return value.map(scrub)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, scrub(value)]))
    return value
  }
  const entries = manager.getEntries().map(entry => {
    if (entry.type === 'compaction') return { ...entry, summary: scrub(entry.summary) as string }
    if (entry.type !== 'message') return entry
    const message = entry.message
    if (message.role === 'assistant' || message.role === 'toolResult') {
      return { ...entry, message: { ...message, content: scrub(message.content), ...('errorMessage' in message ? { errorMessage: scrub(message.errorMessage) } : {}) } } as typeof entry
    }
    return entry
  })
  const latest = getLatestCompactionEntry(entries)
  let compaction: Compaction | undefined
  if (latest) {
    const cutoff = latest.firstKeptEntryId ? entries.findIndex(item => item.id === latest.firstKeptEntryId) : entries.indexOf(latest)
    const turns = entries.slice(0, cutoff).filter(item => item.type === 'message' && item.message.role === 'assistant' && item.message.stopReason === 'stop').length
    compaction = { summary: latest.summary, turns, ...(latest.usage?.totalTokens ? { usage: latest.usage.totalTokens } : {}) }
  }
  const header = manager.getHeader()
  return { entries: header ? [header, ...entries] : entries, selection, compaction, contextUsage }
}

export function measureContext(manager: SessionManager, contextWindow: number, reported?: number | null): ContextUsage {
  const tokens = reported ?? manager.buildSessionProjection().messages.reduce((sum, message) => sum + estimateTokens(message), 0)
  return { tokens, contextWindow }
}

export function recordModel(manager: SessionManager, provider: string, modelId: string, selection: ModelSelection) {
  const branch = manager.buildSessionContext()
  if (branch.model?.provider !== provider || branch.model?.modelId !== modelId) manager.appendModelChange(provider, modelId)
  if (branch.thinkingLevel !== selection.thinking) manager.appendThinkingLevelChange(selection.thinking)
}

export async function openNativeSession(input: {
  directory: string; connection: ModelConnection; selection: ModelSelection; manager: SessionManager;
  signal: AbortSignal; systemPrompt: string; tools?: ToolDefinition[]; automatic: boolean; manualCompaction?: boolean; beforeProvider?(): void;
}) {
  const { directory, connection, manager, selection, signal, systemPrompt, tools = [], automatic } = input
  const runtime = await ModelRuntime.create({
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    credentials: { read: async () => undefined, list: async () => [], modify: async (_id, edit) => edit(undefined), delete: async () => {} },
  })
  try {
    runtime.registerProvider(connection.model.provider, {
      api: 'openai-completions', baseUrl: connection.model.baseUrl, apiKey: 'zhimo-transport',
      models: [connection.model],
      streamSimple: (_model, context, options) => {
        input.beforeProvider?.()
        return streamSimple(connection.model, normalizeContext({ messages: context.messages.map(message => {
          if (message.role !== 'system' || !message.sections || !('cwd' in message.sections)) return message
          const { cwd: _localPath, ...sections } = message.sections
          return { ...message, sections }
        }) }), {
          ...options, ...connection.options, signal: options?.signal, maxTokens: Math.min(options?.maxTokens ?? connection.model.maxTokens, connection.model.maxTokens),
        })
      },
    })
    const window = connection.model.contextWindow
    const projected = manager.buildSessionProjection().messages
    const lastQuestion = projected.findLastIndex(message => message.role === 'user')
    const keepLatestTurn = lastQuestion < 0 ? 1 : Math.max(1, projected.slice(lastQuestion).reduce((total, message) => total + estimateTokens(message), 0))
    const settings = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false },
      compaction: { enabled: automatic, reserveTokens: connection.model.maxTokens + Math.min(2048, Math.floor(window / 8)),
        // Pi estimates the retained tail from character count. A smaller tail
        // leaves room for Chinese text whose actual token count can be higher.
        keepRecentTokens: input.manualCompaction ? keepLatestTurn : Math.min(20000, Math.floor(window / 10)) } })
    // Keep the initialized, empty discovery result. Only the host supplies resources.
    const loader = new class extends DefaultResourceLoader {
      override getSystemPrompt() { return systemPrompt }
    }({
      cwd: directory, agentDir: directory, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    })
    recordModel(manager, connection.model.provider, connection.model.id, selection)
    const { session } = await createAgentSession({ cwd: directory, agentDir: directory, modelRuntime: runtime,
      resourceLoader: loader, settingsManager: settings, sessionManager: manager, model: connection.model,
      thinkingLevel: selection.thinking, tools: tools.map(tool => tool.name), customTools: tools })
    signal.throwIfAborted()
    function abort() { session.abortCompaction(); void session.abort().catch(() => undefined) }
    signal.addEventListener('abort', abort, { once: true })
    return { session, dispose() { signal.removeEventListener('abort', abort); session.dispose(); runtime.dispose() } }
  } catch (error) {
    runtime.dispose()
    throw error
  }
}

export function appendDetachedTurn(manager: SessionManager, user: UserMessage, assistant: AssistantMessage) {
  manager.appendMessage(user)
  manager.appendMessage(assistant)
}
