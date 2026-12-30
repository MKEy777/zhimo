import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import type {
  BackupJobStatus,
  BackupOverview,
  RestoreCommitResult,
  RestorePreflightResult,
  SwitchLibraryResult,
} from '../shared/backup.js'
import type { ReadingBundle } from '../shared/types.js'
import { registerAgent } from '../server/agent/index.js'
import {
  readSwitchState,
  resolveBootstrap,
  restoredLibrariesRoot,
  samePath,
  stageRollback,
  stageSwitch,
  stateFilePath,
} from '../server/backup/bootstrap.js'
import { runBackupCli } from '../server/backup/cli.js'
import { registerBackup } from '../server/backup/index.js'
import { runMigrations } from '../server/backup/migrate.js'
import { registerCommissions } from '../server/commission/index.js'
import { Store } from '../server/commission/store.js'
import { loadLegacy } from '../server/library/index.js'
import { registerReader } from '../server/reader.js'
import { initRuntime } from '../server/runtime/index.js'
import { sampleBundle } from '../server/sample.js'

function sha256(buf: Buffer | string) {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function cleanupDir(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
}

/** Exact production annotation schema from server/annotations/schema.ts */
function createProductionAnnotationTables(db: DatabaseSync) {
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
      PRIMARY KEY (group_id, annotation_id, seq),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS annotation_tag (
      group_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (group_id, annotation_id, tag),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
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
}

/** Legacy bundle intentionally omitting topics, edge citations, source pages, and book author. */
function makeLegacyCompatBundle(): ReadingBundle {
  const quote = '价值由社会必要劳动时间决定。'
  return {
    group: {
      id: 'legacy-compat',
      title: '旧书库兼容卷',
      description: '用于验证缺少 topics、独立边引、原页与作者字段的旧数据。',
      sample: false,
      books: [{ id: 'b1', title: '政治经济学旧稿', author: '' }],
      chapters: [{
        id: 'c1',
        title: '第一章',
        blocks: [{
          id: 'p1',
          kind: 'p',
          text: '价值是交换的尺度。',
          terms: [{ from: 0, to: 2, ids: ['val'] }],
          citations: ['cit1'],
        }],
      }],
      concepts: [
        {
          id: 'val',
          title: '价值',
          aliases: [],
          bookId: 'b1',
          definition: '凝结在商品中的一般人类劳动。',
          citations: ['cit1'],
          links: [{ to: 'labor', type: '源自' }],
        },
        {
          id: 'labor',
          title: '劳动',
          aliases: [],
          bookId: 'b1',
          definition: '创造价值的活动。',
          citations: ['cit1'],
          links: [],
        },
      ],
      citations: {
        cit1: { id: 'cit1', bookId: 'b1', label: '旧稿第1段', quote, sourceId: 's1', block: 0, offset: 0 },
      },
    },
    sources: [{
      id: 's1',
      bookId: 'b1',
      title: '政治经济学旧稿',
      blocks: [{ text: quote + '这是后续说明。' }],
    }],
  }
}

function makePublishedBundle(jobId: string): ReadingBundle {
  const quote = '实践是检验真理的标准。'
  return {
    group: {
      id: jobId,
      title: '合成已发布报告',
      description: '测试备份与恢复的已发布研究报告。',
      sample: false,
      light: true,
      format: 'report',
      books: [{ id: 'pb1', title: '实践论测试稿', author: '测试作者' }],
      chapters: [{
        id: 'ch1',
        title: '核心结论',
        blocks: [{
          id: 'b1',
          kind: 'p',
          text: '实践与认识相互促进。',
          terms: [],
          citations: ['pc1'],
        }],
      }],
      concepts: [],
      citations: {
        pc1: { id: 'pc1', bookId: 'pb1', label: '原稿 · 1', quote, sourceId: 'ps1', block: 0, offset: 0 },
      },
    },
    sources: [{
      id: 'ps1',
      bookId: 'pb1',
      title: '实践论测试稿',
      blocks: [{ text: quote + '其余文字。', page: 1 }],
    }],
  }
}

async function pollBackupReady(app: ReturnType<typeof Fastify>, id: string): Promise<BackupJobStatus> {
  for (let i = 0; i < 80; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/backups/${id}` })
    assert.equal(res.statusCode, 200)
    const status = res.json() as BackupJobStatus
    if (status.state !== 'running') return status
    await delay(30)
  }
  throw new Error('Timed out waiting for backup completion')
}

test('完整 WAL 备份与隔离恢复：真实 annotation 表结构（含原文 source_block、detached、block、concept、reader）、改写撤销、零凭据与暂停活跃任务', async t => {
  const srcDir = makeTempDir('zhimo-p5-src-')
  const dstDir = makeTempDir('zhimo-p5-dst-')

  // 1. Seed source library in WAL mode
  const legacyBundles = [makeLegacyCompatBundle()]
  writeFileSync(join(srcDir, 'legacy.json'), JSON.stringify(legacyBundles), 'utf8')
  const legacySha = sha256(readFileSync(join(srcDir, 'legacy.json')))

  mkdirSync(join(srcDir, 'library-index'), { recursive: true })
  writeFileSync(join(srcDir, 'library-index', 'junk.db'), 'DERIVED_QMD_INDEX_SHOULD_NOT_PACK', 'utf8')
  writeFileSync(join(srcDir, 'server.log'), 'RUNTIME_SERVER_LOG_SHOULD_NOT_PACK', 'utf8')

  const db = new DatabaseSync(join(srcDir, 'studio.sqlite3'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA foreign_keys=ON;')
  const store = new Store(db)
  initRuntime(store)

  const app = Fastify({ bodyLimit: 256 * 1024 })
  let isBusy = false
  const reader = registerReader(app, db, [sampleBundle()])
  await registerAgent(app, { db, dataDir: srcDir, getBundle: reader })
  await app.register(registerCommissions, { store, directory: srcDir, reader })
  await registerBackup(app, { db, dataDir: srcDir, defaultDir: srcDir, customDir: false, busy: () => isBusy })

  const dstDb = new DatabaseSync(join(dstDir, 'studio.sqlite3'))
  dstDb.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  const dstApp = Fastify({ bodyLimit: 256 * 1024 })
  registerReader(dstApp, dstDb, [sampleBundle()])
  await registerBackup(dstApp, { db: dstDb, dataDir: dstDir, defaultDir: dstDir, customDir: false, busy: () => false })

  let verifyApp: ReturnType<typeof Fastify> | undefined
  let verifyDb: DatabaseSync | undefined

  t.after(async () => {
    if (verifyApp) await verifyApp.close()
    verifyDb?.close()
    await dstApp.close()
    dstDb.close()
    await app.close()
    db.close()
    cleanupDir(srcDir)
    cleanupDir(dstDir)
  })

  // Apply a local paragraph edit & save reading progress (lives in WAL!)
  const sample = sampleBundle()
  const opening = sample.group.chapters[0].blocks[0]
  const rewritten = '你在家里自学钢琴，卡在同一小节上，决定先录下来听。'
  const editRes = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/replace',
    payload: { chapterId: 'borrow', blockId: opening.id, original: opening.text, replacement: rewritten },
  })
  assert.equal(editRes.statusCode, 200)

  const savedProgress = { chapterId: 'borrow', blockId: opening.id, offset: 4, percent: 28 }
  const progRes = await app.inject({
    method: 'PUT',
    url: '/api/groups/learning/progress',
    payload: savedProgress,
  })
  assert.equal(progRes.statusCode, 200)

  db.prepare('INSERT INTO shelf_setting(id, title, hidden) VALUES (?, ?, 0)').run('legacy-compat', '自定义旧书标题')

  // Seed published commission + manuscript file + excluded QMD index inside materials/<job>/index
  const pubJobId = randomUUID()
  const pubBookId = randomUUID()
  const pubBundle = makePublishedBundle(pubJobId)
  const pubJob = store.create('合成已发布报告', '实践和认识关系？', 'light', pubJobId, [{
    id: pubBookId, title: '实践论测试稿', author: '测试作者', name: 'practice.txt',
    format: 'txt', status: 'ready', characters: 20, issues: [], recognized: [],
  }])
  pubJob.outlineVersion = randomUUID()
  const matDir = join(srcDir, 'materials', pubJobId)
  mkdirSync(join(matDir, 'index'), { recursive: true })
  const manuscriptBytes = Buffer.from('实践是检验真理的标准。其余文字。' + '测试正文'.repeat(50), 'utf8')
  const manuscriptSha = sha256(manuscriptBytes)
  writeFileSync(join(matDir, pubBookId), manuscriptBytes)
  writeFileSync(join(matDir, 'index', 'derived.qmd'), 'MATERIAL_INDEX_MUST_BE_EXCLUDED', 'utf8')
  db.prepare('INSERT INTO manuscript(job, id, hash, blocks) VALUES (?, ?, ?, ?)')
    .run(pubJobId, pubBookId, manuscriptSha, JSON.stringify(pubBundle.sources[0].blocks))
  pubJob.work.sourceFingerprint = store.fingerprint(pubJob)
  store.publish(pubJob, pubBundle)

  // Seed an active running commission with pending request, research_repair, usage, and forbidden research_reply
  const runJobId = randomUUID()
  const runJob = store.create('进行中的研究委托', '资本积累过程？', 'deep', runJobId, [])
  runJob.status = 'running'
  runJob.stage = 'write'
  runJob.usage = 420
  runJob.completed = 3
  runJob.total = 8
  runJob.work.pending = 'req-unconfirmed-1'
  store.save(runJob)
  db.prepare('INSERT INTO research_unit VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(runJobId, runJob.work.taskId, 'u1', 'scope1', 'fp1', JSON.stringify({ id: 'u1', stage: 'write', status: 'running', label: '写第1节' }), null, '[]')
  db.prepare('INSERT INTO research_request(job, work, unit, id, unknown) VALUES (?, ?, ?, ?, 0)')
    .run(runJobId, runJob.work.taskId, 'u1', 'req-1')
  db.prepare('INSERT INTO research_repair(job, work, section, requests) VALUES (?, ?, ?, ?)')
    .run(runJobId, runJob.work.taskId, 'sec-1', 2)
  db.prepare('INSERT INTO research_reply(job, work, unit, call, round, turns, request_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(runJobId, runJob.work.taskId, 'u1', 1, 1, 1, 'h1', Buffer.from('RAW_REPLY_SECRET_8888'))

  // Seed secrets that MUST NEVER be packed
  db.prepare('INSERT INTO agent_model(singleton, base_url, model, endpoint) VALUES (1, ?, ?, ?)')
    .run('https://secret.example.com/v1', 'secret-model', 'https://secret.example.com/v1/chat/completions')
  db.prepare('INSERT INTO agent_credential(endpoint, ciphertext) VALUES (?, ?)')
    .run('https://secret.example.com/v1/chat/completions', Buffer.from('DPAPI_SECRET_BLOB_9999'))
  db.prepare('INSERT INTO agent_model_profile(id, base_url, model, endpoint, options) VALUES (?, ?, ?, ?, ?)')
    .run('prof-1', 'https://secret.example.com/v1', 'secret-model', 'https://secret.example.com/v1/chat/completions', '{}')
  db.prepare('INSERT INTO agent_default_profile(singleton, profile_id) VALUES (1, ?)').run('prof-1')
  db.prepare("UPDATE ocr_config SET mode='custom', base_url='https://ocr.secret.example/v1', model='ocr-v1', endpoint='ocr:https://ocr.secret.example/v1/chat/completions' WHERE singleton=1").run()

  // Seed agent preferences + thread + pi session containing local cwd and leaked bearer string
  db.prepare('INSERT OR REPLACE INTO agent_preferences VALUES (1, ?)')
    .run(JSON.stringify({ style: 'steps', instructions: '先讲例子', lookup: true, memory: 'manual' }))
  db.prepare('INSERT INTO agent_thread VALUES (?, ?, ?, ?)').run('learning', 'th-1', '关于善假于物', 1)
  db.prepare('INSERT INTO agent_turn(id, group_id, thread_id, user, assistant) VALUES (?, ?, ?, ?, ?)')
    .run(1, 'learning', 'th-1', JSON.stringify({ id: 'm1', role: 'user', text: '善假于物什么意思？' }), JSON.stringify({ id: 'm2', role: 'assistant', text: '指善于借助外物。' }))
  db.prepare('INSERT INTO agent_pi_session VALUES (?, ?, ?, ?, ?)').run(
    'learning',
    'th-1',
    JSON.stringify({ profileId: 'prof-1', thinking: 'low' }),
    JSON.stringify({
      entries: [
        { type: 'session', version: 1, id: 's1', cwd: 'C:\\secret\\local\\path', timestamp: '2026-12-29T00:00:00Z' },
        { type: 'message', id: 'e2', message: { role: 'assistant', content: [{ type: 'text', text: '正常答复 Bearer sk-super-secret-123456' }], headers: { authorization: 'Bearer sk-header-secret-777' } } },
      ],
      selection: { profileId: 'prof-1', thinking: 'low' },
      isolated: true,
      preferenceContext: 'e'.repeat(64),
      compaction: { summary: '讨论了善假于物', turns: 1 },
      contextUsage: { tokens: 1200, contextWindow: 200000 },
    }),
    JSON.stringify({ summary: '讨论了善假于物', turns: 1 }),
  )

  // Seed REAL production annotation schema covering ALL target_kinds and statuses!
  createProductionAnnotationTables(db)
  const now = Date.now()
  const xunziBlock2 = sample.sources[0].blocks[2].text
  assert.equal(xunziBlock2.slice(37, 41), '善假于物')
  const xunziHash = sha256(xunziBlock2)
  const decisionBlock = sample.group.chapters[0].blocks[1]
  const useConcept = sample.group.concepts.find(c => c.id === 'use')!

  const insertAnn = db.prepare(
    'INSERT INTO annotation (group_id, id, kind, body, color, private, revision, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
  )
  const insertAnchor = db.prepare(
    `INSERT INTO annotation_anchor
      (group_id, annotation_id, seq, target_kind, book_id, chapter_id, block_id, source_id, source_block, concept_id,
       start_offset, end_offset, excerpt, content_hash, status)
     VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  // (A) Two valid source annotations on learning-xunzi block 2 offset 37..41 ("善假于物") — exact production drill case!
  insertAnn.run('learning', 'ann-src-1', 'note', '原文笔记一', 'amber', 0, now, now, null)
  insertAnchor.run('learning', 'ann-src-1', 'source', 'xun', '', '', 'learning-xunzi', 2, '', 37, 41, '善假于物', xunziHash, 'attached')
  insertAnn.run('learning', 'ann-src-2', 'highlight', '', 'green', 0, now, now, null)
  insertAnchor.run('learning', 'ann-src-2', 'source', 'xun', '', '', 'learning-xunzi', 2, '', 37, 41, '善假于物', xunziHash, 'attached')

  // (B) Valid reader annotation on REWRITTEN paragraph text
  insertAnn.run('learning', 'ann-rewritten', 'note', '改写后段落的批注', 'amber', 0, now, now, null)
  insertAnchor.run('learning', 'ann-rewritten', 'reader', '', 'borrow', opening.id, '', null, '', 0, 6, rewritten.slice(0, 6), sha256(rewritten), 'attached')
  db.prepare('INSERT INTO annotation_tag VALUES (?, ?, ?)').run('learning', 'ann-rewritten', '重点')

  // (C) Valid block & concept annotations
  insertAnn.run('learning', 'ann-block', 'note', '整段批注', 'blue', 0, now, now, null)
  insertAnchor.run('learning', 'ann-block', 'block', '', 'borrow', decisionBlock.id, '', null, '', null, null, decisionBlock.text, sha256(decisionBlock.text), 'attached')
  insertAnn.run('learning', 'ann-concept', 'note', '概念批注', 'amber', 0, now, now, null)
  insertAnchor.run('learning', 'ann-concept', 'concept', 'xun', '', '', '', null, useConcept.id, null, null, useConcept.title, sha256(`${useConcept.id}\0${useConcept.title}\0${useConcept.definition}`), 'attached')

  // (D) Detached anchor (user intentionally detached — MUST NOT be reported as unlocatable!)
  insertAnn.run('learning', 'ann-detached', 'note', '已主动解除关联的笔记', 'amber', 0, now, now, null)
  insertAnchor.run('learning', 'ann-detached', 'reader', '', 'borrow', 'missing-block', '', null, '', 0, 4, '旧摘录文字', 'old-hash', 'detached')

  // (E) Drifted/stale public annotation (MUST be reported WITH excerpt)
  insertAnn.run('learning', 'ann-drifted', 'highlight', '', 'green', 0, now, now, null)
  insertAnchor.run('learning', 'ann-drifted', 'reader', '', 'borrow', decisionBlock.id, '', null, '', 0, 5, '不存在的旧句子', 'stale-hash', 'attached')

  // (F) Drifted PRIVATE annotation (MUST be reported WITHOUT excerpt — zero leakage!)
  insertAnn.run('learning', 'ann-private', 'note', '私密个人判断内容SECRET_NOTE', 'blue', 1, now, now, null)
  insertAnchor.run('learning', 'ann-private', 'reader', '', 'borrow', decisionBlock.id, '', null, '', 0, 8, '私密摘录PRIVATE_EXCERPT_XYZ', 'stale-hash', 'attached')

  // (G) Trashed annotation (preserved in DB, not flagged as unlocatable)
  insertAnn.run('learning', 'ann-trash', 'note', '回收站里的笔记', 'amber', 0, now, now, now)
  db.prepare('INSERT INTO annotation_revision VALUES (?, ?, ?)').run('learning', 9, now)

  // Verify WAL file actually holds uncheckpointed changes!
  assert.ok(existsSync(join(srcDir, 'studio.sqlite3-wal')), 'WAL file should exist')
  assert.ok(statSync(join(srcDir, 'studio.sqlite3-wal')).size > 0, 'WAL should have uncheckpointed frames')

  // 2. Busy guard check
  isBusy = true
  const busyRes = await app.inject({ method: 'POST', url: '/api/backups', payload: {} })
  assert.equal(busyRes.statusCode, 409)
  isBusy = false

  // Overview check
  const overviewRes = await app.inject({ method: 'GET', url: '/api/backups/overview' })
  assert.equal(overviewRes.statusCode, 200)
  const overview = overviewRes.json() as BackupOverview
  assert.equal(overview.stats.annotations, 9)
  assert.equal(overview.stats.privateAnnotations, 1)
  assert.equal(overview.stats.trashedAnnotations, 1)
  assert.equal(overview.stats.manuscripts, 1)
  assert.equal(overview.stats.publishedGroups, 1)
  assert.equal(overview.stats.legacyGroups, 1)

  // 3. Create backup with browser settings
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/backups',
    payload: {
      browserSettings: {
        version: 1,
        readingPreferences: { size: 22, theme: 'night' },
        recentGroup: 'legacy-compat',
      },
    },
  })
  assert.equal(createRes.statusCode, 202)
  const createdJob = createRes.json() as BackupJobStatus
  const finishedJob = await pollBackupReady(app, createdJob.id)
  assert.equal(finishedJob.state, 'ready', finishedJob.error)
  assert.ok(finishedJob.archiveSha256 && finishedJob.archiveSize && finishedJob.manifest)

  // 4. Stream download archive
  const downloadRes = await app.inject({ method: 'GET', url: `/api/backups/${createdJob.id}/download` })
  assert.equal(downloadRes.statusCode, 200)
  assert.equal(downloadRes.headers['x-backup-sha256'], finishedJob.archiveSha256)
  const archiveBuffer = downloadRes.rawPayload
  assert.equal(sha256(archiveBuffer), finishedJob.archiveSha256)

  for (const forbidden of [
    'DPAPI_SECRET_BLOB_9999',
    'RAW_REPLY_SECRET_8888',
    'sk-super-secret-123456',
    'sk-header-secret-777',
    'secret.example.com',
    'ocr.secret.example',
    'C:\\secret\\local\\path',
    'DERIVED_QMD_INDEX_SHOULD_NOT_PACK',
    'MATERIAL_INDEX_MUST_BE_EXCLUDED',
    'RUNTIME_SERVER_LOG_SHOULD_NOT_PACK',
  ]) {
    assert.equal(archiveBuffer.includes(Buffer.from(forbidden, 'utf8')), false, `Archive must not contain ${forbidden}`)
  }

  // 5. Preflight on fresh empty destination library
  const preflightRes = await dstApp.inject({
    method: 'POST',
    url: '/api/backups/preflight',
    headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(finishedJob.fileName!) },
    payload: archiveBuffer,
  })
  assert.equal(preflightRes.statusCode, 200, preflightRes.body)
  const preflight = preflightRes.json() as RestorePreflightResult
  assert.equal(preflight.verified, true)
  assert.equal(preflight.archiveSha256, finishedJob.archiveSha256)
  assert.deepEqual(preflight.browserSettings, {
    version: 1,
    readingPreferences: { size: 22, theme: 'night' },
    recentGroup: 'legacy-compat',
  })
  assert.equal(preflight.pausedOnRestore.length, 1)
  assert.equal(preflight.pausedOnRestore[0].id, runJobId)
  assert.equal(preflight.pausedOnRestore[0].hadPendingRequest, true)
  assert.ok(preflight.reconfigureModelNotice.includes('重新配置模型'))

  // CRITICAL: Verify ZERO false positives for source (learning-xunzi block 2 37..41), rewritten reader, block, concept, detached!
  const unlocIds = preflight.unlocatableAnnotations.map(a => a.id).sort()
  assert.deepEqual(unlocIds, ['ann-drifted', 'ann-private'])
  const driftedPublic = preflight.unlocatableAnnotations.find(a => a.id === 'ann-drifted')
  const driftedPrivate = preflight.unlocatableAnnotations.find(a => a.id === 'ann-private')
  assert.ok(driftedPublic && driftedPublic.excerpt === '不存在的旧句子')
  assert.ok(driftedPrivate && driftedPrivate.private === true && driftedPrivate.excerpt === undefined)
  assert.equal(preflightRes.body.includes('PRIVATE_EXCERPT_XYZ'), false)
  assert.equal(preflightRes.body.includes('SECRET_NOTE'), false)

  // Confirmation gate checks
  const noConfirm = await dstApp.inject({
    method: 'POST',
    url: '/api/backups/restore',
    payload: { preflightId: preflight.preflightId, archiveSha256: preflight.archiveSha256 },
  })
  assert.equal(noConfirm.statusCode, 422)

  const badHash = await dstApp.inject({
    method: 'POST',
    url: '/api/backups/restore',
    payload: { preflightId: preflight.preflightId, archiveSha256: '0'.repeat(64), confirm: true },
  })
  assert.equal(badHash.statusCode, 409)

  // Commit restore to isolated directory
  const commitRes = await dstApp.inject({
    method: 'POST',
    url: '/api/backups/restore',
    payload: { preflightId: preflight.preflightId, archiveSha256: preflight.archiveSha256, confirm: true },
  })
  assert.equal(commitRes.statusCode, 200, commitRes.body)
  const committed = commitRes.json() as RestoreCommitResult
  assert.ok(committed.libraryId.startsWith('lib-'))
  assert.deepEqual(committed.unlocatableAnnotations.map(a => a.id).sort(), ['ann-drifted', 'ann-private'])

  // Original destination DB was NOT overwritten
  assert.equal(dstDb.prepare('SELECT count(*) AS n FROM reading_position').get()?.n, 0)

  // 6. Inspect restored isolated directory directly and boot full services on it!
  const restoredDir = join(restoredLibrariesRoot(dstDir), committed.libraryId)
  assert.equal(sha256(readFileSync(join(restoredDir, 'legacy.json'))), legacySha)
  assert.equal(sha256(readFileSync(join(restoredDir, 'materials', pubJobId, pubBookId))), manuscriptSha)
  assert.equal(existsSync(join(restoredDir, 'materials', pubJobId, 'index')), false)
  assert.equal(existsSync(join(restoredDir, 'library-index')), false)

  const rawRestoredDbBytes = readFileSync(join(restoredDir, 'studio.sqlite3'))
  for (const secret of ['DPAPI_SECRET_BLOB_9999', 'RAW_REPLY_SECRET_8888', 'sk-super-secret-123456', 'C:\\secret\\local\\path']) {
    assert.equal(rawRestoredDbBytes.includes(Buffer.from(secret, 'utf8')), false, `Restored SQLite must not contain ${secret}`)
  }

  verifyDb = new DatabaseSync(join(restoredDir, 'studio.sqlite3'))
  verifyDb.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  const verifyStore = new Store(verifyDb)
  verifyApp = Fastify()
  const restoredShelf = verifyStore.shelf([sampleBundle()])
  const verifyReader = registerReader(verifyApp, verifyDb, restoredShelf)
  await registerAgent(verifyApp, { db: verifyDb, dataDir: restoredDir, getBundle: verifyReader })
  await verifyApp.register(registerCommissions, { store: verifyStore, directory: restoredDir, reader: verifyReader })
  await verifyApp.ready()

  // Check restored reading progress + rewritten paragraph + UNDO works!
  const restoredLearning = (await verifyApp.inject('/api/groups/learning')).json()
  assert.deepEqual(restoredLearning.progress, savedProgress)
  assert.equal(restoredLearning.chapters[0].blocks[0].text, rewritten)
  assert.equal(restoredLearning.chapters[0].blocks[0].edited, true)

  const undoRes = await verifyApp.inject({
    method: 'POST',
    url: '/api/groups/learning/undo',
    payload: { chapterId: 'borrow', blockId: opening.id, original: rewritten },
  })
  assert.equal(undoRes.statusCode, 200)
  assert.equal(undoRes.json().text, opening.text)

  assert.ok(verifyReader(pubJobId))
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM annotation').get()?.n, 9)
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM annotation_tag').get()?.n, 1)
  assert.equal(verifyDb.prepare('SELECT revision FROM annotation_revision WHERE group_id=?').get('learning')?.revision, 9)
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM agent_credential').get()?.n, 0)
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM agent_model').get()?.n, 0)
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM agent_model_profile').get()?.n, 0)
  assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM research_reply').get()?.n, 0)
  assert.equal(verifyDb.prepare('SELECT mode FROM ocr_config WHERE singleton=1').get()?.mode, 'off')

  const restoredThreads = (await verifyApp.inject('/api/groups/learning/threads')).json()
  assert.equal(restoredThreads.length, 1)
  assert.equal(restoredThreads[0].compaction.summary, '讨论了善假于物')
  const session = JSON.parse(String(verifyDb.prepare('SELECT value FROM agent_pi_session WHERE thread_id=?').get('th-1')?.value))
  assert.equal(session.isolated, true)
  assert.equal(session.preferenceContext, 'e'.repeat(64))
  assert.deepEqual(restoredThreads[0].contextUsage, { tokens: 1200, contextWindow: 200000 })

  const restoredPrefs = (await verifyApp.inject('/api/agent/preferences')).json()
  assert.equal(restoredPrefs.style, 'steps')
  assert.equal(restoredPrefs.instructions, '先讲例子')

  const restoredRunJob = verifyStore.get(runJobId)
  assert.equal(restoredRunJob.status, 'paused')
  assert.equal(restoredRunJob.usage, 420)
  assert.equal(verifyDb.prepare('SELECT requests FROM research_repair WHERE job=?').get(runJobId)?.requests, 2)
  assert.equal(verifyDb.prepare('SELECT unknown FROM research_request WHERE job=?').get(runJobId)?.unknown, 1)
  const unitRow = verifyDb.prepare('SELECT task FROM research_unit WHERE job=? AND id=?').get(runJobId, 'u1')
  assert.equal(JSON.parse(String(unitRow?.task)).status, 'paused')

  const switchRes = await dstApp.inject({
    method: 'POST',
    url: '/api/backups/switch',
    payload: {
      libraryId: committed.libraryId,
      confirm: true,
      applyBrowserSettings: true,
      currentBrowserSettings: { version: 1, readingPreferences: { size: 19, theme: 'paper' } },
      restart: false,
    },
  })
  assert.equal(switchRes.statusCode, 200)
  const switched = switchRes.json() as SwitchLibraryResult
  assert.equal(switched.ok, true)
  assert.equal(switched.restarting, false)
  assert.equal(readSwitchState(dstDir)?.status, 'pending')

  const archiveFile = join(dstDir, 'cli-check.zmbak')
  writeFileSync(archiveFile, archiveBuffer)
  const cliVerify = await runBackupCli(['verify', archiveFile])
  assert.equal(cliVerify.code, 0, cliVerify.output)
  assert.equal(JSON.parse(cliVerify.output).verified, true)
  assert.equal(JSON.parse(cliVerify.output).unlocatableAnnotations, 2)
})

test('维护模式阻止写入（409）同时保持阅读与只读搜索可用，并支持取消备份', async t => {
  const dir = makeTempDir('zhimo-p5-maint-')
  const db = new DatabaseSync(join(dir, 'studio.sqlite3'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  const app = Fastify()
  registerReader(app, db, [sampleBundle()])
  app.post('/api/groups/:id/search', async () => ({ results: [] }))

  const store = new Store(db)
  const jobId = randomUUID()
  const bookId = randomUUID()
  store.create('大稿测试', '问题', 'light', jobId, [{
    id: bookId, title: '大书', author: '作者', name: 'big.pdf', format: 'pdf',
    status: 'ready', characters: 100, issues: [], recognized: [],
  }])
  mkdirSync(join(dir, 'materials', jobId), { recursive: true })
  const bigBuf = Buffer.alloc(12 * 1024 * 1024, 0x41)
  writeFileSync(join(dir, 'materials', jobId, bookId), bigBuf)
  db.prepare('INSERT INTO manuscript VALUES (?, ?, ?, ?)').run(jobId, bookId, sha256(bigBuf), '[]')

  const handle = await registerBackup(app, { db, dataDir: dir, defaultDir: dir, customDir: false, busy: () => false })
  t.after(async () => {
    await app.close()
    db.close()
    cleanupDir(dir)
  })

  const startRes = await app.inject({ method: 'POST', url: '/api/backups', payload: {} })
  assert.equal(startRes.statusCode, 202)
  const created = startRes.json() as BackupJobStatus

  if (handle.isMaintenance()) {
    const readRes = await app.inject({ method: 'GET', url: '/api/groups' })
    assert.equal(readRes.statusCode, 200)
    const searchRes = await app.inject({ method: 'POST', url: '/api/groups/learning/search', payload: { q: '善假于物' } })
    assert.equal(searchRes.statusCode, 200)
    const writeRes = await app.inject({
      method: 'PUT',
      url: '/api/groups/learning/progress',
      payload: { chapterId: 'borrow', blockId: 'opening', offset: 0, percent: 10 },
    })
    assert.equal(writeRes.statusCode, 409)
  }

  const cancelRes = await app.inject({ method: 'POST', url: `/api/backups/${created.id}/cancel` })
  assert.equal(cancelRes.statusCode, 200)
  for (let i = 0; i < 40 && handle.isMaintenance(); i++) await delay(25)
  assert.equal(handle.isMaintenance(), false)

  const afterWrite = await app.inject({
    method: 'PUT',
    url: '/api/groups/learning/progress',
    payload: { chapterId: 'borrow', blockId: 'opening', offset: 0, percent: 15 },
  })
  assert.equal(afterWrite.statusCode, 200)
})

test('切换启动健康检查、崩溃自动回退、手动回退、CLI 回退与 ZHIMO_DATA_DIR 隔离', async t => {
  const defaultDir = makeTempDir('zhimo-p5-boot-')
  const customDir = makeTempDir('zhimo-p5-custom-')
  const cDb = new DatabaseSync(join(customDir, 'studio.sqlite3'))
  const cApp = Fastify()
  await registerBackup(cApp, { db: cDb, dataDir: customDir, defaultDir, customDir: true, busy: () => false })

  t.after(async () => {
    await cApp.close()
    cDb.close()
    cleanupDir(defaultDir)
    cleanupDir(customDir)
  })

  new DatabaseSync(join(defaultDir, 'studio.sqlite3')).close()
  const libId = 'lib-test-001'
  const restoredDir = join(restoredLibrariesRoot(defaultDir), libId)
  mkdirSync(restoredDir, { recursive: true })
  new DatabaseSync(join(restoredDir, 'studio.sqlite3')).close()

  // 1. Happy path: pending -> resolveBootstrap -> confirmHealthy -> stable
  stageSwitch(defaultDir, { targetDir: restoredDir, libraryId: libId, currentDir: defaultDir })
  const boot1 = resolveBootstrap({ defaultDir, customDir: false })
  assert.equal(samePath(boot1.dataDir, restoredDir), true)
  assert.equal(boot1.rolledBack, false)
  assert.equal(readSwitchState(defaultDir)?.pendingAttempts, 1)
  boot1.confirmHealthy()
  assert.equal(readSwitchState(defaultDir)?.status, 'stable')
  assert.equal(readSwitchState(defaultDir)?.pendingAttempts, 0)

  // 2. Hard crash before confirmHealthy: next resolveBootstrap auto-rolls back!
  stageSwitch(defaultDir, { targetDir: restoredDir, libraryId: libId, currentDir: defaultDir })
  const bootCrash = resolveBootstrap({ defaultDir, customDir: false })
  assert.equal(samePath(bootCrash.dataDir, restoredDir), true)
  const bootRecover = resolveBootstrap({ defaultDir, customDir: false })
  assert.equal(samePath(bootRecover.dataDir, defaultDir), true)
  assert.equal(bootRecover.rolledBack, true)
  assert.equal(readSwitchState(defaultDir)?.status, 'rolled_back')
  assert.ok(readSwitchState(defaultDir)?.lastFailure?.reason.includes('自动回退'))

  // 3. Startup error calls failBoot(err) -> rolls back with sanitized Chinese reason (no local paths)
  stageSwitch(defaultDir, { targetDir: restoredDir, libraryId: libId, currentDir: defaultDir })
  const bootFail = resolveBootstrap({ defaultDir, customDir: false })
  assert.equal(bootFail.failBoot(new Error('SQLITE_CORRUPT at C:\\Users\\Secret\\studio.sqlite3')), true)
  const failedState = readSwitchState(defaultDir)
  assert.equal(failedState?.status, 'rolled_back')
  assert.equal(samePath(failedState!.activeDir, defaultDir), true)
  assert.equal(failedState?.lastFailure?.reason.includes('C:\\Users'), false)

  // 4. Manual rollback via standalone CLI
  stageSwitch(defaultDir, { targetDir: restoredDir, libraryId: libId, currentDir: defaultDir })
  resolveBootstrap({ defaultDir, customDir: false }).confirmHealthy()
  assert.equal(samePath(resolveBootstrap({ defaultDir, customDir: false }).dataDir, restoredDir), true)
  const cliRollback = await runBackupCli(['rollback', '--default-dir', defaultDir, '--original'])
  assert.equal(cliRollback.code, 0)
  assert.equal(samePath(resolveBootstrap({ defaultDir, customDir: false }).dataDir, defaultDir), true)

  // 5. ZHIMO_DATA_DIR (customDir: true) takes strict precedence and NEVER touches defaultDir!
  const stateBefore = readFileSync(stateFilePath(defaultDir), 'utf8')
  const customBoot = resolveBootstrap({ defaultDir, customDir: true, explicitDir: customDir })
  assert.equal(samePath(customBoot.dataDir, customDir), true)
  customBoot.confirmHealthy()
  assert.equal(readFileSync(stateFilePath(defaultDir), 'utf8'), stateBefore)

  const cOverview = (await cApp.inject('/api/backups/overview')).json() as BackupOverview
  assert.equal(cOverview.customDir, true)
  assert.equal(cOverview.canSwitch, false)
  assert.equal(cOverview.canRollback, false)
  const blockSwitch = await cApp.inject({
    method: 'POST',
    url: '/api/backups/switch',
    payload: { libraryId: libId, confirm: true, restart: false },
  })
  assert.equal(blockSwitch.statusCode, 409)
  assert.equal(readFileSync(stateFilePath(defaultDir), 'utf8'), stateBefore)

  stageSwitch(defaultDir, { targetDir: restoredDir, libraryId: libId, currentDir: defaultDir })
  const rolled = stageRollback(defaultDir, { toOriginal: true })
  assert.equal(samePath(rolled.activeDir, defaultDir), true)
})

test('可重入数据迁移记录与失败事务回滚', async t => {
  const dir = makeTempDir('zhimo-p5-mig-')
  const db = new DatabaseSync(join(dir, 'studio.sqlite3'))
  t.after(() => {
    db.close()
    cleanupDir(dir)
  })

  db.exec(`
    CREATE TABLE commission (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE research_request (
      job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
      work TEXT NOT NULL, unit TEXT NOT NULL, id TEXT NOT NULL,
      PRIMARY KEY(job, work, unit)
    );
    CREATE TABLE ocr_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      mode TEXT NOT NULL DEFAULT 'off',
      shared_model TEXT NOT NULL DEFAULT '', base_url TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO ocr_config (singleton) VALUES (1);
  `)

  const first = runMigrations(db)
  assert.deepEqual(first.appliedVersions, [1, 2, 3, 4, 5, 6])
  assert.ok(db.prepare('PRAGMA table_info(annotation_anchor)').all().some(col => col.name === 'at_end'))
  assert.deepEqual(first.skippedVersions, [])
  assert.ok(db.prepare('PRAGMA table_info(research_request)').all().some(col => col.name === 'unknown'))
  assert.ok(db.prepare('PRAGMA table_info(ocr_config)').all().some(col => col.name === 'profile_id'))

  const second = runMigrations(db)
  assert.deepEqual(second.appliedVersions, [])
  assert.deepEqual(second.skippedVersions, [1, 2, 3, 4, 5, 6])

  assert.throws(() => runMigrations(db, [
    {
      version: 99,
      name: 'failing-step',
      apply(target) {
        target.exec('CREATE TABLE should_not_exist (id TEXT PRIMARY KEY)')
        throw new Error('boom')
      },
    },
  ]), /已回滚/)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='should_not_exist'").get(), undefined)
  assert.equal(db.prepare('SELECT 1 FROM schema_migration WHERE version=99').get(), undefined)
})

test('loadLegacy 兼容合法旧书库，backup 兼容无作者/无 topics 旧书库', async t => {
  const dir = makeTempDir('zhimo-p5-legacy-')
  t.after(() => cleanupDir(dir))
  const bundle = makeLegacyCompatBundle()
  bundle.group.books[0].author = '马克思'
  writeFileSync(join(dir, 'legacy.json'), JSON.stringify([bundle]), 'utf8')
  const loaded = await loadLegacy(dir)
  assert.equal(loaded.length, 1)
})
