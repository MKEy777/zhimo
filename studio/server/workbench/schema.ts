import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AgentProblem } from '../agent/problem.js'
import { withTransaction } from '../annotations/schema.js'

export { withTransaction }

export const WORKBENCH_TABLES = [
  'workbench_preference',
  'workbench_meta',
  'agent_artifact',
  'workbench_concept',
  'workbench_action',
  'workbench_operation',
] as const

export function ensureWorkbenchTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_preference (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('group', 'global')),
      group_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK ((scope = 'global' AND group_id = '') OR (scope = 'group' AND group_id <> ''))
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_preference_scope
      ON workbench_preference (scope, group_id, created_at ASC, id ASC);

    CREATE TABLE IF NOT EXISTS workbench_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_artifact (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('markdown', 'math', 'mermaid', 'table', 'graph', 'image')),
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_artifact_thread
      ON agent_artifact (group_id, thread_id, message_id);

    CREATE TABLE IF NOT EXISTS workbench_concept (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      definition TEXT NOT NULL,
      book_id TEXT NOT NULL DEFAULT '',
      citations_json TEXT NOT NULL DEFAULT '[]',
      artifact_id TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_concept_group
      ON workbench_concept (group_id, created_at ASC, id ASC);

    CREATE TABLE IF NOT EXISTS workbench_action (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      request_id TEXT NOT NULL DEFAULT '',
      op_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'create_note', 'append_note', 'organize_notes',
        'save_concept', 'save_preference', 'manage_preferences'
      )),
      status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'undone')),
      label TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      can_undo INTEGER NOT NULL DEFAULT 0 CHECK (can_undo IN (0, 1)),
      target_json TEXT,
      payload_json TEXT NOT NULL,
      undo_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_workbench_action_request
      ON workbench_action (group_id, request_id, created_at ASC, id ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_action_op
      ON workbench_action (group_id, op_id);

    CREATE TABLE IF NOT EXISTS workbench_operation (
      group_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      op_kind TEXT NOT NULL CHECK (op_kind IN ('change', 'confirm', 'undo')),
      request_hash TEXT NOT NULL,
      action_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, op_id)
    );
  `)
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name)
  return Boolean(row)
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

export function hashPayload(scope: string, payload: unknown): string {
  return createHash('sha256').update(`${scope}\0${stableJson(payload)}`).digest('hex')
}

export function derivedAnnotationOpId(opId: string, suffix: string): string {
  const digest = createHash('sha256').update(`${opId}\0${suffix}`).digest('hex').slice(0, 32)
  return `wb:${digest}`
}

const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|authorization)\s*[:=]\s*['"]?(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{16,}/i,
]

export function containsRawSecret(value: string): boolean {
  if (!value) return false
  for (const pattern of RAW_SECRET_PATTERNS) {
    if (pattern.test(value)) return true
  }
  return false
}

export function assertNoRawSecret(value: string, context = '保存内容'): void {
  if (containsRawSecret(value)) {
    throw new AgentProblem(422, `${context}包含疑似原始密钥或凭据，出于安全原因无法保存。`)
  }
}

export function assertNoControlChars(value: string, message: string): void {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new AgentProblem(422, message)
  }
}
