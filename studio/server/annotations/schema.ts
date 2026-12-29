import type { DatabaseSync } from 'node:sqlite'

export const ANNOTATION_TABLES = [
  'annotation',
  'annotation_anchor',
  'annotation_tag',
  'annotation_artifact',
  'annotation_operation',
  'annotation_revision',
] as const

export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return rows.some(row => row.name === column)
}

export function ensureAnnotationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS annotation (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('highlight', 'note')),
      body TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      PRIMARY KEY (group_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_annotation_group_visible
      ON annotation (group_id, deleted_at, private, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_annotation_group_kind
      ON annotation (group_id, kind, deleted_at);

    CREATE TABLE IF NOT EXISTS annotation_anchor (
      group_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('reader', 'source', 'concept', 'block')),
      book_id TEXT NOT NULL DEFAULT '',
      chapter_id TEXT NOT NULL DEFAULT '',
      block_id TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      source_block INTEGER,
      concept_id TEXT NOT NULL DEFAULT '',
      start_offset INTEGER,
      end_offset INTEGER,
      excerpt TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'attached' CHECK (status IN ('attached', 'stale', 'detached')),
      at_end INTEGER NOT NULL DEFAULT 0 CHECK (at_end IN (0, 1)),
      binding_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (group_id, annotation_id, seq),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_annotation_anchor_block
      ON annotation_anchor (group_id, target_kind, chapter_id, block_id, status);
    CREATE INDEX IF NOT EXISTS idx_annotation_anchor_source
      ON annotation_anchor (group_id, target_kind, source_id, source_block, status);
    CREATE INDEX IF NOT EXISTS idx_annotation_anchor_concept
      ON annotation_anchor (group_id, target_kind, concept_id, status);

    CREATE TABLE IF NOT EXISTS annotation_tag (
      group_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (group_id, annotation_id, tag),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_annotation_tag_group
      ON annotation_tag (group_id, tag);

    CREATE TABLE IF NOT EXISTS annotation_artifact (
      group_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      artifact_id TEXT NOT NULL,
      PRIMARY KEY (group_id, annotation_id, artifact_id),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_annotation_artifact_order
      ON annotation_artifact (group_id, annotation_id, seq);

    CREATE TABLE IF NOT EXISTS annotation_operation (
      group_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      annotation_id TEXT NOT NULL DEFAULT '',
      result_revision INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL DEFAULT 200,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, op_id)
    );

    CREATE TABLE IF NOT EXISTS annotation_revision (
      group_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `)
  if (!hasColumn(db, 'annotation_anchor', 'at_end')) {
    db.exec('ALTER TABLE annotation_anchor ADD COLUMN at_end INTEGER NOT NULL DEFAULT 0 CHECK (at_end IN (0, 1))')
  }
  if (!hasColumn(db, 'annotation_anchor', 'binding_id')) {
    db.exec("ALTER TABLE annotation_anchor ADD COLUMN binding_id TEXT NOT NULL DEFAULT ''")
  }
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name)
  return Boolean(row)
}

let savepointSeq = 0

export function withTransaction<T>(db: DatabaseSync, action: () => T): T {
  if (db.isTransaction) {
    const sp = `sp_zhimo_${++savepointSeq}`
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const result = action()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        // Ignore rollback errors if transaction was already closed by SQLite.
      }
      throw error
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback errors if transaction was already closed by SQLite.
    }
    throw error
  }
}
