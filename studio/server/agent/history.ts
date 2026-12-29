import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Compaction, Message, ModelSelection, Thread } from '../../shared/types.js'
import { hasSqlTable } from '../reading-agent/privacy.js'
import { AgentProblem } from './problem.js'
import type { NativeState } from './session.js'

export interface Conversation {
  compaction?: Compaction
  isolated?: boolean
  turns: { id: number; user: Message; assistant: Message; isolated?: boolean; preferenceContext?: string }[]
}

// Keep the marker in the existing transcript row so backup and restore preserve isolation.
type LocalMessage = Message & { localOnly?: boolean; preferenceContext?: string }
function readAssistant(value: SQLOutputValue) {
  const { localOnly, preferenceContext, ...message } = JSON.parse(String(value)) as LocalMessage
  return { message, localOnly, preferenceContext }
}

function messagesFrom(row: Record<string, SQLOutputValue>): Message[] {
  const user = JSON.parse(String(row.user)) as Message
  return row.assistant ? [user, readAssistant(row.assistant).message] : [user]
}

export function threadHistory(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_thread (
      group_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, last_turn INTEGER NOT NULL,
      PRIMARY KEY(group_id, id)
    );
    CREATE INDEX IF NOT EXISTS agent_thread_order ON agent_thread (group_id, last_turn DESC);
    CREATE TABLE IF NOT EXISTS agent_turn (
      id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      user TEXT NOT NULL, assistant TEXT,
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    );
    CREATE INDEX IF NOT EXISTS agent_turn_thread ON agent_turn (group_id, thread_id, id);
    CREATE TABLE IF NOT EXISTS agent_compaction (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, through_id INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(group_id, thread_id),
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    );
    CREATE TABLE IF NOT EXISTS agent_pi_session (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, selection TEXT NOT NULL,
      value TEXT, summary TEXT,
      PRIMARY KEY(group_id, thread_id),
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    );
  `)
  const insertThread = db.prepare('INSERT INTO agent_thread VALUES (?, ?, ?, 0)')
  const findThread = db.prepare('SELECT id FROM agent_thread WHERE group_id = ? AND id = ?')
  const insertTurn = db.prepare('INSERT INTO agent_turn (group_id, thread_id, user) VALUES (?, ?, ?)')
  const touchThread = db.prepare('UPDATE agent_thread SET last_turn = ? WHERE group_id = ? AND id = ?')
  const completeTurn = db.prepare('UPDATE agent_turn SET assistant = ? WHERE id = ? AND group_id = ? AND thread_id = ?')
  const listThreads = db.prepare(`
    SELECT t.id, t.title, coalesce(p.summary, c.value) AS summary, p.selection, json_extract(p.value, '$.contextUsage') AS context_usage FROM agent_thread t
    LEFT JOIN agent_compaction c ON c.group_id = t.group_id AND c.thread_id = t.id
    LEFT JOIN agent_pi_session p ON p.group_id = t.group_id AND p.thread_id = t.id
    WHERE t.group_id = ? ORDER BY t.last_turn DESC
  `)
  const listTurns = db.prepare('SELECT user, assistant, thread_id FROM agent_turn WHERE group_id = ? ORDER BY id')
  const readSummary = db.prepare('SELECT through_id, value FROM agent_compaction WHERE group_id = ? AND thread_id = ?')
  const readNative = db.prepare('SELECT selection, value FROM agent_pi_session WHERE group_id = ? AND thread_id = ?')
  const updateSelection = db.prepare(`
    INSERT INTO agent_pi_session(group_id, thread_id, selection) VALUES (?, ?, ?)
    ON CONFLICT(group_id, thread_id) DO UPDATE SET selection = excluded.selection
  `)
  const writeNative = db.prepare(`
    INSERT INTO agent_pi_session VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(group_id, thread_id) DO UPDATE SET selection = excluded.selection, value = excluded.value, summary = excluded.summary
  `)
  const completedTurns = db.prepare(`
    SELECT id, user, assistant FROM agent_turn WHERE group_id = ? AND thread_id = ? AND id > ? AND assistant IS NOT NULL
    ORDER BY id DESC LIMIT ?
  `)

  function saveNative(groupId: string, threadId: string, state: NativeState) {
    writeNative.run(groupId, threadId, JSON.stringify(state.selection), JSON.stringify(state),
      state.compaction ? JSON.stringify(state.compaction) : null)
  }
  return {
    list(groupId: string): Thread[] {
      const threads = new Map<string, Thread>()
      for (const row of listThreads.all(groupId)) {
        const id = String(row.id)
        const thread: Thread = { id, title: String(row.title), messages: [] }
        if (row.summary) thread.compaction = JSON.parse(String(row.summary))
        if (row.selection) thread.selection = JSON.parse(String(row.selection))
        if (row.context_usage) thread.contextUsage = JSON.parse(String(row.context_usage))
        threads.set(id, thread)
      }
      for (const row of listTurns.iterate(groupId)) threads.get(String(row.thread_id))?.messages.push(...messagesFrom(row))
      return [...threads.values()]
    },
    assertThread(groupId: string, threadId: string) {
      if (!findThread.get(groupId, threadId)) throw new AgentProblem(404, '在当前书组找不到这段会话。')
    },
    context(groupId: string, threadId: string, legacyLimit?: number): Conversation {
      // An old client requesting a bounded tail must not receive a summary from before that tail.
      const row = legacyLimit === undefined ? readSummary.get(groupId, threadId) : undefined
      const turns = completedTurns.all(groupId, threadId, row?.through_id ?? 0, legacyLimit ?? -1).reverse()
      return {
        compaction: row && JSON.parse(String(row.value)),
        turns: turns.map(item => {
          const { message, localOnly, preferenceContext } = readAssistant(item.assistant)
          return { id: Number(item.id), user: JSON.parse(String(item.user)), assistant: message, isolated: localOnly, preferenceContext }
        }),
      }
    },
    canAttachArtifact(groupId: string, artifactId: string, currentPreferences?: string | null): boolean {
      if (!hasSqlTable(db, 'agent_artifact')) return true
      const row = db.prepare(`
        SELECT t.assistant FROM agent_artifact a
        LEFT JOIN agent_turn t ON t.group_id = a.group_id AND t.thread_id = a.thread_id
          AND json_extract(t.assistant, '$.id') = a.message_id
        WHERE a.group_id = ? AND a.id = ?
      `).get(groupId, artifactId)
      if (!row?.assistant) return false
      const { localOnly, preferenceContext } = readAssistant(row.assistant)
      return !localOnly && (!preferenceContext || preferenceContext === currentPreferences)
    },
    native(groupId: string, threadId: string): NativeState | undefined {
      const row = readNative.get(groupId, threadId)
      return row?.value ? JSON.parse(String(row.value)) : undefined
    },
    selection(groupId: string, threadId: string): ModelSelection | undefined {
      const row = readNative.get(groupId, threadId)
      return row ? JSON.parse(String(row.selection)) : undefined
    },
    select(groupId: string, threadId: string, selection: ModelSelection) {
      updateSelection.run(groupId, threadId, JSON.stringify(selection))
    },
    saveNative,
    start(groupId: string, threadId: string | undefined, user: Message, selection: ModelSelection) {
      const id = threadId ?? randomUUID()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (!threadId) {
          const title = [...user.text.replace(/\s+/gu, ' ')].slice(0, 60).join('')
          insertThread.run(groupId, id, title)
        }
        const turnId = insertTurn.run(groupId, id, JSON.stringify(user)).lastInsertRowid
        touchThread.run(turnId, groupId, id)
        updateSelection.run(groupId, id, JSON.stringify(selection))
        db.exec('COMMIT')
        return { id, turnId }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    finish(
      groupId: string,
      threadId: string,
      turnId: number | bigint,
      message: Message,
      state: NativeState,
      isolated?: boolean,
      preferenceContext?: string,
    ) {
      db.exec('BEGIN IMMEDIATE')
      try {
        completeTurn.run(JSON.stringify({ ...message, localOnly: isolated || undefined, preferenceContext }), turnId, groupId, threadId)
        saveNative(groupId, threadId, state)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    finishReceiptOnly(groupId: string, threadId: string, turnId: number | bigint, message: Message) {
      completeTurn.run(JSON.stringify({ ...message, localOnly: true }), turnId, groupId, threadId)
    },
  }
}
