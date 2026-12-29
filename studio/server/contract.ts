import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import type { ReadingBundle } from '../shared/types.js'

export interface AgentContext {
  db: DatabaseSync
  dataDir: string
  activeThreads?: Set<string>
  // Each call resolves a group including the latest local rewrites.
  getBundle(groupId: string): ReadingBundle | undefined
}
export type RegisterAgent = (app: FastifyInstance, context: AgentContext) => Promise<void>
