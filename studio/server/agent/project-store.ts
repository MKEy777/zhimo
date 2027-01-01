import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../annotations/schema.js'
import { hasSqlTable } from '../reading-agent/privacy.js'
import type { ProjectResult, ProjectSession } from '../../shared/agent-provider.js'
import { AgentProblem, CodexAccountChanged } from './problem.js'
import type { AgentHistoryTurn } from './provider.js'

export interface Workspace {
  id: string
  account: string
  mode: 'unbound' | 'native' | 'directory'
  project: string | null
}
export interface Conversation extends ProjectSession {
  workspace?: string
  scope: string
  thread: string | null
  anchor: string | null
  revision: number
  draft: string
}
interface Delivery {
  id: string
  text: string
  turn: string | null
  state: 'pending' | 'completed' | 'interrupted'
}

export const PROJECT_RECORDS_SQL = `
    CREATE TABLE IF NOT EXISTS agent_project (
      id TEXT PRIMARY KEY, environment TEXT NOT NULL, account TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'unbound', project TEXT,
      UNIQUE (environment, account)
    );
    CREATE TABLE IF NOT EXISTS agent_project_session (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES agent_project(id),
      kind TEXT NOT NULL, scope TEXT, title TEXT NOT NULL,
      thread TEXT UNIQUE, anchor TEXT, revision INTEGER NOT NULL DEFAULT 0, draft TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_project_main
      ON agent_project_session(workspace, kind, scope) WHERE kind != 'reading';
    CREATE TABLE IF NOT EXISTS agent_project_turn (
      position INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES agent_project_session(id),
      turn TEXT NOT NULL, messages TEXT NOT NULL, UNIQUE (session, turn)
    );
    CREATE TABLE IF NOT EXISTS agent_project_delivery (
      id TEXT NOT NULL, session TEXT NOT NULL REFERENCES agent_project_session(id),
      text TEXT NOT NULL, turn TEXT, state TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY(session, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_project_pending
      ON agent_project_delivery(session) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS agent_project_operation (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, request TEXT NOT NULL, tool TEXT NOT NULL,
      status TEXT NOT NULL, result TEXT, created INTEGER NOT NULL,
      FOREIGN KEY(session, request) REFERENCES agent_project_delivery(session, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS agent_project_operations ON agent_project_operation(session, request);
`

export const PROJECT_SCHEMA_SQL = PROJECT_RECORDS_SQL + `
    CREATE TABLE IF NOT EXISTS agent_project_writer (
      session TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL
    );
`

export function projectStore(db: DatabaseSync, environment: string) {
  db.exec(PROJECT_SCHEMA_SQL)
  const workspace = db.prepare('SELECT id, account, mode, project FROM agent_project WHERE environment = ? AND account = ?')
  const restored = hasSqlTable(db, 'restored_codex_session')
  const otherAccount = db.prepare('SELECT 1 FROM agent_project WHERE environment = ? AND account != ? LIMIT 1')
  const reserve = db.prepare('INSERT OR IGNORE INTO agent_project (id, environment, account) VALUES (?, ?, ?)')
  const bind = db.prepare("UPDATE agent_project SET mode = ?, project = ? WHERE id = ? AND mode = 'unbound'")
  const conversations = db.prepare('SELECT id, title, kind, scope, revision FROM agent_project_session WHERE workspace = ? ORDER BY rowid')
  const conversation = db.prepare('SELECT * FROM agent_project_session WHERE workspace = ? AND id = ?')
  const byScope = db.prepare('SELECT id FROM agent_project_session WHERE workspace = ? AND kind = ? AND scope = ?')
  const create = db.prepare('INSERT INTO agent_project_session (id, workspace, kind, scope, title) VALUES (?, ?, ?, ?, ?)')
  const bindThread = db.prepare('UPDATE agent_project_session SET thread = ? WHERE id = ? AND thread IS NULL')
  const saveDraft = db.prepare('UPDATE agent_project_session SET draft = ? WHERE id = ?')
  const newest = db.prepare('UPDATE agent_project_session SET anchor = ?, revision = revision + 1 WHERE id = ?')
  const bump = db.prepare('UPDATE agent_project_session SET revision = revision + 1 WHERE id = ?')
  const list = db.prepare('SELECT messages FROM agent_project_turn WHERE session = ? AND position <= ? ORDER BY position')
  const add = db.prepare('INSERT INTO agent_project_turn (session, turn, messages) VALUES (?, ?, ?)')
  const deliveries = db.prepare('SELECT * FROM agent_project_delivery WHERE session = ? AND id = ?')
  const pending = db.prepare("SELECT * FROM agent_project_delivery WHERE session = ? AND state = 'pending'")
  const start = db.prepare('INSERT INTO agent_project_delivery (id, session, text) VALUES (?, ?, ?)')
  const receipt = db.prepare('UPDATE agent_project_delivery SET turn = ? WHERE session = ? AND id = ?')
  const finish = db.prepare("UPDATE agent_project_delivery SET state = ? WHERE session = ? AND id = ? AND state = 'pending'")
  const lastCompleted = db.prepare("SELECT id FROM agent_project_delivery WHERE session = ? AND state = 'completed' ORDER BY rowid DESC LIMIT 1")
  const lock = db.prepare(`
    INSERT INTO agent_project_writer VALUES (?, ?, ?, ?)
    ON CONFLICT(session) DO UPDATE SET token = excluded.token, pid = excluded.pid, expires = excluded.expires
    WHERE agent_project_writer.expires <= ?
  `)
  const unlock = db.prepare('DELETE FROM agent_project_writer WHERE session = ? AND token = ?')
  const writer = db.prepare('SELECT token, pid FROM agent_project_writer WHERE session = ?')
  const record = db.prepare('INSERT INTO agent_project_operation VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
  const results = db.prepare(`SELECT result FROM agent_project_operation
    WHERE session = ? AND rowid <= ? AND result IS NOT NULL ORDER BY rowid DESC LIMIT 50`)

  function current(id: string, account: string) {
    const row = workspace.get(environment, account) as unknown as Workspace | undefined
    if (!row || row.id !== id) throw new CodexAccountChanged()
    return row
  }
  function detachThread(id: string) {
    withTransaction(db, () => {
      const active = pending.get(id) as unknown as Delivery | undefined
      db.prepare(`UPDATE agent_project_session SET thread = NULL, anchor = NULL, revision = revision + 1
        WHERE id = ? AND thread IS NOT NULL`).run(id)
      if (active) finish.run('interrupted', id, active.id)
    })
  }
  function detachWorkspace(workspaceId: string) {
    return withTransaction(db, () => {
      const rows = db.prepare('SELECT id, thread FROM agent_project_session WHERE workspace = ?').all(workspaceId)
      for (const row of rows) detachThread(String(row.id))
      db.prepare("UPDATE agent_project SET mode='unbound', project=NULL WHERE id=?").run(workspaceId)
      return rows.some(row => row.thread)
    })
  }

  function reconcileRestore(account: string) {
    if (!restored || !db.prepare('SELECT 1 FROM restored_codex_session WHERE checked=0 LIMIT 1').get()) return
    withTransaction(db, () => {
      const imports = db.prepare(`SELECT DISTINCT p.id, p.environment, p.account
        FROM restored_codex_session r JOIN agent_project_session s ON s.id = r.session
        JOIN agent_project p ON p.id = s.workspace WHERE r.checked=0`).all()
      for (const row of imports) {
        if (row.environment === environment && row.account === account) continue
        detachWorkspace(String(row.id))
        if (row.account === account && !workspace.get(environment, account)) {
          db.prepare('UPDATE agent_project SET environment=? WHERE id=?').run(environment, row.id)
        }
      }
      db.exec('UPDATE restored_codex_session SET checked=1 WHERE checked=0')
    })
  }

  return {
    current,
    reconcileRestore,
    restoredThread: (id: string) => restored && !!db.prepare('SELECT had_thread FROM restored_codex_session WHERE session=?').get(id)?.had_thread,
    archivedSessions() {
      if (!restored) return []
      return db.prepare(`SELECT s.id, s.kind, r.title FROM restored_codex_session r
        JOIN agent_project_session s ON s.id=r.session ORDER BY s.rowid`).all()
    },
    archivedSession(id: string) {
      if (!restored) return
      const row = db.prepare(`SELECT r.draft, r.last_turn, r.last_result, r.last_artifact, s.kind, s.scope
        FROM restored_codex_session r JOIN agent_project_session s ON s.id=r.session WHERE r.session=?`).get(id)
      if (!row) return
      return {
        draft: String(row.draft), messages: this.messages(id, Number(row.last_turn)),
        results: this.results(id, Number(row.last_result)),
        lastArtifact: Number(row.last_artifact),
        groupId: row.kind === 'reading' ? String(row.scope) : undefined,
      }
    },
    // Drop the desktop thread only. Messages, draft, receipts and evidence stay in 知墨.
    detachThread,
    detachWorkspace,
    log(session: string, request: string, tool: string, status: 'completed' | 'failed') {
      record.run(randomUUID(), session, request, tool, status, null, Date.now())
    },
    saveResult(session: string, request: string, tool: string, value: Omit<ProjectResult, 'id'>) {
      const id = createHash('sha256').update(JSON.stringify([session, request, tool, value])).digest('hex')
      const result = { id, ...value }
      const saved = record.run(id, session, request, tool, 'completed', JSON.stringify(result), Date.now())
      return { result, created: !!saved.changes }
    },
    results(session: string, through = Number.MAX_SAFE_INTEGER) {
      return results.all(session, through).reverse().map(row => JSON.parse(String(row.result)) as ProjectResult)
    },
    reserve(account: string) {
      reserve.run(randomUUID(), environment, account)
      return workspace.get(environment, account) as unknown as Workspace
    },
    bind(row: Workspace, native: string | null) {
      bind.run(native === null ? 'directory' : 'native', native, row.id)
      const saved = current(row.id, row.account)
      if (saved.project !== native) throw new AgentProblem(409, '项目绑定发生冲突，请重新打开知墨项目。')
      return saved
    },
    otherAccount: (account: string) => !!otherAccount.get(environment, account),
    sessions: (id: string) => conversations.all(id) as unknown as ProjectSession[],
    session(workspaceId: string, id: string) {
      const row = conversation.get(workspaceId, id) as unknown as Conversation | undefined
      if (!row) throw new AgentProblem(404, '找不到此知墨会话。')
      return row
    },
    create(workspaceId: string, kind: ProjectSession['kind'], scope: string, title: string) {
      return withTransaction(db, () => {
        const existing = byScope.all(workspaceId, kind, scope)
        if (kind !== 'reading' && existing.length) {
          const id = String(existing[0].id)
          if (kind === 'commission') db.prepare('UPDATE agent_project_session SET title=? WHERE id=?').run(title, id)
          return id
        }
        const id = randomUUID()
        const label = existing.length ? title + ' · ' + (existing.length + 1) : title
        create.run(id, workspaceId, kind, scope, label)
        return id
      })
    },
    bindThread: (id: string, thread: string) => bindThread.run(thread, id),
    saveDraft: (id: string, text: string) => saveDraft.run(text, id),
    messages(id: string, through = Number.MAX_SAFE_INTEGER) {
      return list.all(id, through).flatMap(row => JSON.parse(String(row.messages)) as Omit<AgentHistoryTurn['messages'][number], 'clientMessageId'>[])
    },
    pending: (id: string) => pending.get(id) as unknown as Delivery | undefined,
    completed: (id: string) => lastCompleted.get(id)?.id as string | undefined,
    delivery: (id: string, request: string) => deliveries.get(id, request) as unknown as Delivery | undefined,
    start: (id: string, request: string, text: string) => start.run(request, id, text),
    receipt: (id: string, request: string, turn: string) => receipt.run(turn, id, request),
    interrupted: (id: string, request: string) => finish.run('interrupted', id, request),
    lock(id: string) {
      const token = randomUUID()
      const now = Date.now()
      // Covers the bounded HTTP operation and provider shutdown, even across two Studio processes.
      const owner = writer.get(id)
      if (owner && owner.pid !== process.pid) {
        try { process.kill(Number(owner.pid), 0) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') unlock.run(id, owner.token)
        }
      }
      if (!lock.run(id, token, process.pid, now + 300000, now).changes) {
        throw new AgentProblem(409, '知墨正在处理此会话，请稍后重试。')
      }
      return () => { unlock.run(id, token) }
    },
    recordLocal(id: string, request: string, userText: string, assistantText: string, guidance: string[] = []) {
      withTransaction(db, () => {
        const messages = [userText, ...guidance].map(text => ({ role: 'user', text }))
        if (assistantText) messages.push({ role: 'assistant', text: assistantText })
        add.run(id, 'local:' + request, JSON.stringify(messages))
        if (!finish.run('completed', id, request).changes) throw new AgentProblem(409, '本轮结果尚未核对，草稿已保留。请先同步会话。')
        saveDraft.run('', id)
        // Keep the Codex anchor. A local turn is not a desktop-visible thread cursor.
        bump.run(id)
      })
    },
    append(id: string, turns: AgentHistoryTurn[]) {
      if (!turns.length) return
      withTransaction(db, () => {
        const active = pending.get(id) as unknown as Delivery | undefined
        for (const turn of turns) {
          const messages = turn.messages.map(({ role, text }) => ({ role, text }))
          add.run(id, turn.id, JSON.stringify(messages))
          if (active && (!active.turn || active.turn === turn.id) && turn.messages.some(message =>
            message.role === 'user' && message.text === active.text &&
            (message.clientMessageId === active.id || (!message.clientMessageId && active.turn === turn.id)))) {
            if (finish.run('completed', id, active.id).changes) saveDraft.run('', id)
          }
        }
        newest.run(turns.at(-1)!.id, id)
      })
    },
  }
}
