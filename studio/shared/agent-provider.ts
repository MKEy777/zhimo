import type { Citation } from './types.js'
import type { AgentAction, Artifact, EvidenceLink, RewritePreview } from './workbench.js'

export type ComputerMode = 'readonly' | 'ask' | 'review' | 'full'
export interface ComputerApproval {
  id: string
  turnId: string
  kind: 'command' | 'file' | 'permissions'
  detail: string
  reason?: string
}

export interface AgentModel {
  fast?: boolean
  id: string
  label: string
  efforts: string[]
  defaultEffort?: string
  isDefault: boolean
}

export interface AgentSelection {
  model: string
  effort?: string
}

export type AgentCatalog =
  | { state: 'missing' | 'signed-out' | 'unsupported-login'; version?: string }
  | { state: 'ready'; version: string; models: AgentModel[] }

export type AgentSettings = AgentCatalog & { saved?: AgentSelection; projects?: boolean }

export interface AgentUsage {
  threadTotal?: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

// The adapter keeps provider-native IDs and raw diagnostics on the server.
export type AgentEvent =
  | { type: 'start'; selection: AgentSelection }
  | { type: 'delta'; item: number; text: string }
  | { type: 'message'; item: number; text: string; phase: 'progress' | 'answer' }
  | { type: 'usage'; usage: AgentUsage }
  | { type: 'done'; status: 'completed' | 'interrupted' }
  | { type: 'error'; error: string; code?: string }

export const codexTrialModel = 'gpt-6-luna'
export const codexAccountChanged = 'codex-account-changed'

export interface ProjectSession {
  id: string
  title: string
  kind: 'shelf' | 'commission' | 'reading'
  scope?: string
  revision?: number
}

export interface ProjectView {
  workspace: string
  name: string
  mode: 'native' | 'directory'
  otherAccount: boolean
  sessions: ProjectSession[]
  customized?: string[]
  current: ProjectSession & {
    groupId?: string
    commissionId?: string
    revision: number
    messages: { role: 'user' | 'assistant'; text: string }[]
    draft: string
    pending: boolean
    completedRequest?: string
    results?: ProjectResult[]
    artifacts?: Artifact[]
    actions?: AgentAction[]
    warning?: string
    reconnect?: boolean
  }
}

export interface ProjectResult {
  id: string
  title: string
  summary?: string
  citations: (Citation & { book: string })[]
}

export interface ProjectMemory {
  text: string
  revision: string
}

export type ProjectEvent = AgentEvent
  | { type: 'approval'; approval: ComputerApproval }
  | { type: 'synced'; view: ProjectView; requestId?: string }
  | { type: 'tool'; tool: string; status: 'running' | 'completed' | 'failed' }
  | { type: 'result'; result: ProjectResult }
  | { type: 'turn'; turnId: string; controlKey?: string }
  | { type: 'evidence'; evidence: EvidenceLink }
  | { type: 'action'; action: AgentAction }
  | { type: 'rewrite_preview'; preview: RewritePreview }
  | { type: 'artifact'; artifact: Artifact }
