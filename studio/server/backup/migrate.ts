import type { DatabaseSync } from 'node:sqlite'
import type { PausedOnRestoreInfo } from '../../shared/backup.js'
import type { Job } from '../commission/store.js'
import { AgentProblem } from '../agent/problem.js'
import { ensureAnnotationTables } from '../annotations/schema.js'
import { PROJECT_SCHEMA_SQL } from '../agent/project-store.js'
import { ensureRewriteTables } from '../rewrites/schema.js'
import { ensureWorkbenchTables } from '../workbench/schema.js'

export interface MigrationStep {
  version: number
  name: string
  apply(db: DatabaseSync): void
}

export interface MigrationReport {
  appliedVersions: number[]
  skippedVersions: number[]
  currentVersion: number
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some(row => row.name === column)
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
}

export const WORKBENCH_MIGRATION: MigrationStep = {
  version: 4,
  name: 'workbench-and-reader-revisions',
  apply(db) {
    ensureAnnotationTables(db)
    ensureWorkbenchTables(db)
    ensureRewriteTables(db)
  },
}

export const READING_PREFERENCES_MIGRATION: MigrationStep = {
  version: 5,
  name: 'reading-preferences',
  apply(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_preferences (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL
      );
    `)
  },
}

export const CODEX_PROJECT_MIGRATION: MigrationStep = {
  version: 6,
  name: 'codex-project-records',
  apply(db) {
    db.exec(PROJECT_SCHEMA_SQL)
  },
}

export const CORE_MIGRATIONS: MigrationStep[] = [
  {
    version: 1,
    name: 'ensure-core-schema',
    apply(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reading_position (
          volume TEXT PRIMARY KEY, location TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS paragraph_edit (
          volume TEXT NOT NULL, chapter TEXT NOT NULL, block TEXT NOT NULL,
          base TEXT NOT NULL, replacement TEXT NOT NULL,
          PRIMARY KEY(volume, chapter, block)
        );
        CREATE TABLE IF NOT EXISTS shelf_setting (
          id TEXT PRIMARY KEY, title TEXT, hidden INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS agent_preferences (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL
        );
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
        CREATE TABLE IF NOT EXISTS commission (
          id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS commission_skill (
          job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
          version TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (job, version)
        );
        CREATE TABLE IF NOT EXISTS manuscript (
          job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
          hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
        );
        CREATE TABLE IF NOT EXISTS recognized_page (
          job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, cache_key TEXT NOT NULL,
          blocks TEXT NOT NULL, PRIMARY KEY (job,cache_key)
        );
        CREATE TABLE IF NOT EXISTS task_step (
          job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
          id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(job,id)
        );
        CREATE TABLE IF NOT EXISTS commission_action (
          job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
          id TEXT NOT NULL, PRIMARY KEY (job,id)
        );
        CREATE TABLE IF NOT EXISTS publication (
          job TEXT PRIMARY KEY REFERENCES commission(id) ON DELETE CASCADE,
          version TEXT NOT NULL, bundle TEXT NOT NULL
        );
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
    },
  },
  {
    version: 2,
    name: 'ensure-research-request-unknown',
    apply(db) {
      if (hasTable(db, 'research_request') && !hasColumn(db, 'research_request', 'unknown')) {
        db.exec('ALTER TABLE research_request ADD COLUMN unknown INTEGER NOT NULL DEFAULT 1')
      }
    },
  },
  {
    version: 3,
    name: 'ensure-clean-model-and-ocr-defaults',
    apply(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_model (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          base_url TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_credential (
          endpoint TEXT PRIMARY KEY, ciphertext BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ocr_config (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'shared', 'custom')),
          shared_model TEXT NOT NULL DEFAULT '', base_url TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT '',
          profile_id TEXT
        );
        INSERT OR IGNORE INTO ocr_config (singleton) VALUES (1);
        CREATE TABLE IF NOT EXISTS agent_model_profile (
          id TEXT PRIMARY KEY, base_url TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, options TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_default_profile (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), profile_id TEXT NOT NULL
        );
      `)
      if (!hasColumn(db, 'ocr_config', 'profile_id')) {
        db.exec('ALTER TABLE ocr_config ADD COLUMN profile_id TEXT')
      }
    },
  },
  WORKBENCH_MIGRATION,
  READING_PREFERENCES_MIGRATION,
  CODEX_PROJECT_MIGRATION,
]

export function runMigrations(db: DatabaseSync, steps: MigrationStep[] = CORE_MIGRATIONS): MigrationReport {
  const supported = Math.max(...CORE_MIGRATIONS.map(step => step.version), ...steps.map(step => step.version))
  const future = hasTable(db, 'schema_migration') &&
    db.prepare('SELECT 1 FROM schema_migration WHERE version > ? LIMIT 1').get(supported)
  if (future || Number(db.prepare('PRAGMA user_version').get()?.user_version) > supported) {
    throw new AgentProblem(422, '此资料库由更新版本的知墨创建，请使用支持该数据版本的知墨打开。')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `)
  const existing = new Set(
    db.prepare('SELECT version FROM schema_migration').all().map(row => Number(row.version)),
  )
  const insert = db.prepare('INSERT INTO schema_migration(version, name, applied_at) VALUES (?, ?, ?)')
  const appliedVersions: number[] = []
  const skippedVersions: number[] = []
  const ordered = [...steps].sort((a, b) => a.version - b.version)

  for (const step of ordered) {
    if (existing.has(step.version)) {
      skippedVersions.push(step.version)
      continue
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      step.apply(db)
      insert.run(step.version, step.name, new Date().toISOString())
      db.exec('COMMIT')
      appliedVersions.push(step.version)
      existing.add(step.version)
    } catch {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw new AgentProblem(
        500,
        `数据迁移步骤（v${step.version} ${step.name}）失败，已回滚当前事务；原资料库保持完好，可在关闭应用后使用本机恢复入口或重新导入备份。`,
      )
    }
  }

  const currentVersion = ordered.length ? Math.max(...existing, 0) : 0
  return { appliedVersions, skippedVersions, currentVersion }
}

/**
 * Pause every running/preparing commission on restore so no model or OCR calls
 * can start automatically upon boot. Preserves usage, completed steps, gaps,
 * repair counts, and unresolved request risk markers.
 */
export function pauseRestoredActiveJobs(db: DatabaseSync): PausedOnRestoreInfo[] {
  if (!hasTable(db, 'commission')) return []
  const paused: PausedOnRestoreInfo[] = []
  const rows = db.prepare('SELECT id, revision, state FROM commission ORDER BY rowid').all()
  const hasReqTable = hasTable(db, 'research_request')
  const hasUnitTable = hasTable(db, 'research_unit')
  const checkReq = hasReqTable
    ? db.prepare('SELECT 1 FROM research_request WHERE job=? AND work=? LIMIT 1')
    : undefined
  const updateJob = db.prepare('UPDATE commission SET state=? WHERE id=?')

  db.exec('BEGIN IMMEDIATE')
  try {
    for (const row of rows) {
      const job = JSON.parse(String(row.state)) as Job
      const workTaskId = job.work?.taskId ?? ''
      const hadRuntimeReq = Boolean(checkReq?.get(job.id, workTaskId))
      const hadLegacyPending = Boolean(job.work?.pending) || Object.keys(job.work?.researchPending ?? {}).length > 0
      const hadPendingRequest = hadRuntimeReq || hadLegacyPending

      if (job.status === 'running' || job.status === 'preparing') {
        const previousStatus = job.status
        job.status = 'paused'
        if (job.work) {
          delete job.work.pending
          delete job.work.researchPending
        }
        if (hadPendingRequest) {
          job.error = '从备份恢复时已暂停。上次请求结果尚未确认，请重新配置模型后再决定是否继续。'
          job.detail = '已保留完成的步骤与修订记录。'
        } else {
          job.detail = '已从备份恢复并暂停，需要时请重新配置模型并手动继续。'
        }
        updateJob.run(JSON.stringify(job), job.id)
        paused.push({
          id: job.id,
          title: job.title,
          previousStatus,
          hadPendingRequest,
        })
      } else if (hadLegacyPending && job.work) {
        delete job.work.pending
        delete job.work.researchPending
        if (!job.error) {
          job.error = '从备份恢复：上次未确认请求已标记为待人工核对，请重新配置模型后再决定是否继续。'
        }
        updateJob.run(JSON.stringify(job), job.id)
      }
    }

    if (hasReqTable) {
      db.exec('UPDATE research_request SET unknown = 1')
    }
    if (hasUnitTable) {
      db.exec(`
        UPDATE research_unit
        SET task = json_set(task, '$.status', 'paused')
        WHERE json_extract(task, '$.status') = 'running'
      `)
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }

  return paused
}
