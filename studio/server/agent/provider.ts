import type { AgentCatalog, AgentEvent, AgentSelection, ComputerMode, ComputerApproval } from '../../shared/agent-provider.js'
import { z } from 'zod'

export const codexSelection = z.object({
  model: z.string().trim().min(1).max(200),
  effort: z.string().trim().min(1).max(40).optional(),
}).strict()

// Only the server resolves a library's project. A browser never supplies a path or a native thread ID.
export interface AgentProject {
  id: string | null
  directory: string
  accountKey: string
}

export interface ProjectBinding {
  key: string
  name: string
  directory: string
  accountKey: string
  // undefined means not created yet, null means directory-only compatibility.
  id?: string | null
}

// A Studio-owned stdio service scoped to this session. Never accept this from HTTP.
export interface AgentToolGateway {
  name: string
  command: string
  args: readonly string[]
  tools: readonly string[]
  // Passed to a private stdio bridge via the process environment, never in argv.
  channel?: string
}

export interface AgentHistoryTurn {
  id: string
  messages: { role: 'user' | 'assistant'; text: string; clientMessageId?: string }[]
}

export interface AgentHistorySync {
  readPage(cursor?: string, direction?: 'asc' | 'desc'): Promise<{
    turns: AgentHistoryTurn[]
    nextCursor?: string
    unsuccessful?: string[]
  }>
}

export type AgentOpen = {
  mode?: ComputerMode
  fast?: boolean
  approve?: (request: ComputerApproval) => Promise<boolean>
  selection: AgentSelection
  instructions: string
  title?: string
  gateway?: AgentToolGateway
  signal?: AbortSignal
} & ({ project?: undefined; threadId?: never; temporary?: never }
  | { project: AgentProject; threadId?: string; temporary?: false }
  | { project: AgentProject; threadId?: never; temporary: true })

export interface AgentInput {
  clientMessageId: string
  text: string
}

export interface AgentSession {
  readonly threadId: string
  readonly history?: AgentHistorySync
  readonly activeTurnId?: string
  verifyOwner?(): Promise<void>
  send(input: AgentInput, emit: (event: AgentEvent) => void, signal?: AbortSignal): Promise<void>
  steer(expectedTurnId: string, input: AgentInput): Promise<void>
  updateSettings?(expectedTurnId: string, selection: AgentSelection, fast: boolean): Promise<boolean>
  compact?(signal?: AbortSignal): Promise<void>
  interrupt(expectedTurnId: string): Promise<void>
  close(): Promise<void>
}

export interface AgentProvider {
  readonly id: string
  readonly environmentKey?: string
  bindProject?(binding: ProjectBinding, signal?: AbortSignal): Promise<AgentProject>
  readHistory?<T>(project: AgentProject, threadId: string, read: (history: AgentHistorySync) => Promise<T>, signal?: AbortSignal): Promise<T>
  discover(signal?: AbortSignal): Promise<AgentCatalog & { accountKey?: string }>
  open(options: AgentOpen): Promise<AgentSession>
}
