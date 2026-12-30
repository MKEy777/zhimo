import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import type { ReadingBundle, Thread } from '../shared/types.js'
import type { AgentAction, Artifact, PersonalChange, PreferenceEntry, RewriteCandidate, RewritePreview } from '../shared/workbench.js'

export interface Workbench {
  preferences(groupId: string): PreferenceEntry[]
  artifact(groupId: string, id: string): Artifact | undefined
  storeArtifact(groupId: string, threadId: string, messageId: string, value: Artifact): Artifact
  change(groupId: string, opId: string, change: PersonalChange): AgentAction
  actions(groupId: string, requestId: string): AgentAction[]
  refreshActions?(groupId: string, threads: Thread[]): Thread[]
  install(bundle: ReadingBundle): void
  remove(groupId: string): void
}

export interface AgentContext {
  db: DatabaseSync
  dataDir: string
  activeThreads?: Set<string>
  workbench?: Workbench
  preview?: (groupId: string, candidate: RewriteCandidate) => RewritePreview
  // Each call resolves a group including the latest local rewrites.
  getBundle(groupId: string): ReadingBundle | undefined
  listGroups?(): { id: string; title: string }[]
}
export type RegisterAgent = (app: FastifyInstance, context: AgentContext) => Promise<void>
