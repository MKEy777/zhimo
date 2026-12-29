import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { defaultAgentPreferences, type AgentPreferences } from '../../shared/types.js'
import type { Workbench } from '../contract.js'
import { AgentProblem } from './problem.js'

const legacyTurns = z.number().int().min(0).max(4)
const context = z.object({
  lookup: z.boolean(),
  includePreferences: z.boolean(),
  includeMap: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
  includePosition: z.boolean().optional(),
})
export const turnContext = z.union([
  context.extend({ includeHistory: z.boolean() }).strict(),
  context.extend({ historyTurns: legacyTurns }).strict(),
])
const fields = z.object({
  lookup: z.boolean(),
  style: z.enum(['concise', 'example', 'steps']),
  instructions: z.string().trim().max(600),
})
const preferences = z.union([
  fields.extend({ memory: z.enum(['auto', 'manual', 'off']) }).strict(),
  fields.extend({ historyTurns: legacyTurns }).strict().transform(({ historyTurns, ...value }): AgentPreferences =>
    ({ ...value, memory: historyTurns === 0 ? 'off' : 'auto' })),
])

export function modelPreferences(workbench: Workbench, groupId: string, include: boolean) {
  const entries = include ? workbench.preferences(groupId) : []
  const enabled = entries.filter(entry => entry.enabled)
  const key = include ? createHash('sha256').update(JSON.stringify(entries.map(({ id, scope, enabled, revision, text }) =>
    [id, scope, enabled, revision, enabled ? text : null]))).digest('hex') : null
  return { key, enabled }
}

export function agentPreferences(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_preferences (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL
  )`)
  const read = db.prepare('SELECT value FROM agent_preferences WHERE singleton = 1')
  const write = db.prepare('INSERT OR REPLACE INTO agent_preferences VALUES (1, ?)')
  function info(): AgentPreferences {
    const row = read.get()
    return row ? preferences.parse(JSON.parse(String(row.value))) : defaultAgentPreferences
  }
  return {
    info,
    save(body: unknown) {
      const value = preferences.safeParse(body).data
      if (!value) throw new AgentProblem(422, '请检查回答方式、历史轮数和个人偏好。')
      write.run(JSON.stringify(value))
      return value
    },
    forTurn(limit?: z.infer<typeof turnContext>): AgentPreferences {
      const saved = info()
      if (!limit) return saved
      const include = 'includeHistory' in limit ? limit.includeHistory : limit.historyTurns > 0
      // A stale client may narrow the saved scope, never widen it.
      return {
        lookup: saved.lookup && limit.lookup,
        memory: include ? saved.memory : 'off',
        style: limit.includePreferences ? saved.style : defaultAgentPreferences.style,
        instructions: limit.includePreferences ? saved.instructions : '',
      }
    },
  }
}
