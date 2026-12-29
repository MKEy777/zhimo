import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SearchIndexStatus } from '../../shared/search.js'

const SCHEMA_VERSION = 'p5-search-fts-v1'

export interface FtsQueryResult {
  ok: true
  rowIds: number[]
}

export interface FtsQueryFallback {
  ok: false
  corrupted: boolean
}

export type FtsRecall = FtsQueryResult | FtsQueryFallback

export function groupIndexFilePath(indexDir: string, groupId: string): string {
  const hash = createHash('sha256').update(groupId).digest('hex').slice(0, 24)
  return join(indexDir, `group-${hash}.sqlite3`)
}

function escapeFts5Literal(query: string): string {
  return '"' + query.replaceAll('"', '""') + '"'
}

function removeDbFiles(filePath: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { rmSync(filePath + suffix, { force: true }) } catch { /* ignore cleanup failure */ }
  }
}

export function removeGroupIndexFiles(indexDir: string, groupId: string): void {
  removeDbFiles(groupIndexFilePath(indexDir, groupId))
}

/**
 * Isolated FTS5 trigram recall index for one group's source blocks.
 * - When `indexDir` is set, stores a derived SQLite file in `indexDir` and closes handles
 *   between operations so external deletion/corruption never locks files on Windows.
 * - When `indexDir` is omitted, holds an in-memory SQLite FTS5 DB.
 * - Any missing/corrupted/incompatible index gracefully reports fallback so literal scan takes over.
 */
export class SourceFtsIndex {
  private memDb: DatabaseSync | null = null
  private diskPath: string | null = null
  private revision = ''
  private blockCount = 0
  private _status: SearchIndexStatus = 'building'
  private disabled = false
  private buildSession: {
    db: DatabaseSync
    tempPath: string | null
    insertBlock: ReturnType<DatabaseSync['prepare']>
    texts: string[]
    sourceRevision: string
    cursor: number
  } | null = null

  constructor(private readonly groupId: string, private readonly indexDir?: string) {
    if (indexDir) this.diskPath = groupIndexFilePath(indexDir, groupId)
  }

  get status(): SearchIndexStatus {
    return this._status
  }

  get filePath(): string | null {
    return this.diskPath
  }

  private openDiskReadOnly(): DatabaseSync | null {
    if (!this.diskPath || !existsSync(this.diskPath)) return null
    return new DatabaseSync(this.diskPath, { readOnly: true })
  }

  private verifyDatabase(db: DatabaseSync, expectedRevision: string, expectedCount: number): boolean {
    const metaRows = db.prepare('SELECT key, value FROM search_meta').all() as { key: string; value: string }[]
    const meta = new Map(metaRows.map(row => [row.key, row.value]))
    if (meta.get('schema_version') !== SCHEMA_VERSION) return false
    if (meta.get('group_id') !== this.groupId) return false
    if (meta.get('source_revision') !== expectedRevision) return false
    if (Number(meta.get('block_count')) !== expectedCount) return false
    // Probe FTS5 virtual table structure lightly.
    db.prepare('SELECT rowid FROM source_fts LIMIT 1').all()
    return true
  }

  /**
   * Attempts to attach to an existing valid disk index without rebuilding.
   * Returns true if a valid matching index is already ready on disk.
   */
  tryReuseDisk(expectedRevision: string, expectedCount: number): boolean {
    if (this.disabled || !this.diskPath || !existsSync(this.diskPath)) return false
    this.revision = expectedRevision
    this.blockCount = expectedCount
    let existing: DatabaseSync | null = null
    try {
      existing = this.openDiskReadOnly()
      if (existing && this.verifyDatabase(existing, expectedRevision, expectedCount)) {
        this._status = 'ready'
        return true
      }
      return false
    } catch {
      return false
    } finally {
      try { existing?.close() } catch { /* ignore */ }
    }
  }

  /**
   * Builds or validates the derived FTS5 trigram index for the given texts.
   * Never throws; on any failure marks status = 'fallback'.
   */
  sync(texts: string[], sourceRevision: string, isCancelled?: () => boolean): SearchIndexStatus {
    if (this.disabled) {
      this._status = 'fallback'
      return this._status
    }
    this.revision = sourceRevision
    this.blockCount = texts.length

    if (this.diskPath && this.indexDir) {
      // Reuse valid existing disk index if revision matches.
      if (existsSync(this.diskPath)) {
        let existing: DatabaseSync | null = null
        try {
          existing = this.openDiskReadOnly()
          if (existing && this.verifyDatabase(existing, sourceRevision, texts.length)) {
            this._status = 'ready'
            return this._status
          }
        } catch {
          // Corrupted or incompatible index; rebuild below.
        } finally {
          try { existing?.close() } catch { /* ignore */ }
        }
      }

      const tempPath = `${this.diskPath}.${process.pid}.${Date.now()}.tmp`
      let db: DatabaseSync | null = null
      try {
        mkdirSync(this.indexDir, { recursive: true })
        db = new DatabaseSync(tempPath)
        db.exec(`
          PRAGMA journal_mode=DELETE;
          PRAGMA synchronous=OFF;
          CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE VIRTUAL TABLE source_fts USING fts5(text, tokenize='trigram');
        `)
        const insertMeta = db.prepare('INSERT INTO search_meta(key, value) VALUES (?, ?)')
        const insertBlock = db.prepare('INSERT INTO source_fts(rowid, text) VALUES (?, ?)')
        db.exec('BEGIN')
        for (let i = 0; i < texts.length; i++) {
          if ((i & 511) === 0 && isCancelled?.()) {
            db.exec('ROLLBACK')
            db.close()
            db = null
            removeDbFiles(tempPath)
            this._status = 'building'
            return this._status
          }
          insertBlock.run(i, texts[i])
        }
        insertMeta.run('schema_version', SCHEMA_VERSION)
        insertMeta.run('group_id', this.groupId)
        insertMeta.run('source_revision', sourceRevision)
        insertMeta.run('block_count', String(texts.length))
        db.exec('COMMIT')
        db.close()
        db = null

        removeDbFiles(this.diskPath)
        renameSync(tempPath, this.diskPath)
        this._status = 'ready'
        return this._status
      } catch {
        try { db?.close() } catch { /* ignore */ }
        removeDbFiles(tempPath)
        this._status = 'fallback'
        return this._status
      }
    }

    // In-memory FTS5 mode
    this.closeMemory()
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(':memory:')
      db.exec(`
        CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE VIRTUAL TABLE source_fts USING fts5(text, tokenize='trigram');
      `)
      const insertMeta = db.prepare('INSERT INTO search_meta(key, value) VALUES (?, ?)')
      const insertBlock = db.prepare('INSERT INTO source_fts(rowid, text) VALUES (?, ?)')
      db.exec('BEGIN')
      for (let i = 0; i < texts.length; i++) {
        if ((i & 511) === 0 && isCancelled?.()) {
          db.exec('ROLLBACK')
          db.close()
          this._status = 'building'
          return this._status
        }
        insertBlock.run(i, texts[i])
      }
      insertMeta.run('schema_version', SCHEMA_VERSION)
      insertMeta.run('group_id', this.groupId)
      insertMeta.run('source_revision', sourceRevision)
      insertMeta.run('block_count', String(texts.length))
      db.exec('COMMIT')
      this.memDb = db
      this._status = 'ready'
      return this._status
    } catch {
      try { db?.close() } catch { /* ignore */ }
      this._status = 'fallback'
      return this._status
    }
  }

  /**
   * Queries candidate block indices using bound FTS5 literal phrase MATCH.
   * Never throws; returns `{ ok: false, corrupted: true }` on missing/corrupted index.
   */
  recall(query: string): FtsRecall {
    if (this.disabled || this._status !== 'ready') {
      return { ok: false, corrupted: false }
    }
    const phrase = escapeFts5Literal(query)
    if (this.diskPath) {
      let db: DatabaseSync | null = null
      try {
        db = this.openDiskReadOnly()
        if (!db) {
          this._status = 'fallback'
          return { ok: false, corrupted: true }
        }
        if (!this.verifyDatabase(db, this.revision, this.blockCount)) {
          this._status = 'fallback'
          return { ok: false, corrupted: true }
        }
        const rows = db.prepare('SELECT rowid FROM source_fts WHERE source_fts MATCH ? ORDER BY rowid').all(phrase) as { rowid: number }[]
        return { ok: true, rowIds: rows.map(r => r.rowid) }
      } catch {
        this._status = 'fallback'
        return { ok: false, corrupted: true }
      } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }

    if (!this.memDb) {
      this._status = 'fallback'
      return { ok: false, corrupted: false }
    }
    try {
      const rows = this.memDb.prepare('SELECT rowid FROM source_fts WHERE source_fts MATCH ? ORDER BY rowid').all(phrase) as { rowid: number }[]
      return { ok: true, rowIds: rows.map(r => r.rowid) }
    } catch {
      this.closeMemory()
      this._status = 'fallback'
      return { ok: false, corrupted: true }
    }
  }

  /**
   * Advances incremental background FTS5 indexing by at most `batchSize` blocks.
   * Returns `'building'` when more batches remain, `'ready'` on completion, or `'fallback'` on failure.
   */
  stepBuild(texts: string[], sourceRevision: string, batchSize = 3000): SearchIndexStatus {
    if (this.disabled) {
      this.abortBuild()
      this._status = 'fallback'
      return this._status
    }
    if (this._status === 'ready' && this.revision === sourceRevision && this.blockCount === texts.length) {
      return 'ready'
    }

    if (this.buildSession && this.buildSession.sourceRevision !== sourceRevision) {
      this.abortBuild()
    }

    if (!this.buildSession) {
      this.revision = sourceRevision
      this.blockCount = texts.length
      if (this.tryReuseDisk(sourceRevision, texts.length)) return 'ready'

      let db: DatabaseSync | null = null
      let tempPath: string | null = null
      try {
        if (this.diskPath && this.indexDir) {
          mkdirSync(this.indexDir, { recursive: true })
          tempPath = `${this.diskPath}.${process.pid}.${Date.now()}.tmp`
          db = new DatabaseSync(tempPath)
          db.exec(`
            PRAGMA journal_mode=DELETE;
            PRAGMA synchronous=OFF;
            CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE VIRTUAL TABLE source_fts USING fts5(text, tokenize='trigram');
          `)
        } else {
          db = new DatabaseSync(':memory:')
          db.exec(`
            CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE VIRTUAL TABLE source_fts USING fts5(text, tokenize='trigram');
          `)
        }
        const insertBlock = db.prepare('INSERT INTO source_fts(rowid, text) VALUES (?, ?)')
        db.exec('BEGIN')
        this.buildSession = { db, tempPath, insertBlock, texts, sourceRevision, cursor: 0 }
        this._status = 'building'
      } catch {
        try { db?.close() } catch { /* ignore */ }
        if (tempPath) removeDbFiles(tempPath)
        this._status = 'fallback'
        return this._status
      }
    }

    const session = this.buildSession
    try {
      const end = Math.min(session.texts.length, session.cursor + batchSize)
      for (let i = session.cursor; i < end; i++) {
        session.insertBlock.run(i, session.texts[i])
      }
      session.cursor = end
      if (session.cursor < session.texts.length) {
        this._status = 'building'
        return 'building'
      }

      const insertMeta = session.db.prepare('INSERT INTO search_meta(key, value) VALUES (?, ?)')
      insertMeta.run('schema_version', SCHEMA_VERSION)
      insertMeta.run('group_id', this.groupId)
      insertMeta.run('source_revision', session.sourceRevision)
      insertMeta.run('block_count', String(session.texts.length))
      session.db.exec('COMMIT')

      if (session.tempPath && this.diskPath) {
        session.db.close()
        removeDbFiles(this.diskPath)
        renameSync(session.tempPath, this.diskPath)
      } else {
        this.closeMemory()
        this.memDb = session.db
      }
      this.buildSession = null
      this._status = 'ready'
      return 'ready'
    } catch {
      this.abortBuild()
      this._status = 'fallback'
      return 'fallback'
    }
  }

  abortBuild() {
    const session = this.buildSession
    if (!session) return
    this.buildSession = null
    try { session.db.exec('ROLLBACK') } catch { /* ignore */ }
    try { session.db.close() } catch { /* ignore */ }
    if (session.tempPath) removeDbFiles(session.tempPath)
  }

  markBuilding() {
    this._status = 'building'
  }

  disable() {
    this.disabled = true
    this.abortBuild()
    this.closeMemory()
    this._status = 'fallback'
  }

  private closeMemory() {
    if (this.memDb) {
      try { this.memDb.close() } catch { /* ignore */ }
      this.memDb = null
    }
  }

  destroy(removeDisk = false) {
    this.abortBuild()
    this.closeMemory()
    if (removeDisk && this.diskPath) {
      removeDbFiles(this.diskPath)
    }
    this._status = 'fallback'
  }
}
