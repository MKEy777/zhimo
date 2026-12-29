import { strict as assert } from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Fastify from 'fastify'
import { registerAnnotations } from '../server/annotations/index.js'
import { writeArchive } from '../server/backup/archive.js'
import { readSwitchState, resolveBootstrap, stateFilePath, STAGING_DIRNAME } from '../server/backup/bootstrap.js'
import { runMigrations } from '../server/backup/migrate.js'
import { recoverLibrary, recoveryMessage } from '../server/backup/recovery.js'
import { createCleanSnapshot } from '../server/backup/snapshot.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { PORT_CONFLICT_EXIT, startupFailure } from '../server/system/startup.js'
import { readReadingPreferences } from '../server/system/reading-preferences.js'

async function fixture(t: TestContext, seed?: (db: DatabaseSync) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), 'zhimo-rescue-'))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 8 }))
  const root = join(parent, '资料')
  const file = join(parent, '隔离 恢复.zmbak')
  await mkdir(root)
  const original = join(root, 'studio.sqlite3')
  await writeFile(original, 'damaged original')
  const db = new DatabaseSync(':memory:')
  try {
    runMigrations(db)
    await seed?.(db)
    const snapshot = await createCleanSnapshot(db, parent, join(parent, 'source'), {
      browserSettings: { version: 1, recentGroup: 'learning' },
    })
    const { archiveSha256 } = await writeArchive({ ...snapshot, outputPath: file })
    return { parent, root, file, original, archiveSha256 }
  } finally { db.close() }
}

const sampleId = 'learning'
const noteBody = '合成个人笔记'
function readerFixture(db: DatabaseSync) {
  const app = Fastify()
  const reader = registerReader(app, db, [sampleBundle()])
  registerAnnotations(app, db, reader)
  return app
}

test('空值、损坏 JSON 和无效位置不阻断预检与恢复，个人笔记仍可读取', async t => {
  const f = await fixture(t, async db => {
    const app = readerFixture(db)
    try {
      const note = await app.inject({ method: 'POST', url: '/api/groups/learning/annotations',
        payload: { kind: 'note', opId: crypto.randomUUID(), body: noteBody } })
      assert.equal(note.statusCode, 201, note.body)
      const save = db.prepare('INSERT INTO reading_position VALUES (?,?)')
      save.run(sampleId, 'null')
      save.run('bad-json', '{')
      save.run('bad-schema', JSON.stringify({ chapterId: 'borrow', blockId: 'decision', offset: 0, percent: '0' }))
    } finally { await app.close() }
  })
  const preview = await recoverLibrary(f)
  assert.equal(preview.type, 'preview')
  assert.equal(preview.invalidPositions, 3)
  assert.equal(preview.annotations, 1)
  assert.equal(readSwitchState(f.root), null)
  const restored = await recoverLibrary(f, { archiveSha256: preview.archiveSha256, settings: false })
  const boot = resolveBootstrap({ defaultDir: f.root, customDir: false })
  assert.equal(boot.activeLibraryId, restored.libraryId)
  const db = new DatabaseSync(join(boot.dataDir, 'studio.sqlite3'))
  const app = readerFixture(db)
  try {
    const group = (await app.inject('/api/groups/learning')).json()
    assert.equal(group.progress.offset, 0)
    assert.equal(group.progressAdjusted, true)
    const notes = (await app.inject('/api/groups/learning/annotations')).json()
    assert.deepEqual(notes.items.map((note: { body: string }) => note.body), [noteBody])
    boot.confirmHealthy(db)
  } finally { await app.close(); db.close() }
})

async function occupiedPort() {
  const server = createServer(socket => socket.destroy()).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { port: address.port, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

const frozen = process.env.ZHIMO_TEST_FROZEN_APP
const sourceMain = fileURLToPath(new URL('../server/main.ts', import.meta.url))
const sourceRespawn = fileURLToPath(new URL('../server/backup/respawn.ts', import.meta.url))

function serviceFixture(f: { parent: string }, port: number) {
  const program = frozen ? join(frozen, '程序') : f.parent
  const node = frozen ? join(program, 'runtime', 'node.exe') : process.execPath
  const loader = frozen ? [] : ['--import', import.meta.resolve('tsx')]
  const main = frozen ? join(program, 'build', 'server', 'system', 'startup.js') : sourceMain
  const respawn = frozen ? join(program, 'build', 'server', 'backup', 'respawn.js') : sourceRespawn
  const env = { ...process.env, ZHIMO_PORTABLE_ROOT: f.parent,
    ZHIMO_INSTANCE_ID: crypto.randomUUID(), ZHIMO_PORT: String(port) }
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'ZHIMO_DATA_DIR', 'ZHIMO_RECOVERY_PIPE']) delete (env as NodeJS.ProcessEnv)[name]
  const run = (entry: string, args: string[] = [], extraLoader: string[] = []) =>
    spawn(node, [...loader, ...extraLoader, entry, ...args], { cwd: program, env, stdio: 'ignore', windowsHide: true })
  return { env, program, node, loader, main, respawn, run }
}

test('实际服务启动端口冲突保留恢复目标和设置，换端口后才确认新库', { timeout: 35000 }, async t => {
  const f = await fixture(t)
  const restored = await recoverLibrary(f, { archiveSha256: f.archiveSha256, settings: true })
  const target = readSwitchState(f.root)
  assert.ok(target?.activeDir)
  const busy = await occupiedPort()
  let running: ChildProcess | undefined
  try {
    const launch = serviceFixture(f, busy.port)
    const collision = launch.run(launch.main)
    assert.equal((await once(collision, 'exit'))[0], PORT_CONFLICT_EXIT)
    const marker = JSON.parse(await readFile(join(f.root, '.zhimo-startup.json'), 'utf8'))
    assert.equal(marker.reason, 'port')
    assert.equal(marker.instanceId, launch.env.ZHIMO_INSTANCE_ID)
    const pending = readSwitchState(f.root)
    assert.equal(pending?.status, 'pending')
    assert.equal(pending?.pendingAttempts, 0)
    assert.equal(pending?.activeLibraryId, restored.libraryId)
    assert.equal(pending?.pendingBrowserSettings?.recentGroup, 'learning')
    assert.equal(await readFile(f.original, 'utf8'), 'damaged original')

    const available = await occupiedPort()
    await available.close()
    const retry = serviceFixture(f, available.port)
    running = retry.run(retry.main)
    const base = 'http://127.0.0.1:' + available.port
    const deadline = Date.now() + 12000
    let healthy: Response | undefined
    while (running.exitCode === null && Date.now() < deadline) {
      healthy = await fetch(base + '/api/health', { signal: AbortSignal.timeout(500) }).catch(() => undefined)
      if (healthy?.ok) break
      await delay(100)
    }
    assert.ok(healthy?.ok)
    assert.ok(healthy.headers.get('x-zhimo-library')?.endsWith(':' + restored.libraryId))
    assert.equal(readSwitchState(f.root)?.status, 'stable')
    assert.equal(readSwitchState(f.root)?.pendingBrowserSettings, null)
    const settings = await fetch(base + '/api/reading-preferences', { headers: { 'X-Zhimo': 'studio' } })
    assert.equal((await settings.json()).recentGroup, 'learning')
  } finally {
    if (running && running.exitCode === null && running.signalCode === null) {
      const exited = once(running, 'exit')
      running.kill()
      await exited
    }
    await busy.close()
  }
})

test('实际服务恢复库损坏时仍回退，端口冲突也不会掩盖资料库错误', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  await recoverLibrary(f, { archiveSha256: f.archiveSha256, settings: false })
  const target = readSwitchState(f.root)
  assert.ok(target)
  await writeFile(join(target.activeDir, 'studio.sqlite3'), 'damaged recovery target')
  const busy = await occupiedPort()
  try {
    const launch = serviceFixture(f, busy.port)
    assert.equal((await once(launch.run(launch.main), 'exit'))[0], 1)
    assert.equal(readSwitchState(f.root)?.status, 'rolled_back')
    assert.equal(readSwitchState(f.root)?.activeDir, f.root)
    const marker = JSON.parse(await readFile(join(f.root, '.zhimo-startup.json'), 'utf8'))
    assert.equal(marker.reason, 'recovery')
    assert.equal(await readFile(f.original, 'utf8'), 'damaged original')
  } finally { await busy.close() }
})

test('真实服务端口冲突后若关闭报错，恢复库不进入成功或可直接重试状态', { timeout: 25000 }, async t => {
  const f = await fixture(t)
  await recoverLibrary(f, { archiveSha256: f.archiveSha256, settings: false })
  const hook = join(f.parent, 'fail-close.mjs')
  await writeFile(hook, `
    import { DatabaseSync } from 'node:sqlite'
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const close = DatabaseSync.prototype.close
    DatabaseSync.prototype.close = function () {
      const file = this.location()
      close.call(this)
      if (!file?.includes('lib-recovery-')) return
      writeFileSync(join(process.env.ZHIMO_PORTABLE_ROOT, 'close-was-called'), 'yes')
      throw new Error('synthetic close failure')
    }
  `)
  const busy = await occupiedPort()
  try {
    const launch = serviceFixture(f, busy.port)
    const child = launch.run(launch.main, [], ['--import', pathToFileURL(hook).href])
    assert.equal((await once(child, 'exit'))[0], 1)
    assert.equal(await readFile(join(f.parent, 'close-was-called'), 'utf8'), 'yes')
    const state = readSwitchState(f.root)
    assert.equal(state?.status, 'rolled_back')
    assert.equal(state?.activeDir, f.root)
    const marker = JSON.parse(await readFile(join(f.root, '.zhimo-startup.json'), 'utf8'))
    assert.equal(marker.reason, 'recovery')
    assert.equal(await readFile(f.original, 'utf8'), 'damaged original')
  } finally { await busy.close() }
})

test('原端口持续占用时自动重启保留待切库，由新启动选择另一端口', { timeout: 35000 }, async t => {
  const f = await fixture(t)
  await recoverLibrary(f, { archiveSha256: f.archiveSha256, settings: true })
  const busy = await occupiedPort()
  try {
    const launch = serviceFixture(f, busy.port)
    const payload = { parentPid: 0, execPath: launch.node, execArgv: launch.loader, argv: [launch.main],
      cwd: launch.program, host: '127.0.0.1', port: busy.port, defaultDir: f.root, customDir: false,
      instanceId: launch.env.ZHIMO_INSTANCE_ID, bootId: crypto.randomUUID() }
    const worker = launch.run(launch.respawn, [Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')])
    assert.equal((await once(worker, 'exit'))[0], 1)
    assert.equal(readSwitchState(f.root)?.status, 'pending')
    assert.equal(readSwitchState(f.root)?.pendingAttempts, 0)
    assert.equal(readSwitchState(f.root)?.pendingBrowserSettings?.recentGroup, 'learning')
  } finally { await busy.close() }
})

test('独立恢复只在预检后切入新库，损坏原库原样保留', async t => {
  const f = await fixture(t)
  const preview = await recoverLibrary(f)
  assert.equal(preview.type, 'preview')
  assert.equal(preview.hasBrowserSettings, true)
  assert.equal(preview.archiveSha256, f.archiveSha256)
  assert.equal(readSwitchState(f.root), null)
  assert.deepEqual(await readdir(join(f.root, STAGING_DIRNAME)), [])
  const result = await recoverLibrary(f, { archiveSha256: preview.archiveSha256, settings: true })
  assert.equal(result.type, 'restored')
  const boot = resolveBootstrap({ defaultDir: f.root, customDir: false })
  assert.equal(boot.activeLibraryId, result.libraryId)
  const db = new DatabaseSync(join(boot.dataDir, 'studio.sqlite3'))
  try {
    boot.confirmHealthy(db)
    assert.equal(readReadingPreferences(db)?.recentGroup, 'learning')
  } finally { db.close() }
  assert.equal(readSwitchState(f.root)?.status, 'stable')
  assert.equal(await readFile(f.original, 'utf8'), 'damaged original')
})

test('独立恢复拒绝错误摘要、空间不足、坏归档和未来指针，不写原库或切库指针', async t => {
  const f = await fixture(t)
  await assert.rejects(recoverLibrary(f, { archiveSha256: '0'.repeat(64), settings: false }), /已改变/)
  await assert.rejects(recoverLibrary({ ...f, getAvailableSpace: async () => 0 }), /空间不足/)
  await writeFile(f.file, 'truncated')
  await assert.rejects(recoverLibrary(f))
  assert.deepEqual(await readdir(join(f.root, STAGING_DIRNAME)), [])
  assert.equal(readSwitchState(f.root), null)
  await writeFile(stateFilePath(f.root), '{"version":99}')
  await assert.rejects(recoverLibrary(f), /更新版本/)
  assert.equal(await readFile(stateFilePath(f.root), 'utf8'), '{"version":99}')
  assert.equal(await readFile(f.original, 'utf8'), 'damaged original')
})

test('恢复后首次启动异常和断电都回到恢复入口，不自动打开损坏原库', async t => {
  const f = await fixture(t)
  for (const crash of [false, true]) {
    await recoverLibrary(f, { archiveSha256: f.archiveSha256, settings: false })
    const start = () => resolveBootstrap({ defaultDir: f.root, customDir: false })
    const boot = start()
    assert.throws(crash ? start : () => boot.failBoot(new Error('startup')), error => startupFailure(error) === 'recovery')
    assert.equal(readSwitchState(f.root)?.status, 'rolled_back')
    assert.equal(await readFile(f.original, 'utf8'), 'damaged original')
  }
})

test('启动错误分类与恢复错误文本不包含个人路径', () => {
  assert.equal(startupFailure({ errcode: 26 }), 'database')
  assert.equal(startupFailure({ errcode: 13 }), 'space')
  assert.equal(startupFailure({ message: '此资料库由更新版本的知墨创建' }), 'future')
  assert.doesNotMatch(recoveryMessage(new Error('bad C:\\private\\user')), /private/)
})
