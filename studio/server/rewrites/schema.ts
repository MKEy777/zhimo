import type { DatabaseSync } from 'node:sqlite'
import { hasTable } from '../annotations/schema.js'

/** Tables that hold durable user rewrite history and idempotency keys for backup. Excludes disposable preview cache. */
export const REWRITE_TABLES = ['rewrite_revision', 'rewrite_operation'] as const

const ALL_REWRITE_TABLES = ['rewrite_operation', 'rewrite_revision', 'rewrite_preview'] as const

export function ensureRewriteTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rewrite_preview (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      base_fingerprint TEXT NOT NULL,
      candidate_json TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      applied_revision_id TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_rewrite_preview_group
      ON rewrite_preview (group_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS rewrite_revision (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      preview_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      before_blocks_json TEXT NOT NULL,
      after_blocks_json TEXT NOT NULL,
      range_json TEXT NOT NULL,
      step_map_json TEXT NOT NULL,
      before_citations_json TEXT NOT NULL DEFAULT '[]',
      after_citations_json TEXT NOT NULL DEFAULT '[]',
      before_appendix_json TEXT NOT NULL DEFAULT '[]',
      topic_deltas_json TEXT NOT NULL DEFAULT '[]',
      before_position_json TEXT,
      after_position_json TEXT,
      anchor_deltas_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      undone_at INTEGER,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_rewrite_revision_order
      ON rewrite_revision (group_id, undone_at, seq ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rewrite_revision_sequence
      ON rewrite_revision (group_id, seq);

    CREATE TABLE IF NOT EXISTS rewrite_operation (
      group_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('apply', 'undo')),
      target_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, op_id)
    );
  `)
}

/** Deletes all rewrite records for a group. Table-safe on legacy DBs; caller manages any surrounding transaction. */
export function removeRewrites(db: DatabaseSync, groupId: string): void {
  for (const table of ALL_REWRITE_TABLES) {
    if (!hasTable(db, table)) continue
    db.prepare(`DELETE FROM ${table} WHERE group_id = ?`).run(groupId)
  }
}
