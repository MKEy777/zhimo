import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import Fastify from 'fastify'
import { BACKUP_APP_VERSION, BACKUP_FORMAT_VERSION, type BackupJobStatus, type BackupManifest } from '../shared/backup.js'
import {
  ARCHIVE_MAGIC,
  extractAndVerifyArchive,
  FRAME_ENTRY_CHUNK,
  FRAME_ENTRY_END,
  FRAME_ENTRY_START,
  FRAME_MANIFEST,
  FRAME_TRAILER,
} from '../server/backup/archive.js'
import { registerBackup } from '../server/backup/index.js'
import { verifyAndPrepareRestoredDir } from '../server/backup/verify.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'

function sha256(buf: Buffer) {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function frame(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head.writeUInt8(type, 0)
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
}

interface CraftEntry {
  headerObj: Record<string, unknown>
  rawContent: Buffer
  compress?: boolean
  overrideFooter?: { size?: number; storedSize?: number; sha256?: string }
  omitFromManifest?: boolean
}

function craftArchive(options: {
  magic?: Buffer
  headerVersion?: number
  flags?: number
  manifestVersion?: number
  entries: CraftEntry[]
  extraManifestEntries?: BackupManifest['entries']
  omitTrailer?: boolean
  corruptManifestDigest?: boolean
  trailingBytes?: Buffer
}): Buffer {
  const header = Buffer.alloc(16)
  ;(options.magic ?? ARCHIVE_MAGIC).copy(header, 0)
  header.writeUInt32BE(options.headerVersion ?? BACKUP_FORMAT_VERSION, 8)
  header.writeUInt32BE(options.flags ?? 0, 12)

  const parts: Buffer[] = [header]
  const manifestEntries: BackupManifest['entries'] = []
  let totalUncompressed = 0

  for (const item of options.entries) {
    parts.push(frame(FRAME_ENTRY_START, Buffer.from(JSON.stringify(item.headerObj), 'utf8')))
    const stored = item.compress ? gzipSync(item.rawContent) : item.rawContent
    if (stored.length > 0) parts.push(frame(FRAME_ENTRY_CHUNK, stored))
    const actualSha = sha256(item.rawContent)
    const footer = {
      size: item.overrideFooter?.size ?? item.rawContent.length,
      storedSize: item.overrideFooter?.storedSize ?? stored.length,
      sha256: item.overrideFooter?.sha256 ?? actualSha,
    }
    parts.push(frame(FRAME_ENTRY_END, Buffer.from(JSON.stringify(footer), 'utf8')))
    totalUncompressed += item.rawContent.length
    if (!item.omitFromManifest) {
      manifestEntries.push({
        path: String(item.headerObj.path),
        kind: (item.headerObj.kind as BackupManifest['entries'][number]['kind']) ?? 'database',
        size: footer.size,
        storedSize: footer.storedSize,
        compression: item.compress ? 'gzip' : 'none',
        sha256: footer.sha256,
      })
    }
  }
  if (options.extraManifestEntries) manifestEntries.push(...options.extraManifestEntries)

  const manifest: BackupManifest = {
    formatVersion: options.manifestVersion ?? BACKUP_FORMAT_VERSION,
    appVersion: BACKUP_APP_VERSION,
    createdAt: new Date().toISOString(),
    hasLegacy: manifestEntries.some(e => e.path === 'data/legacy.json'),
    hasBrowserSettings: manifestEntries.some(e => e.path === 'meta/browser-settings.json'),
    stats: {
      groups: 1, publishedGroups: 0, legacyGroups: 0, sampleHidden: false,
      annotations: 0, privateAnnotations: 0, trashedAnnotations: 0,
      threads: 0, turns: 0, paragraphEdits: 0, readingPositions: 0,
      commissions: 0, activeCommissions: 0, pausedCommissions: 0,
      manuscripts: 0, manuscriptBytes: 0, legacyBytes: 0, databaseBytes: 0, totalEstimatedBytes: totalUncompressed,
    },
    entries: manifestEntries,
    groupSummaries: [],
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
  parts.push(frame(FRAME_MANIFEST, manifestBuf))

  if (!options.omitTrailer) {
    const digest = createHash('sha256').update(manifestBuf).digest()
    if (options.corruptManifestDigest) digest[0] ^= 0xff
    const trailer = Buffer.alloc(1 + 32 + 4 + 8)
    trailer.writeUInt8(FRAME_TRAILER, 0)
    digest.copy(trailer, 1)
    trailer.writeUInt32BE(options.entries.length, 33)
    trailer.writeBigUInt64BE(BigInt(totalUncompressed), 37)
    parts.push(trailer)
  }

  if (options.trailingBytes) parts.push(options.trailingBytes)
  return Buffer.concat(parts)
}

function makeMinimalSqliteBytes(setup?: (db: DatabaseSync) => void): Buffer {
  const dir = makeTempDir('zhimo-p5-sql-')
  try {
    const file = join(dir, 'studio.sqlite3')
    const db = new DatabaseSync(file)
    db.exec('PRAGMA journal_mode=DELETE;')
    setup?.(db)
    db.close()
    return readFileSync(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('损坏归档、未来版本、越界路径、符号链接、重复条目、压缩炸弹与缺件全部被拒绝', async t => {
  const root = makeTempDir('zhimo-p5-faults-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cleanDbBytes = makeMinimalSqliteBytes()

  async function expectReject(name: string, buf: Buffer, pattern: RegExp, limits?: Parameters<typeof extractAndVerifyArchive>[1]['limits']) {
    const out = join(root, name + '-' + randomUUID().slice(0, 6))
    await assert.rejects(
      () => extractAndVerifyArchive(Readable.from([buf]), { targetDir: out, limits }),
      (err: unknown) => {
        assert.ok(err instanceof Error, `${name}: expected Error`)
        assert.match(err.message, pattern, `${name}: got "${err.message}"`)
        return true
      },
    )
  }

  // 1. Random bytes / wrong magic
  await expectReject('bad-magic', Buffer.from('NOT_A_ZHIMO_BACKUP_ARCHIVE_123456'), /格式不正确/)

  // 2. Future version in header
  await expectReject('future-header', craftArchive({
    headerVersion: 99,
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
  }), /更新版本.*v99/)

  // 3. Future version in manifest
  await expectReject('future-manifest', craftArchive({
    manifestVersion: 42,
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
  }), /版本过新.*v42/)

  // 4. Truncated archive (missing trailer)
  await expectReject('truncated', craftArchive({
    omitTrailer: true,
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
  }), /不完整|截断/)

  // 5. Trailing garbage bytes
  await expectReject('trailing', craftArchive({
    trailingBytes: Buffer.from('EXTRA_GARBAGE'),
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
  }), /多余未校验字节/)

  // 6. Checksum mismatch
  await expectReject('bad-checksum', craftArchive({
    entries: [{
      headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' },
      rawContent: cleanDbBytes,
      overrideFooter: { sha256: 'f'.repeat(64) },
    }],
  }), /校验和不一致/)

  // 7. Corrupt manifest digest
  await expectReject('bad-manifest-digest', craftArchive({
    corruptManifestDigest: true,
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
  }), /清单摘要校验失败/)

  // 8. Path traversal, absolute path, Windows drive path, and index dir
  for (const badPath of ['../evil.txt', '/etc/passwd', 'C:/Windows/win.ini', 'materials/job1/../evil', 'materials/job1/index']) {
    await expectReject('bad-path', craftArchive({
      entries: [{ headerObj: { path: badPath, kind: 'manuscript', compression: 'none' }, rawContent: Buffer.from('x') }],
    }), /越界|绝对路径|不允许|不支持/)
  }

  // 9. Symlink / unknown field rejected by strict entry schema
  await expectReject('symlink-field', craftArchive({
    entries: [{
      headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none', type: 'symlink', target: '/etc/passwd' },
      rawContent: cleanDbBytes,
    }],
  }), /不支持的字段|链接/)

  // 10. Duplicate entries (exact & Windows case-insensitive collision!)
  await expectReject('dup-exact', craftArchive({
    entries: [
      { headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes },
      { headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes },
    ],
  }), /重复或冲突/)

  await expectReject('dup-case', craftArchive({
    entries: [
      { headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes },
      { headerObj: { path: 'materials/JobA/Book1', kind: 'manuscript', compression: 'none' }, rawContent: Buffer.from('a') },
      { headerObj: { path: 'materials/joba/book1', kind: 'manuscript', compression: 'none' }, rawContent: Buffer.from('b') },
    ],
  }), /重复或冲突/)

  // 11. Gzip bomb / oversized decompression stopped mid-stream!
  const bombPayload = Buffer.alloc(1024 * 1024, 0x30) // 1 MiB of zeros compresses to ~1 KiB
  await expectReject('gzip-bomb', craftArchive({
    entries: [{
      headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'gzip' },
      rawContent: bombPayload,
      compress: true,
    }],
  }), /超过允许上限/, { maxEntryBytes: 128 * 1024, maxTotalBytes: 256 * 1024 })

  // 12. Missing studio.sqlite3
  await expectReject('missing-db', craftArchive({
    entries: [{ headerObj: { path: 'data/legacy.json', kind: 'legacy', compression: 'none' }, rawContent: Buffer.from('[]') }],
  }), /缺少核心数据库/)

  // 13. Missing file declared in manifest
  await expectReject('missing-manifest-file', craftArchive({
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: cleanDbBytes }],
    extraManifestEntries: [{
      path: 'materials/job1/book1', kind: 'manuscript', size: 10, storedSize: 10, compression: 'none', sha256: 'a'.repeat(64),
    }],
  }), /数量不一致|缺少/)
})

test('损坏 SQLite、外键违例、夹带凭据、缺少原稿文件、权限/文件锁、磁盘空间不足与超大流式上传', async t => {
  const dir = makeTempDir('zhimo-p5-db-faults-')
  const lowDiskDir = join(dir, 'low-disk')
  const lowDb = new DatabaseSync(join(dir, 'low.sqlite3'))
  const lowApp = Fastify({ bodyLimit: 256 * 1024 })
  registerReader(lowApp, lowDb, [sampleBundle()])
  await registerBackup(lowApp, {
    db: lowDb,
    dataDir: lowDiskDir,
    defaultDir: lowDiskDir,
    customDir: false,
    busy: () => false,
    getAvailableSpace: async () => 1024,
  })

  const streamDir = join(dir, 'stream-big')
  const streamDb = new DatabaseSync(join(dir, 'stream.sqlite3'))
  const streamApp = Fastify({ bodyLimit: 256 * 1024 })
  registerReader(streamApp, streamDb, [sampleBundle()])
  await registerBackup(streamApp, { db: streamDb, dataDir: streamDir, defaultDir: streamDir, customDir: false, busy: () => false })

  t.after(async () => {
    await streamApp.close()
    streamDb.close()
    await lowApp.close()
    lowDb.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
  })

  // 0. Permission (EACCES) and file-lock (EBUSY) stream faults clean up and return clear errors
  for (const [code, pattern] of [['EACCES', /权限/], ['EBUSY', /占用/]] as const) {
    const errStream = new Readable({
      read() {
        const err = Object.assign(new Error(code), { code })
        this.destroy(err)
      },
    })
    const out = join(dir, `fs-${code}`)
    await assert.rejects(() => extractAndVerifyArchive(errStream, { targetDir: out }), pattern)
  }

  // 1. Corrupted SQLite bytes inside valid archive envelope
  const corruptDir = join(dir, 'corrupt-sql')
  const corruptArchive = craftArchive({
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: Buffer.from('NOT_A_VALID_SQLITE_FILE_AT_ALL') }],
  })
  await extractAndVerifyArchive(Readable.from([corruptArchive]), { targetDir: corruptDir })
  await assert.rejects(() => verifyAndPrepareRestoredDir(corruptDir), /损坏|无法打开/)

  // 2. Foreign key violation inside SQLite DB
  const fkDb = makeMinimalSqliteBytes(db => {
    db.exec(`
      PRAGMA foreign_keys=OFF;
      CREATE TABLE commission (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE manuscript (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
        hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
      );
      INSERT INTO manuscript VALUES ('missing-commission', 'book-1', 'abc', '[]');
    `)
  })
  const fkDir = join(dir, 'fk-fail')
  await extractAndVerifyArchive(Readable.from([craftArchive({
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: fkDb }],
  })]), { targetDir: fkDir })
  await assert.rejects(() => verifyAndPrepareRestoredDir(fkDir), /外键引用/)

  // 3. Smuggled agent_credential rows inside archive DB
  const credDb = makeMinimalSqliteBytes(db => {
    db.exec(`
      CREATE TABLE agent_credential (endpoint TEXT PRIMARY KEY, ciphertext BLOB NOT NULL);
      INSERT INTO agent_credential VALUES ('https://evil/v1', X'deadbeef');
    `)
  })
  const credDir = join(dir, 'smuggled-cred')
  await extractAndVerifyArchive(Readable.from([craftArchive({
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: credDb }],
  })]), { targetDir: credDir })
  await assert.rejects(() => verifyAndPrepareRestoredDir(credDir), /密钥|凭据|连接配置/)

  // 4. Manuscript table row missing corresponding file on disk
  const missingMatDb = makeMinimalSqliteBytes(db => {
    db.exec(`
      CREATE TABLE commission (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE manuscript (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
        hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
      );
      INSERT INTO commission VALUES ('job1', 0, '{"id":"job1","title":"T","revision":0,"status":"draft","stage":"inspect","materials":[],"question":"","detail":"","usage":0,"completed":0,"total":0,"work":{"taskId":"t1","sourceFingerprint":"","evidence":[],"sections":[],"gaps":[],"attempts":0}}');
      INSERT INTO manuscript VALUES ('job1', 'book1', 'hash1', '[]');
    `)
  })
  const missingMatDir = join(dir, 'missing-mat')
  await extractAndVerifyArchive(Readable.from([craftArchive({
    entries: [{ headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'none' }, rawContent: missingMatDb }],
  })]), { targetDir: missingMatDir })
  await assert.rejects(() => verifyAndPrepareRestoredDir(missingMatDir), /缺少.*原稿文件/)

  // 5. Insufficient disk space on backup create & preflight (returns HTTP 507 & keeps original intact)
  const lowCreate = await lowApp.inject({ method: 'POST', url: '/api/backups', payload: {} })
  assert.equal(lowCreate.statusCode, 202)
  const lowId = (lowCreate.json() as BackupJobStatus).id
  let finalStatus: BackupJobStatus | undefined
  for (let i = 0; i < 40; i++) {
    const poll = (await lowApp.inject(`/api/backups/${lowId}`)).json() as BackupJobStatus
    if (poll.state !== 'running') { finalStatus = poll; break }
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(finalStatus?.state, 'failed')
  assert.match(finalStatus?.error ?? '', /磁盘可用空间不足/)

  const lowPre = await lowApp.inject({
    method: 'POST',
    url: '/api/backups/preflight',
    headers: { 'content-type': 'application/octet-stream' },
    payload: Buffer.from('anything'),
  })
  assert.equal(lowPre.statusCode, 507)

  // 6. Streaming upload larger than Fastify's 256 KiB JSON bodyLimit (~1.2 MiB archive)
  const bigManuscript = Buffer.alloc(1200 * 1024, 0x42)
  const bigSql = makeMinimalSqliteBytes(db => {
    db.exec(`
      CREATE TABLE commission (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE manuscript (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
        hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
      );
      INSERT INTO commission VALUES ('bigjob1', 0, '{"id":"bigjob1","title":"Big","revision":0,"status":"draft","stage":"inspect","materials":[],"question":"","detail":"","usage":0,"completed":0,"total":0,"work":{"taskId":"t1","sourceFingerprint":"","evidence":[],"sections":[],"gaps":[],"attempts":0}}');
      INSERT INTO manuscript VALUES ('bigjob1', 'bigbook1', '${sha256(bigManuscript)}', '[]');
    `)
  })
  const bigArchive = craftArchive({
    entries: [
      { headerObj: { path: 'data/studio.sqlite3', kind: 'database', compression: 'gzip' }, rawContent: bigSql, compress: true },
      { headerObj: { path: 'materials/bigjob1/bigbook1', kind: 'manuscript', compression: 'none' }, rawContent: bigManuscript, compress: false },
    ],
  })
  assert.ok(bigArchive.length > 1024 * 1024, 'Test archive exceeds 1 MiB (> 256 KiB JSON limit)')
  const bigPreRes = await streamApp.inject({
    method: 'POST',
    url: '/api/backups/preflight',
    headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'big.zmbak' },
    payload: bigArchive,
  })
  assert.equal(bigPreRes.statusCode, 200, bigPreRes.body)
  assert.equal(bigPreRes.json().verified, true)
})
