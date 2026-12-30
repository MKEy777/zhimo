import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'
import {
  BACKUP_APP_VERSION,
  BACKUP_FORMAT_VERSION,
  type BackupCompression,
  type BackupGroupSummary,
  type BackupManifest,
  type BackupStats,
  type BackupTaskRef,
  type BrowserSettingsSnapshot,
} from '../../shared/backup.js'
import type { ReadingBundle } from '../../shared/types.js'
import type { Job } from '../commission/store.js'
import { AgentProblem } from '../agent/problem.js'
import { PROJECT_RECORDS_SQL } from '../agent/project-store.js'
import { optionalMemory, restoredMemoryPath } from '../agent/project-memory.js'
import { CODEX_USAGE_SQL } from '../runtime/state.js'
import { sampleBundle } from '../sample.js'
import { ANNOTATION_TABLES } from '../annotations/schema.js'
import { REWRITE_TABLES } from '../rewrites/schema.js'
import { WORKBENCH_TABLES } from '../workbench/schema.js'
import { browserSettingsSchema } from '../system/reading-preferences.js'
import { isInsideDir } from './bootstrap.js'
import { classifyAndValidateArchivePath, type ArchiveInputFile } from './archive.js'
import { READING_PREFERENCES_MIGRATION } from './migrate.js'

export const FORBIDDEN_TABLES = new Set([
  'agent_credential',
  'agent_model',
  'agent_model_profile',
  'agent_default_profile',
  'ocr_config',
  'research_reply',
  'agent_project_writer',
])

const READER_TABLES = new Set(['content_revision', ...ANNOTATION_TABLES, ...REWRITE_TABLES, ...WORKBENCH_TABLES])
const SAFE_SQL_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const SAFE_PATH_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const SENSITIVE_COLUMN_PATTERN = /(?:secret|password|credential|api_?key|ciphertext|auth_?header|access_?token|refresh_?token)/i
const FORBIDDEN_JSON_KEY_PATTERN = /^(?:api_?key|authorization|auth_?header|headers|cookie|set-cookie|password|secret|credential|ciphertext|access_?token|refresh_?token|bearer|x-api-key|cwd|base_?url|endpoint)$/i
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi

interface CoreTableSpec {
  name: string
  columns: readonly string[]
  ddl?: string
  indexes?: readonly string[]
  transform?: (row: Record<string, SQLOutputValue>) => Record<string, SQLInputValue>
}

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function readableMemory(dataDir: string, projectRoot: string, id: string) {
  // A second backup can precede the first launch of the restored project.
  try {
    const saved = await optionalMemory(restoredMemoryPath(dataDir, id))
      ?? await optionalMemory(join(projectRoot, id, 'MEMORY.md'))
    if (saved) return scrubText(saved.text)
  } catch (error) {
    if (!(error instanceof AgentProblem)) throw error
  }
}

function scrubText(value: SQLOutputValue) {
  return String(value).replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/((?:api_?key|access_?token|refresh_?token|base_?url|endpoint)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
}

function sanitizeStoredJson(value: SQLOutputValue): SQLInputValue {
  if (value == null) return null
  const raw = String(value)
  try {
    return JSON.stringify(scrubUnknown(JSON.parse(raw)))
  } catch {
    return String(scrubUnknown(raw))
  }
}

function scrubUnknown(value: unknown, depth = 0): unknown {
  if (depth > 20) return null
  if (typeof value === 'string') {
    return scrubText(value)
  }
  if (Array.isArray(value)) return value.map(item => scrubUnknown(item, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_JSON_KEY_PATTERN.test(k)) continue
      out[k] = scrubUnknown(v, depth + 1)
    }
    return out
  }
  return value
}

function sanitizePiEntry(entry: unknown): Record<string, unknown> | null {
  if (!entry || typeof entry !== 'object') return null
  const raw = entry as Record<string, unknown>
  const type = raw.type
  if (type === 'session') {
    const out: Record<string, unknown> = { type: 'session', cwd: '' }
    if (typeof raw.version === 'number') out.version = raw.version
    if (typeof raw.id === 'string') out.id = raw.id
    if (typeof raw.timestamp === 'string') out.timestamp = raw.timestamp
    return out
  }
  if (type === 'model_change') {
    return {
      type: 'model_change',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...(typeof raw.parentId === 'string' || raw.parentId === null ? { parentId: raw.parentId } : {}),
      ...(typeof raw.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
      ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
      ...(typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {}),
    }
  }
  if (type === 'thinking_level_change') {
    return {
      type: 'thinking_level_change',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...(typeof raw.parentId === 'string' || raw.parentId === null ? { parentId: raw.parentId } : {}),
      ...(typeof raw.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
      ...(typeof raw.thinkingLevel === 'string' ? { thinkingLevel: raw.thinkingLevel } : {}),
    }
  }
  if (type === 'compaction') {
    return {
      type: 'compaction',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...(typeof raw.parentId === 'string' || raw.parentId === null ? { parentId: raw.parentId } : {}),
      ...(typeof raw.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
      ...(typeof raw.summary === 'string' ? { summary: scrubUnknown(raw.summary) } : {}),
      ...(typeof raw.firstKeptEntryId === 'string' || raw.firstKeptEntryId === null ? { firstKeptEntryId: raw.firstKeptEntryId } : {}),
      ...(typeof raw.tokensBefore === 'number' ? { tokensBefore: raw.tokensBefore } : {}),
      ...(raw.usage && typeof raw.usage === 'object' ? { usage: scrubUnknown(raw.usage) } : {}),
    }
  }
  if (type === 'message' && raw.message && typeof raw.message === 'object') {
    const msg = raw.message as Record<string, unknown>
    const cleanMsg: Record<string, unknown> = {}
    for (const allowed of ['role', 'content', 'timestamp', 'api', 'provider', 'model', 'stopReason', 'usage', 'toolCallId', 'toolName', 'isError']) {
      if (allowed in msg) cleanMsg[allowed] = scrubUnknown(msg[allowed])
    }
    return {
      type: 'message',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...(typeof raw.parentId === 'string' || raw.parentId === null ? { parentId: raw.parentId } : {}),
      ...(typeof raw.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
      message: cleanMsg,
    }
  }
  return null
}

export function sanitizePiSessionValue(raw: string | null): string | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    const clean: Record<string, unknown> = {}
    if (Array.isArray(parsed.entries)) {
      clean.entries = parsed.entries.map(sanitizePiEntry).filter(Boolean)
    }
    if (parsed.isolated === true) clean.isolated = true
    if (parsed.preferenceContext === null ||
        (typeof parsed.preferenceContext === 'string' && /^[0-9a-f]{64}$/.test(parsed.preferenceContext))) {
      clean.preferenceContext = parsed.preferenceContext
    }
    if (parsed.selection && typeof parsed.selection === 'object') {
      const sel = parsed.selection as Record<string, unknown>
      if (typeof sel.profileId === 'string' && typeof sel.thinking === 'string') {
        clean.selection = { profileId: sel.profileId, thinking: sel.thinking }
      }
    }
    if (parsed.compaction && typeof parsed.compaction === 'object') {
      const comp = parsed.compaction as Record<string, unknown>
      if (typeof comp.summary === 'string' && typeof comp.turns === 'number') {
        clean.compaction = {
          summary: scrubUnknown(comp.summary),
          turns: comp.turns,
          ...(typeof comp.usage === 'number' ? { usage: comp.usage } : {}),
        }
      }
    }
    if (parsed.contextUsage && typeof parsed.contextUsage === 'object') {
      const cu = parsed.contextUsage as Record<string, unknown>
      if (typeof cu.tokens === 'number' && typeof cu.contextWindow === 'number') {
        clean.contextUsage = { tokens: cu.tokens, contextWindow: cu.contextWindow }
      }
    }
    return JSON.stringify(clean)
  } catch {
    return null
  }
}

function sanitizeCommissionState(raw: string): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const clean = scrubUnknown(parsed)
  return JSON.stringify(clean)
}

function asSqlInput(value: SQLOutputValue): SQLInputValue {
  if (value === undefined) return null
  return value as SQLInputValue
}

const CORE_TABLES: readonly CoreTableSpec[] = [
  {
    name: 'schema_migration',
    columns: ['version', 'name', 'applied_at'],
    ddl: `CREATE TABLE IF NOT EXISTS schema_migration (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
  },
  {
    name: 'reading_position',
    columns: ['volume', 'location'],
    ddl: `CREATE TABLE IF NOT EXISTS reading_position (
      volume TEXT PRIMARY KEY, location TEXT NOT NULL
    )`,
  },
  {
    name: 'paragraph_edit',
    columns: ['volume', 'chapter', 'block', 'base', 'replacement'],
    ddl: `CREATE TABLE IF NOT EXISTS paragraph_edit (
      volume TEXT NOT NULL, chapter TEXT NOT NULL, block TEXT NOT NULL,
      base TEXT NOT NULL, replacement TEXT NOT NULL,
      PRIMARY KEY(volume, chapter, block)
    )`,
  },
  {
    name: 'shelf_setting',
    columns: ['id', 'title', 'hidden'],
    ddl: `CREATE TABLE IF NOT EXISTS shelf_setting (
      id TEXT PRIMARY KEY, title TEXT, hidden INTEGER NOT NULL DEFAULT 0
    )`,
  },
  {
    name: 'agent_preferences',
    columns: ['singleton', 'value'],
    ddl: `CREATE TABLE IF NOT EXISTS agent_preferences (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL
    )`,
  },
  {
    name: 'agent_thread',
    columns: ['group_id', 'id', 'title', 'last_turn'],
    ddl: `CREATE TABLE IF NOT EXISTS agent_thread (
      group_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, last_turn INTEGER NOT NULL,
      PRIMARY KEY(group_id, id)
    )`,
    indexes: ['CREATE INDEX IF NOT EXISTS agent_thread_order ON agent_thread (group_id, last_turn DESC)'],
  },
  {
    name: 'agent_turn',
    columns: ['id', 'group_id', 'thread_id', 'user', 'assistant'],
    ddl: `CREATE TABLE IF NOT EXISTS agent_turn (
      id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      user TEXT NOT NULL, assistant TEXT,
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    )`,
    indexes: ['CREATE INDEX IF NOT EXISTS agent_turn_thread ON agent_turn (group_id, thread_id, id)'],
  },
  {
    name: 'agent_compaction',
    columns: ['group_id', 'thread_id', 'through_id', 'value'],
    ddl: `CREATE TABLE IF NOT EXISTS agent_compaction (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, through_id INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(group_id, thread_id),
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    )`,
  },
  {
    name: 'agent_pi_session',
    columns: ['group_id', 'thread_id', 'selection', 'value', 'summary'],
    ddl: `CREATE TABLE IF NOT EXISTS agent_pi_session (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, selection TEXT NOT NULL,
      value TEXT, summary TEXT,
      PRIMARY KEY(group_id, thread_id),
      FOREIGN KEY(group_id, thread_id) REFERENCES agent_thread(group_id, id)
    )`,
    transform(row) {
      return {
        group_id: asSqlInput(row.group_id),
        thread_id: asSqlInput(row.thread_id),
        selection: asSqlInput(row.selection),
        value: sanitizePiSessionValue(row.value ? String(row.value) : null),
        summary: row.summary ? String(scrubUnknown(String(row.summary))) : null,
      }
    },
  },
  {
    name: 'commission',
    columns: ['id', 'revision', 'state'],
    ddl: `CREATE TABLE IF NOT EXISTS commission (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
    )`,
    transform(row) {
      return {
        id: asSqlInput(row.id),
        revision: asSqlInput(row.revision),
        state: sanitizeCommissionState(String(row.state)),
      }
    },
  },
  {
    name: 'commission_skill',
    columns: ['job', 'version', 'snapshot'],
    ddl: `CREATE TABLE IF NOT EXISTS commission_skill (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      version TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (job, version)
    )`,
  },
  {
    name: 'manuscript',
    columns: ['job', 'id', 'hash', 'blocks'],
    ddl: `CREATE TABLE IF NOT EXISTS manuscript (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
      hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
    )`,
  },
  {
    name: 'recognized_page',
    columns: ['job', 'cache_key', 'blocks'],
    ddl: `CREATE TABLE IF NOT EXISTS recognized_page (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, cache_key TEXT NOT NULL,
      blocks TEXT NOT NULL, PRIMARY KEY (job,cache_key)
    )`,
  },
  {
    name: 'task_step',
    columns: ['job', 'id', 'record'],
    ddl: `CREATE TABLE IF NOT EXISTS task_step (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(job,id)
    )`,
  },
  {
    name: 'commission_creation',
    columns: ['operation', 'job'],
    ddl: 'CREATE TABLE IF NOT EXISTS commission_creation (operation TEXT PRIMARY KEY, job TEXT NOT NULL)',
  },
  {
    name: 'commission_action',
    columns: ['job', 'id'],
    ddl: `CREATE TABLE IF NOT EXISTS commission_action (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      id TEXT NOT NULL, PRIMARY KEY (job,id)
    )`,
  },
  {
    name: 'publication',
    columns: ['job', 'version', 'bundle'],
    ddl: `CREATE TABLE IF NOT EXISTS publication (
      job TEXT PRIMARY KEY REFERENCES commission(id) ON DELETE CASCADE,
      version TEXT NOT NULL, bundle TEXT NOT NULL
    )`,
  },
  {
    name: 'research_unit',
    columns: ['job', 'work', 'id', 'scope', 'fingerprint', 'task', 'output', 'invalid'],
    ddl: `CREATE TABLE IF NOT EXISTS research_unit (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL,
      task TEXT NOT NULL, output TEXT, invalid TEXT NOT NULL,
      PRIMARY KEY(job, work, id)
    )`,
    indexes: [
      'CREATE INDEX IF NOT EXISTS research_unit_history ON research_unit(job, work)',
      `CREATE INDEX IF NOT EXISTS research_unit_progress ON research_unit(
        job, work, scope, json_extract(task, '$.stage'), json_extract(task, '$.status'), id
      )`,
      `CREATE INDEX IF NOT EXISTS research_unit_status ON research_unit(job, work, json_extract(task, '$.status'))`,
    ],
  },
  {
    name: 'research_request',
    columns: ['job', 'work', 'unit', 'id', 'unknown'],
    ddl: `CREATE TABLE IF NOT EXISTS research_request (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, unit TEXT NOT NULL, id TEXT NOT NULL,
      unknown INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(job, work, unit)
    )`,
  },
  {
    name: 'research_repair',
    columns: ['job', 'work', 'section', 'requests'],
    ddl: `CREATE TABLE IF NOT EXISTS research_repair (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, section TEXT NOT NULL, requests INTEGER NOT NULL,
      PRIMARY KEY(job, work, section)
    )`,
  },
  {
    name: 'research_activity',
    columns: ['job', 'work', 'at', 'unit', 'kind', 'message'],
    ddl: `CREATE TABLE IF NOT EXISTS research_activity (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, at INTEGER NOT NULL, unit TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL
    )`,
    indexes: ['CREATE INDEX IF NOT EXISTS research_activity_work ON research_activity(job, work)'],
  },
  {
    name: 'research_coverage',
    columns: ['job', 'work', 'scope', 'coverage'],
    ddl: `CREATE TABLE IF NOT EXISTS research_coverage (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, scope TEXT NOT NULL, coverage TEXT NOT NULL,
      PRIMARY KEY(job, work)
    )`,
  },
  {
    name: 'research_codex_turn',
    columns: ['job', 'work', 'unit', 'request', 'request_hash', 'thread_hash', 'turn_hash', 'confirmed', 'usage'],
    ddl: CODEX_USAGE_SQL,
  },
  {
    name: 'agent_project',
    columns: ['id', 'environment', 'account', 'mode', 'project'],
    ddl: PROJECT_RECORDS_SQL,
  },
  {
    name: 'agent_project_session',
    columns: ['id', 'workspace', 'kind', 'scope', 'title', 'thread', 'anchor', 'revision', 'draft'],
    transform: row => ({ ...row, title: scrubText(row.title), draft: scrubText(row.draft) }),
  },
  {
    name: 'agent_project_turn',
    columns: ['position', 'session', 'turn', 'messages'],
    transform: row => ({ ...row, messages: sanitizeStoredJson(row.messages) }),
  },
  {
    name: 'agent_project_delivery',
    columns: ['id', 'session', 'text', 'turn', 'state'],
    transform: row => ({ ...row, text: scrubText(row.text) }),
  },
  {
    name: 'agent_project_operation',
    columns: ['id', 'session', 'request', 'tool', 'status', 'result', 'created'],
    transform: row => ({ ...row, result: sanitizeStoredJson(row.result) }),
  },
]

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

function tableColumns(db: DatabaseSync, name: string): string[] {
  return db.prepare(`PRAGMA table_info("${name}")`).all().map(row => String(row.name))
}

function discoverDynamicAllowedTables(db: DatabaseSync): { name: string; sql: string; indexes: string[]; columns: string[] }[] {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' AND sql IS NOT NULL ORDER BY name").all()
  const result: { name: string; sql: string; indexes: string[]; columns: string[] }[] = []

  for (const row of rows) {
    const name = String(row.name)
    const sql = String(row.sql)
    if (FORBIDDEN_TABLES.has(name)) continue
    if (name.startsWith('sqlite_')) continue
    if (/\bVIRTUAL\s+TABLE\b/i.test(sql)) continue
    if (!READER_TABLES.has(name)) continue
    if (/fts/i.test(name)) continue
    if (!SAFE_SQL_IDENT.test(name)) continue

    const columns = tableColumns(db, name)
    if (!columns.length) continue
    if (columns.some(col => !SAFE_SQL_IDENT.test(col) || SENSITIVE_COLUMN_PATTERN.test(col))) continue

    const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL")
      .all(name)
      .map(idx => String(idx.sql))
    result.push({ name, sql, indexes, columns })
  }
  return result
}

function countTable(db: DatabaseSync, name: string): number {
  if (!tableExists(db, name)) return 0
  return Number(db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()?.n ?? 0)
}

function inspectAnnotationCounts(db: DatabaseSync): { total: number; privateCount: number; trashedCount: number } {
  if (!tableExists(db, 'annotation')) return { total: 0, privateCount: 0, trashedCount: 0 }
  const cols = new Set(tableColumns(db, 'annotation'))
  const total = countTable(db, 'annotation')
  let privateCount = 0
  let trashedCount = 0
  if (cols.has('private')) {
    privateCount = Number(db.prepare('SELECT count(*) AS n FROM annotation WHERE private = 1').get()?.n ?? 0)
  }
  if (cols.has('deleted_at')) {
    trashedCount = Number(db.prepare('SELECT count(*) AS n FROM annotation WHERE deleted_at IS NOT NULL').get()?.n ?? 0)
  }
  return { total, privateCount, trashedCount }
}

function readLegacySummaries(dataDir: string): { summaries: { id: string; title: string }[]; bytes: number } {
  const legacyPath = join(dataDir, 'legacy.json')
  if (!existsSync(legacyPath)) return { summaries: [], bytes: 0 }
  try {
    const info = lstatSync(legacyPath)
    if (info.isSymbolicLink() || !info.isFile()) return { summaries: [], bytes: 0 }
    const raw = JSON.parse(statSync(legacyPath).size > 0 ? readFileSyncUtf8(legacyPath) : '[]') as unknown
    if (!Array.isArray(raw)) return { summaries: [], bytes: info.size }
    const summaries = raw
      .filter((item): item is ReadingBundle => Boolean(item && typeof item === 'object' && 'group' in item))
      .map(item => ({ id: String(item.group.id), title: String(item.group.title) }))
    return { summaries, bytes: info.size }
  } catch {
    return { summaries: [], bytes: 0 }
  }
}

function readFileSyncUtf8(path: string): string {
  return readFileSync(path, 'utf8')
}

export function inspectLibrarySummary(db: DatabaseSync, dataDir: string): {
  stats: BackupStats
  groupSummaries: BackupGroupSummary[]
  activeTasks: BackupTaskRef[]
} {
  const settings = new Map<string, { title?: string; hidden: boolean }>()
  if (tableExists(db, 'shelf_setting')) {
    for (const row of db.prepare('SELECT id, title, hidden FROM shelf_setting').all()) {
      settings.set(String(row.id), {
        title: row.title ? String(row.title) : undefined,
        hidden: Boolean(row.hidden),
      })
    }
  }

  const groupSummaries: BackupGroupSummary[] = []
  let publishedGroups = 0
  if (tableExists(db, 'publication')) {
    for (const row of db.prepare('SELECT job, bundle FROM publication ORDER BY rowid DESC').all()) {
      try {
        const bundle = JSON.parse(String(row.bundle)) as ReadingBundle
        const id = bundle.group.id
        const setting = settings.get(id)
        groupSummaries.push({
          id,
          title: setting?.title || bundle.group.title,
          source: 'published',
          hidden: Boolean(setting?.hidden),
        })
        publishedGroups++
      } catch { /* ignore malformed row during stats preview */ }
    }
  }

  const legacyInfo = readLegacySummaries(dataDir)
  for (const item of legacyInfo.summaries) {
    const setting = settings.get(item.id)
    groupSummaries.push({
      id: item.id,
      title: setting?.title || item.title,
      source: 'legacy',
      hidden: Boolean(setting?.hidden),
    })
  }

  const sample = sampleBundle().group
  const sampleSetting = settings.get(sample.id)
  const sampleHidden = Boolean(sampleSetting?.hidden)
  groupSummaries.push({
    id: sample.id,
    title: sampleSetting?.title || sample.title,
    source: 'sample',
    hidden: sampleHidden,
  })

  const ann = inspectAnnotationCounts(db)
  const threads = countTable(db, 'agent_thread') + countTable(db, 'agent_project_session')
  const turns = countTable(db, 'agent_turn') + countTable(db, 'agent_project_turn')
  const paragraphEdits = countTable(db, 'paragraph_edit')
  const readingPositions = countTable(db, 'reading_position')

  let commissions = 0
  let activeCommissions = 0
  let pausedCommissions = 0
  const activeTasks: BackupTaskRef[] = []
  if (tableExists(db, 'commission')) {
    for (const row of db.prepare('SELECT id, state FROM commission ORDER BY rowid DESC').all()) {
      commissions++
      try {
        const job = JSON.parse(String(row.state)) as Job
        if (job.status === 'running' || job.status === 'preparing') {
          activeCommissions++
          activeTasks.push({ id: job.id, title: job.title, status: job.status, stage: job.stage })
        } else if (job.status === 'paused' || job.status === 'needs_review') {
          pausedCommissions++
        }
      } catch { /* ignore */ }
    }
  }

  let manuscripts = 0
  let manuscriptBytes = 0
  if (tableExists(db, 'manuscript')) {
    for (const row of db.prepare('SELECT job, id FROM manuscript').all()) {
      const jobId = String(row.job)
      const bookId = String(row.id)
      if (!SAFE_PATH_SEGMENT.test(jobId) || !SAFE_PATH_SEGMENT.test(bookId)) continue
      manuscripts++
      const filePath = join(dataDir, 'materials', jobId, bookId)
      try {
        const info = lstatSync(filePath)
        if (!info.isSymbolicLink() && info.isFile()) manuscriptBytes += info.size
      } catch { /* missing file will be reported during creation/verify */ }
    }
  }

  let databaseBytes = 0
  const dbPath = join(dataDir, 'studio.sqlite3')
  try {
    databaseBytes = statSync(dbPath).size
  } catch { /* in-memory DB in tests */ }

  const visibleGroups = groupSummaries.filter(item => !item.hidden).length
  const totalEstimatedBytes = databaseBytes + legacyInfo.bytes + manuscriptBytes

  return {
    stats: {
      groups: visibleGroups,
      publishedGroups,
      legacyGroups: legacyInfo.summaries.length,
      sampleHidden,
      annotations: ann.total,
      privateAnnotations: ann.privateCount,
      trashedAnnotations: ann.trashedCount,
      threads,
      turns,
      paragraphEdits,
      readingPositions,
      commissions,
      activeCommissions,
      pausedCommissions,
      manuscripts,
      manuscriptBytes,
      legacyBytes: legacyInfo.bytes,
      databaseBytes,
      totalEstimatedBytes,
    },
    groupSummaries,
    activeTasks,
  }
}

export interface SnapshotResult {
  files: ArchiveInputFile[]
  manifestBase: Omit<BackupManifest, 'entries'>
}

function chooseManuscriptCompression(formatMap: Map<string, string>, jobId: string, bookId: string): BackupCompression {
  const fmt = formatMap.get(`${jobId}/${bookId}`)?.toLowerCase() ?? ''
  if (fmt === 'pdf' || fmt === 'epub' || fmt === 'zip') return 'none'
  return 'gzip'
}

/**
 * Create a completely fresh, clean SQLite snapshot (no WAL, no freelist pages,
 * no credentials/model URLs/OCR URLs/research_reply blobs) and freeze all whitelisted
 * data files into stagingDir.
 */
export async function createCleanSnapshot(
  db: DatabaseSync,
  dataDir: string,
  stagingDir: string,
  options: {
    browserSettings?: BrowserSettingsSnapshot
    appVersion?: string
    projectRoot?: string
    signal?: AbortSignal
    onProgress?: (percent: number, detail: string) => void
  } = {},
): Promise<SnapshotResult> {
  const signal = options.signal
  signal?.throwIfAborted()
  const root = resolve(dataDir)
  const stage = resolve(stagingDir)
  await mkdir(stage, { recursive: true })

  let validatedSettings: BrowserSettingsSnapshot | undefined
  if (options.browserSettings) {
    const parsed = browserSettingsSchema.safeParse(options.browserSettings)
    if (!parsed.success) {
      throw new AgentProblem(422, '浏览器阅读偏好格式无效。')
    }
    if (parsed.data.readingPreferences || parsed.data.recentGroup) {
      validatedSettings = parsed.data
    }
  }

  options.onProgress?.(10, '正在获取一致数据库快照…')
  const snapshotDbPath = join(stage, 'studio.sqlite3')
  const snapshotDb = new DatabaseSync(snapshotDbPath)
  const manuscriptList: { job: string; id: string }[] = []
  const formatMap = new Map<string, string>()
  const memoryIds: string[] = []

  let inReadTx = false
  try {
    snapshotDb.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF;')
    // The optional JSON entry carries settings. Keep only the DB schema in the archive.
    READING_PREFERENCES_MIGRATION.apply(snapshotDb)

    // Pin a WAL point-in-time read snapshot across every whitelisted table.
    db.exec('BEGIN DEFERRED')
    inReadTx = true
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()

    for (const spec of CORE_TABLES) {
      signal?.throwIfAborted()
      if (spec.ddl) snapshotDb.exec(spec.ddl)
      for (const idx of spec.indexes ?? []) snapshotDb.exec(idx)

      if (!tableExists(db, spec.name)) continue
      const existingCols = new Set(tableColumns(db, spec.name))
      const availableCols = spec.columns.filter(col => existingCols.has(col))
      if (!availableCols.length) continue

      const selectSql = `SELECT ${availableCols.map(c => `"${c}"`).join(', ')} FROM "${spec.name}"`
      const insertSql = `INSERT INTO "${spec.name}" (${availableCols.map(c => `"${c}"`).join(', ')}) VALUES (${availableCols.map(() => '?').join(', ')})`
      const insert = snapshotDb.prepare(insertSql)

      snapshotDb.exec('BEGIN IMMEDIATE')
      try {
        for (const row of db.prepare(selectSql).iterate()) {
          const mapped = spec.transform ? spec.transform(row) : row
          const values = availableCols.map(col => asSqlInput((mapped as Record<string, SQLOutputValue>)[col]))
          insert.run(...values)
          if (spec.name === 'manuscript') {
            manuscriptList.push({ job: String(row.job), id: String(row.id) })
          } else if (spec.name === 'commission') {
            try {
              const job = JSON.parse(String(row.state)) as Job
              for (const mat of job.materials ?? []) {
                formatMap.set(`${job.id}/${mat.id}`, mat.format ?? '')
              }
            } catch { /* ignore */ }
          }
        }
        snapshotDb.exec('COMMIT')
      } catch (err) {
        try { snapshotDb.exec('ROLLBACK') } catch { /* ignore */ }
        throw err
      }
    }

    // Keep durable reader data and undo history. Previews and derived indexes are disposable.
    const dynamicTables = discoverDynamicAllowedTables(db)
    for (const dyn of dynamicTables) {
      signal?.throwIfAborted()
      snapshotDb.exec(dyn.sql)
      for (const idx of dyn.indexes) snapshotDb.exec(idx)
      const colList = dyn.columns.map(c => `"${c}"`).join(', ')
      const selectSql = `SELECT ${colList} FROM "${dyn.name}"`
      const insert = snapshotDb.prepare(`INSERT INTO "${dyn.name}" (${colList}) VALUES (${dyn.columns.map(() => '?').join(', ')})`)
      snapshotDb.exec('BEGIN IMMEDIATE')
      try {
        for (const row of db.prepare(selectSql).iterate()) {
          insert.run(...dyn.columns.map(col => asSqlInput(row[col])))
        }
        snapshotDb.exec('COMMIT')
      } catch (err) {
        try { snapshotDb.exec('ROLLBACK') } catch { /* ignore */ }
        throw err
      }
    }

    if (tableExists(db, 'agent_project')) {
      for (const row of db.prepare('SELECT id FROM agent_project').all()) {
        const id = String(row.id)
        if (WORKSPACE_ID.test(id)) memoryIds.push(id)
      }
    }

    db.exec('COMMIT')
    inReadTx = false

    // Verify clean snapshot DB integrity and foreign keys before packing
    snapshotDb.exec('PRAGMA foreign_keys=ON;')
    const integrity = snapshotDb.prepare('PRAGMA integrity_check').get()
    if (String(integrity?.integrity_check) !== 'ok') {
      throw new AgentProblem(500, '快照数据库完整性校验未通过。')
    }
    const fkViolations = snapshotDb.prepare('PRAGMA foreign_key_check').all()
    if (fkViolations.length > 0) {
      throw new AgentProblem(409, '数据库外键引用不一致，已取消本次备份。')
    }
    const summary = inspectLibrarySummary(snapshotDb, root)
    snapshotDb.close()

    const files: ArchiveInputFile[] = [
      { archivePath: 'data/studio.sqlite3', sourcePath: snapshotDbPath, compression: 'gzip' },
    ]

    options.onProgress?.(25, '正在冻结旧库与原稿清单…')

    // Optional legacy.json
    let hasLegacy = false
    let legacyBytes = 0
    const legacySrc = join(root, 'legacy.json')
    if (existsSync(legacySrc)) {
      signal?.throwIfAborted()
      const info = await lstat(legacySrc)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new AgentProblem(422, 'legacy.json 不是常规文件，已拒绝打包。')
      }
      const legacyDst = join(stage, 'legacy.json')
      await copyFile(legacySrc, legacyDst)
      // Validate valid UTF-8 JSON array before packing
      const parsedLegacy = JSON.parse(await readFile(legacyDst, 'utf8'))
      if (!Array.isArray(parsedLegacy)) {
        throw new AgentProblem(422, 'legacy.json 格式无效，无法打包。')
      }
      legacyBytes = info.size
      hasLegacy = true
      files.push({ archivePath: 'data/legacy.json', sourcePath: legacyDst, compression: 'gzip' })
    }

    // Freeze whitelisted manuscript files under materials/<job>/<id>
    const materialsRoot = join(root, 'materials')
    let copiedManuscriptBytes = 0
    for (let i = 0; i < manuscriptList.length; i++) {
      signal?.throwIfAborted()
      const { job, id } = manuscriptList[i]
      const archivePath = `materials/${job}/${id}`
      classifyAndValidateArchivePath(archivePath)
      const srcPath = resolve(materialsRoot, job, id)
      if (!isInsideDir(materialsRoot, srcPath)) {
        throw new AgentProblem(422, '原稿路径越界，已拒绝打包。')
      }
      const info = await lstat(srcPath).catch(() => {
        throw new AgentProblem(409, '缺少部分书稿文件，无法生成完整备份，请先核对书组材料。')
      })
      if (!info.isFile() || !(await lstat(materialsRoot)).isDirectory() || !(await lstat(dirname(srcPath))).isDirectory()) {
        throw new AgentProblem(422, '原稿文件包含符号链接或非常规文件，已拒绝打包。')
      }
      const dstPath = join(stage, 'materials', job, id)
      await mkdir(dirname(dstPath), { recursive: true })
      await copyFile(srcPath, dstPath)
      copiedManuscriptBytes += info.size
      files.push({
        archivePath,
        sourcePath: dstPath,
        compression: chooseManuscriptCompression(formatMap, job, id),
      })
      if (options.onProgress && manuscriptList.length > 0) {
        const pct = Math.min(48, Math.round(25 + ((i + 1) / manuscriptList.length) * 23))
        options.onProgress(pct, `正在复制原稿文件（${i + 1}/${manuscriptList.length}）…`)
      }
    }

    // Project preference only. Skills, AGENTS.md and the rest of the project directory stay on this machine.
    let memoryBytes = 0
    const projectRoot = resolve(options.projectRoot ?? join(process.env.LOCALAPPDATA || homedir(), 'Zhimo', 'Projects'))
    for (const id of memoryIds) {
      signal?.throwIfAborted()
      const text = await readableMemory(root, projectRoot, id)
      if (text === undefined || text.length > 2000) continue
      const archivePath = `codex-memory/${id}.md`
      classifyAndValidateArchivePath(archivePath)
      const dst = join(stage, 'codex-memory', `${id}.md`)
      await mkdir(dirname(dst), { recursive: true })
      await writeFile(dst, text, 'utf8')
      memoryBytes += Buffer.byteLength(text)
      files.push({ archivePath, sourcePath: dst, compression: 'gzip' })
    }

    // Optional browser settings
    let hasBrowserSettings = false
    if (validatedSettings) {
      const settingsDst = join(stage, 'browser-settings.json')
      await writeFile(settingsDst, JSON.stringify(validatedSettings, null, 2) + '\n', 'utf8')
      files.push({ archivePath: 'meta/browser-settings.json', sourcePath: settingsDst, compression: 'gzip' })
      hasBrowserSettings = true
    }

    const dbBytes = statSync(snapshotDbPath).size
    const stats: BackupStats = {
      ...summary.stats,
      manuscripts: manuscriptList.length,
      manuscriptBytes: copiedManuscriptBytes,
      legacyBytes,
      databaseBytes: dbBytes,
      totalEstimatedBytes: dbBytes + legacyBytes + copiedManuscriptBytes + memoryBytes,
    }

    return {
      files,
      manifestBase: {
        formatVersion: BACKUP_FORMAT_VERSION,
        appVersion: options.appVersion ?? BACKUP_APP_VERSION,
        createdAt: new Date().toISOString(),
        stats,
        hasLegacy,
        hasBrowserSettings,
        groupSummaries: summary.groupSummaries,
      },
    }
  } catch (error) {
    if (inReadTx) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
    }
    try { snapshotDb.close() } catch { /* ignore */ }
    throw error
  }
}
