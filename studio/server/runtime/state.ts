import type { ResearchActivity, ResearchCoverage, ResearchTask, ResearchTaskSummary } from '../../shared/research.js'
import { AgentProblem } from '../agent/problem.js'
import { conflict, digest, type Job, type Store } from '../commission/store.js'

export const CODEX_USAGE_SQL = `
    CREATE TABLE IF NOT EXISTS research_codex_turn (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, unit TEXT NOT NULL, request TEXT NOT NULL,
      request_hash TEXT NOT NULL, thread_hash TEXT NOT NULL, turn_hash TEXT,
      confirmed INTEGER NOT NULL DEFAULT 0, usage INTEGER,
      PRIMARY KEY(job, work, request)
    );`

export function initRuntime(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS research_unit (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL,
      task TEXT NOT NULL, output TEXT, invalid TEXT NOT NULL,
      PRIMARY KEY(job, work, id)
    );
    CREATE INDEX IF NOT EXISTS research_unit_history ON research_unit(job, work);
    CREATE INDEX IF NOT EXISTS research_unit_progress ON research_unit(
      job, work, scope, json_extract(task, '$.stage'), json_extract(task, '$.status'), id
    );
    CREATE INDEX IF NOT EXISTS research_unit_status ON research_unit(job, work, json_extract(task, '$.status'));
    CREATE TABLE IF NOT EXISTS research_request (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, unit TEXT NOT NULL, id TEXT NOT NULL,
      unknown INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(job, work, unit)
    );
    ${CODEX_USAGE_SQL}
    CREATE TABLE IF NOT EXISTS research_repair (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, section TEXT NOT NULL, requests INTEGER NOT NULL,
      PRIMARY KEY(job, work, section)
    );
    CREATE TABLE IF NOT EXISTS research_activity (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, at INTEGER NOT NULL, unit TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS research_activity_work ON research_activity(job, work);
    CREATE TABLE IF NOT EXISTS research_coverage (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, scope TEXT NOT NULL, coverage TEXT NOT NULL,
      PRIMARY KEY(job, work)
    );
  `)
  const hasUnknownColumn = () => store.db.prepare('PRAGMA table_info(research_request)').all().some(column => column.name === 'unknown')
  if (!hasUnknownColumn()) store.transaction(() => {
    // Requests left by an older process cannot be confirmed by this process.
    if (!hasUnknownColumn()) store.db.exec('ALTER TABLE research_request ADD COLUMN unknown INTEGER NOT NULL DEFAULT 1')
  })
  const hasReplies = () => Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='research_reply'").get())
  if (!hasReplies()) store.transaction(() => {
    if (hasReplies()) return
    store.db.exec(`
      CREATE TABLE research_reply (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
        work TEXT NOT NULL, unit TEXT NOT NULL, call INTEGER NOT NULL, round INTEGER NOT NULL,
        turns INTEGER NOT NULL, request_hash TEXT NOT NULL, body BLOB,
        PRIMARY KEY(job, work, unit, call, round)
      );
      INSERT OR IGNORE INTO research_request (job, work, unit, id, unknown)
      SELECT u.job, u.work, u.id, lower(hex(randomblob(16))), 1
      FROM research_unit u JOIN commission c ON c.id=u.job
      WHERE u.work=json_extract(c.state, '$.work.taskId') AND u.output IS NULL
        AND json_extract(c.state, '$.status') IN ('running', 'preparing', 'paused')
        AND json_extract(u.task, '$.status') IN ('running', 'paused', 'failed')
        AND json_extract(u.task, '$.usage')>0
        AND json_extract(u.task, '$.attempts')>json_array_length(u.invalid);
    `)
  })
}

export type InvalidKind = 'length' | 'evidence' | 'speaker' | 'shape'
export interface UnitRecord {
  scope: string
  fingerprint: string
  task: ResearchTask
  output?: string
  invalid: InvalidKind[]
}

export function key(job: Job) { return [job.id, job.work.taskId] as const }

export function jobScope(job: Job, outline: boolean) {
  return digest([job.work.sourceFingerprint, job.work.ocrProfile, job.work.profile, job.skill?.name,
    job.skill?.version, outline, outline ? undefined : job.outlineVersion])
}

function decodeUnit(row: Record<string, unknown>): UnitRecord {
  return { scope: String(row.scope), fingerprint: String(row.fingerprint), task: JSON.parse(String(row.task)),
    output: typeof row.output === 'string' ? row.output : undefined, invalid: JSON.parse(String(row.invalid)) }
}

export function readUnit(store: Store, job: Job, id: string) {
  const row = store.db.prepare('SELECT scope, fingerprint, task, output, invalid FROM research_unit WHERE job=? AND work=? AND id=?')
    .get(...key(job), id)
  if (row) return decodeUnit(row)
}

export function writeUnit(store: Store, job: Job, record: UnitRecord) {
  const { task, scope, fingerprint, output, invalid } = record
  store.db.prepare(`INSERT INTO research_unit VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(job, work, id) DO UPDATE SET scope=excluded.scope, fingerprint=excluded.fingerprint,
      task=excluded.task, output=excluded.output, invalid=excluded.invalid`)
    .run(...key(job), task.id, scope, fingerprint, JSON.stringify(task), output ?? null, JSON.stringify(invalid))
}

function displayStatus(job: Job, status: ResearchTask['status']) {
  if (status === 'running' || status === 'queued' || status === 'paused') {
    if (job.status === 'cancelled' || job.status === 'paused') return job.status
  }
  return status
}

function displayTask(job: Job, row: Record<string, unknown>) {
  const task: ResearchTask = JSON.parse(String(row.task))
  task.status = displayStatus(job, task.status)
  return task
}

export function listTasks(store: Store, job: Job): ResearchTask[] {
  return store.db.prepare('SELECT task FROM research_unit WHERE job=? AND work=? ORDER BY rowid')
    .all(...key(job)).map(row => displayTask(job, row))
}

/** Polling a long book should not serialize every finished chunk and its dependencies. */
export function taskSummary(store: Store, job: Job, limit: number): ResearchTaskSummary {
  const query = key(job)
  const counts: ResearchTaskSummary['counts'] = {}
  let total = 0
  const stats = store.db.prepare(`SELECT json_extract(task, '$.status') AS status, count(*) AS n
    FROM research_unit WHERE job=? AND work=? GROUP BY json_extract(task, '$.status')`).all(...query)
  for (const row of stats) {
    const status = displayStatus(job, row.status as ResearchTask['status'])
    counts[status] = (counts[status] ?? 0) + Number(row.n)
    total += Number(row.n)
  }
  const recent = `SELECT json_remove(task, '$.dependsOn') AS task FROM research_unit WHERE job=? AND work=?`
  const active: ResearchTask[] = []
  for (const status of ['running', 'paused', 'queued', 'failed'] as const) {
    const shown = displayStatus(job, status)
    if (!counts[shown] || shown === 'queued' || shown === 'cancelled' || active.length >= 5) continue
    const rows = store.db.prepare(recent + ` AND json_extract(task, '$.status')=? ORDER BY rowid DESC LIMIT ?`)
      .all(...query, status, 5 - active.length)
    active.push(...rows.map(row => displayTask(job, row)))
  }
  const history = limit ? store.db.prepare(recent + ' ORDER BY rowid DESC LIMIT ?')
    .all(...query, limit).map(row => displayTask(job, row)) : []
  const parentIds = [...new Set([...active, ...history].flatMap(task => task.parentId ?? []))]
  const parents = parentIds.length ? store.db.prepare(`SELECT id, json_extract(task, '$.label') AS label
    FROM research_unit WHERE job=? AND work=? AND id IN (SELECT value FROM json_each(?))`)
    .all(...query, JSON.stringify(parentIds)) : []
  return { total, counts, active, history, parents: Object.fromEntries(parents.map(row => [row.id, String(row.label)])) }
}

export function listActivity(store: Store, job: Job, limit = -1): ResearchActivity[] {
  const rows = store.db.prepare(`SELECT at, unit AS taskId, kind, message FROM research_activity
    WHERE job=? AND work=? ORDER BY rowid DESC LIMIT ?`).all(...key(job), limit)
  return rows.map(row => ({ at: Number(row.at), taskId: String(row.taskId), kind: row.kind as ResearchActivity['kind'], message: String(row.message) }))
}

export function activity(store: Store, job: Job, taskId: string, kind: ResearchActivity['kind'], message: string) {
  store.db.prepare('INSERT INTO research_activity VALUES (?, ?, ?, ?, ?, ?)').run(...key(job), Date.now(), taskId, kind, message)
}

export function getCoverage(store: Store, job: Job): ResearchCoverage {
  const row = store.db.prepare('SELECT coverage FROM research_coverage WHERE job=? AND work=? AND scope=?')
    .get(...key(job), jobScope(job, false))
  return row ? JSON.parse(String(row.coverage)) : { books: [], gaps: [], incomplete: false }
}

export function writeCoverage(store: Store, job: Job, coverage: ResearchCoverage) {
  store.db.prepare(`INSERT INTO research_coverage VALUES (?, ?, ?, ?)
    ON CONFLICT(job, work) DO UPDATE SET scope=excluded.scope, coverage=excluded.coverage`)
    .run(...key(job), jobScope(job, false), JSON.stringify(coverage))
}

export const pendingMessage = '上次模型请求没有确认结果，请明确继续后重试。'

export function hasPending(store: Store, job: Job): boolean {
  return Boolean(store.db.prepare('SELECT 1 FROM research_request WHERE job=? AND work=? LIMIT 1').get(...key(job)))
}

export function pendingFor(store: Store, job: Job, id: string) {
  return store.db.prepare('SELECT id FROM research_request WHERE job=? AND work=? AND unit=?').get(...key(job), id)?.id
}

export function hasUnknownRequest(store: Store, job: Job) {
  return Boolean(store.db.prepare('SELECT 1 FROM research_request WHERE job=? AND work=? AND unknown=1 LIMIT 1').get(...key(job)))
}

export function beginRequest(store: Store, job: Job, unit: string, id: string) {
  store.db.prepare('INSERT INTO research_request (job, work, unit, id, unknown) VALUES (?, ?, ?, ?, 0)').run(...key(job), unit, id)
}

export function markUnknown(store: Store, job: Job, unit: string, id: string) {
  store.db.prepare('UPDATE research_request SET unknown=1 WHERE job=? AND work=? AND unit=? AND id=?').run(...key(job), unit, id)
}

export function endRequest(store: Store, job: Job, unit: string, id: string) {
  store.db.prepare('DELETE FROM research_request WHERE job=? AND work=? AND unit=? AND id=?').run(...key(job), unit, id)
}

export interface SavedReply {
  call: number
  round: number
  turns: number
  requestHash: string
  body: Uint8Array | null
}

export function readReplies(store: Store, job: Job, unit: string): SavedReply[] {
  const rows = store.db.prepare(`SELECT call, round, turns, request_hash AS requestHash, body FROM research_reply
    WHERE job=? AND work=? AND unit=? ORDER BY call, round`).all(...key(job), unit)
  return rows.map(row => ({ call: Number(row.call), round: Number(row.round), turns: Number(row.turns),
    requestHash: String(row.requestHash), body: row.body instanceof Uint8Array ? row.body : null }))
}

export function writeReply(store: Store, job: Job, unit: string, reply: SavedReply) {
  store.db.prepare('INSERT INTO research_reply VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(...key(job), unit, reply.call, reply.round, reply.turns, reply.requestHash, reply.body)
}

export function discardReplies(store: Store, job: Job, unit: string, from?: Pick<SavedReply, 'call' | 'round'>) {
  store.db.prepare('DELETE FROM research_reply WHERE job=? AND work=? AND unit=? AND (call, round)>=(?, ?)')
    .run(...key(job), unit, from?.call ?? 0, from?.round ?? 0)
}

export function recoveryUnits(store: Store, job: Job, explicit: boolean) {
  const outlining = job.status === 'preparing' || job.status === 'paused' && job.stage === 'outline'
  // Deep reading can legitimately return an empty window. Retry those windows
  // only when the book aggregate could not produce a pack and the user resumes.
  const rows = store.db.prepare(`WITH RECURSIVE
    units AS MATERIALIZED (
      SELECT id, json_extract(task, '$.parentId') AS parent, json_extract(task, '$.status') AS status,
        json_extract(task, '$.role') AS role,
        CASE WHEN ? AND json_extract(task, '$.stage')='evidence' AND json_extract(task, '$.role')='supervisor'
          AND json_extract(output, '$.coverage.bookId')=json_extract(task, '$.bookId')
          AND COALESCE(json_type(output, '$.pack'), 'null')='null' THEN 1 ELSE 0 END AS empty_book,
        CASE WHEN ? AND json_extract(task, '$.role') IN ('researcher', 'rereader')
          AND json_type(output, '$.claims')='array' AND json_type(output, '$.citations')='array'
          AND (json_array_length(output, '$.claims')=0 OR json_array_length(output, '$.citations')=0)
          THEN 1 ELSE 0 END AS empty_evidence
      FROM research_unit WHERE job=? AND work=? AND scope=?
    ), blank_branch(id) AS (
      SELECT id FROM units WHERE status='completed' AND empty_book=1
      UNION SELECT units.id FROM units JOIN blank_branch ON units.parent=blank_branch.id
    ), reopen(id) AS (
      SELECT id FROM units WHERE role<>'repairer' AND (status IN ('failed', 'paused', 'running', 'queued')
        OR (? AND (status='skipped' OR (empty_evidence=1 AND id IN (SELECT id FROM blank_branch)))))
      UNION SELECT units.parent FROM units JOIN reopen ON units.id=reopen.id WHERE units.parent IS NOT NULL
    ) SELECT units.id FROM units JOIN reopen USING (id) WHERE units.role<>'repairer'`)
    .all(Number(explicit), Number(explicit), ...key(job), jobScope(job, outlining), Number(explicit))
  return new Set(rows.map(row => String(row.id)))
}

export function clearPending(store: Store, job: Job, bookId?: string): void {
  if (terminalJob(job)) return
  const reopen = recoveryUnits(store, job, true)
  if (bookId || job.skippedBooks?.length) {
    for (const id of reopen) {
      const owner = readUnit(store, job, id)?.task.bookId
      if (bookId ? owner !== bookId : owner && job.skippedBooks?.includes(owner)) reopen.delete(id)
    }
  }
  if (!reopen.size && !hasPending(store, job) &&
      !store.db.prepare('SELECT 1 FROM research_reply WHERE job=? AND work=? AND body IS NULL').get(...key(job))) return
  const clear = () => {
    // An explicit retry can repeat a refused or otherwise unrecordable
    // final response. Earlier tool calls still have to match on replay.
    store.db.prepare(`DELETE FROM research_reply AS r WHERE job=? AND work=? AND body IS NULL
      AND NOT EXISTS (SELECT 1 FROM research_reply later
        WHERE later.job=r.job AND later.work=r.work AND later.unit=r.unit AND (later.call,later.round)>(r.call,r.round))`)
      .run(...key(job))
    store.db.prepare(`UPDATE research_unit SET task=json_set(task, '$.status', 'paused') WHERE job=? AND work=? AND id IN
      (SELECT unit FROM research_request WHERE job=? AND work=?)`).run(...key(job), ...key(job))
    store.db.prepare('DELETE FROM research_request WHERE job=? AND work=?').run(...key(job))
    const reset = store.db.prepare(`UPDATE research_unit AS u SET output=NULL,
      invalid=CASE WHEN EXISTS (SELECT 1 FROM research_reply r WHERE r.job=u.job AND r.work=u.work AND r.unit=u.id)
        THEN invalid ELSE '[]' END,
      task=json_set(json_remove(task, '$.error'), '$.status', 'queued') WHERE job=? AND work=? AND id=?`)
    for (const id of reopen) reset.run(...key(job), id)
  }
  // An action may already be saving the resumed commission in this transaction.
  if (store.db.isTransaction) clear()
  else store.save(job, clear)
}

export function repairCount(store: Store, job: Job, section: string) {
  return Number(store.db.prepare('SELECT requests FROM research_repair WHERE job=? AND work=? AND section=?')
    .get(...key(job), section)?.requests ?? 0)
}

export function countRepair(store: Store, job: Job, section: string) {
  store.db.prepare(`INSERT INTO research_repair VALUES (?, ?, ?, 1)
    ON CONFLICT(job, work, section) DO UPDATE SET requests=requests+1`).run(...key(job), section)
}

const stageDetail: Record<ResearchTask['stage'], string> = {
  outline: '正在拟定研究计划…', evidence: '正在查阅并比对原著…', link: '正在整理研究发现之间的关系…',
  write: '正在撰写研究正文…', verify: '正在逐项核对正文和出处…', publish: '正在汇总可发布的内容…',
}

export function progress(store: Store, job: Job, record: UnitRecord) {
  const { task, scope } = record
  const stages = Object.keys(stageDetail) as ResearchTask['stage'][]
  const rows = store.db.prepare(`SELECT json_extract(task, '$.stage') AS stage, json_extract(task, '$.status') AS status,
    count(*) AS count FROM research_unit WHERE job=? AND work=? AND scope=? AND id<>? GROUP BY stage, status`)
    .all(...key(job), scope, task.id)
  let total = 0
  let completed = 0
  let latest = -1
  let running = -1
  for (const row of [...rows, { stage: task.stage, status: task.status, count: 1 }]) {
    const count = Number(row.count)
    const index = stages.indexOf(row.stage as ResearchTask['stage'])
    latest = Math.max(latest, index)
    total += count
    if (row.status === 'running') running = Math.max(running, index)
    if (row.status === 'completed' || row.status === 'skipped') completed += count
  }
  const stage = stages[running < 0 ? latest : running]
  return { stage, total, completed, detail: stageDetail[stage] }
}

export function activeJob(job: Job) {
  return job.status === 'running' || job.status === 'preparing'
}

export function terminalJob(job: Job) {
  return job.status === 'cancelled' || job.status === 'published'
}

/** Write to the current revision. Never replace the runner's snapshot with an external action. */
export function latestJob(store: Store, job: Job) {
  try {
    const latest = store.get(job.id)
    if (latest.work.taskId !== job.work.taskId) return
    return latest.revision === job.revision ? job : latest
  } catch (error) {
    if (!(error instanceof AgentProblem && error.status === 404)) throw error
  }
}

export function ensureActive(store: Store, job: Job, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!activeJob(job) || latestJob(store, job) !== job) conflict()
}
