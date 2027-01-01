import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { getOrCreateLibraryRootId, readSwitchState, resolveBootstrap, STATE_FILENAME } from '../server/backup/bootstrap.js'
import { runMigrations, WORKBENCH_MIGRATION } from '../server/backup/migrate.js'
import { waitForServerHealth } from '../web/backup/api.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const runtime = join(studio, '.runtime', 'p7', 'data-worker')
mkdirSync(runtime, { recursive: true })

interface ServiceIdentity {
  instanceId: string
  bootId: string
  library: string
  appVersion: string
}

async function json<T>(response: Response): Promise<T> {
  const data = await response.json()
  assert.ok(response.ok, `${response.status}: ${JSON.stringify(data)}`)
  return data as T
}

async function poll<T>(probe: () => Promise<T | undefined>, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  do {
    const found = await probe()
    if (found !== undefined) return found
    await delay(150)
  } while (Date.now() < deadline)
  throw new Error('等待隔离服务或备份作业超时。')
}

test('实际服务入口：移走便携目录后保留资料库身份和偏好，正常重启、回原库并自动回退', { timeout: 85_000 }, async t => {
  const temp = mkdtempSync(join(runtime, 'portable-'))
  const original = join(temp, '知墨 第一处')
  const moved = join(temp, '知墨 已搬迁')
  const data = join(original, '资料')
  mkdirSync(data, { recursive: true })
  const oldDb = new DatabaseSync(join(data, 'studio.sqlite3'))
  runMigrations(oldDb, [WORKBENCH_MIGRATION])
  oldDb.close()

  const socket = createServer()
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
  const addr = socket.address()
  assert.ok(addr && typeof addr !== 'string')
  const { port } = addr
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  const base = `http://127.0.0.1:${port}`
  let launchedId: string | undefined
  let bootstrapProcess: ReturnType<typeof spawn> | undefined

  async function health(): Promise<ServiceIdentity | undefined> {
    try {
      const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) })
      const body = await response.json()
      if (response.ok && body.app === 'zhimo-studio') {
        assert.equal(response.headers.get('X-Zhimo-Instance'), body.instanceId)
        return { ...body, library: response.headers.get('X-Zhimo-Library') }
      }
    } catch { /* The process is changing. */ }
  }

  function api(path: string, identity: ServiceIdentity, options: RequestInit = {}) {
    const headers = new Headers(options.headers)
    headers.set('X-Zhimo', 'studio')
    headers.set('X-Zhimo-Instance', identity.instanceId)
    headers.set('X-Zhimo-Library', identity.library)
    return fetch(base + '/api' + path, { ...options, headers, signal: AbortSignal.timeout(10_000) })
  }

  function write(path: string, identity: ServiceIdentity, body: unknown, method = 'POST') {
    return api(path, identity, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  }

  async function start(root: string) {
    launchedId = randomUUID()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ZHIMO_PORTABLE_ROOT: root,
      ZHIMO_INSTANCE_ID: launchedId,
      ZHIMO_PORT: String(port),
      TEMP: temp, TMP: temp, TMPDIR: temp,
    }
    delete env.ZHIMO_DATA_DIR
    bootstrapProcess = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts'], {
      cwd: studio, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    })
    let startupError = ''
    bootstrapProcess.stderr?.setEncoding('utf8').on('data', message => { startupError += message })
    return poll(async () => {
      const current = await health()
      if (current?.instanceId === launchedId) return current
      if (bootstrapProcess?.exitCode !== null) throw new Error(startupError)
    })
  }

  async function stop() {
    const current = await health()
    if (current && current.instanceId === launchedId) {
      assert.equal((await write('/quit', current, { pause: true })).status, 200)
      await poll(async () => (await health())?.instanceId !== launchedId ? true : undefined)
    }
  }

  t.after(async () => {
    await stop()
    if (bootstrapProcess?.exitCode === null) bootstrapProcess.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 })
  })

  async function restart(path: '/backups/switch' | '/backups/rollback', before: ServiceIdentity, body: unknown) {
    const result = await json<{ restartFrom: { instanceId: string; bootId: string } }>(await write(path, before, body))
    assert.deepEqual(result.restartFrom, { instanceId: before.instanceId, bootId: before.bootId })
    return poll(async () => {
      const next = await health()
      if (next?.instanceId === before.instanceId && next.bootId !== before.bootId) return next
    })
  }

  const first = await start(original)
  const rootId = getOrCreateLibraryRootId(data)
  assert.ok(first.bootId)
  assert.equal(first.library, `${rootId}:original`)
  assert.deepEqual(await json(await api('/reading-preferences', first)), { version: 1 })
  const legacy = { version: 1, readingPreferences: { size: 23, theme: 'night' }, recentGroup: 'learning' }
  assert.deepEqual(await json(await write('/reading-preferences', first, legacy, 'PUT')), legacy)
  const preferences = { ...legacy, readingPreferences: { ...legacy.readingPreferences, widthPercent: 95 } }
  assert.deepEqual(await json(await write('/reading-preferences', first, preferences, 'PUT')), preferences)
  for (const widthPercent of [45, 92, 105]) {
    const invalid = { ...preferences, readingPreferences: { ...preferences.readingPreferences, widthPercent } }
    assert.equal((await write('/reading-preferences', first, invalid, 'PUT')).status, 422)
  }
  assert.equal((await write('/reading-preferences', first, { ...preferences, readingPreferences: { size: 29, theme: 'night' } }, 'PUT')).status, 422)

  async function makeBackup(includeBrowserSettings: boolean) {
    const { id } = await json<{ id: string }>(await write('/backups', first, { includeBrowserSettings }))
    const ready = await poll(async () => {
      const job = await json<{ state: string; error?: string; manifest?: { appVersion: string; hasBrowserSettings: boolean } }>(
        await api(`/backups/${id}`, first),
      )
      if (job.state === 'running') return
      assert.equal(job.state, 'ready', job.error)
      return job
    })
    assert.equal(ready.manifest?.appVersion, first.appVersion)
    assert.equal(ready.manifest?.hasBrowserSettings, includeBrowserSettings)
    const response = await api(`/backups/${id}/download`, first)
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }

  const archive = await makeBackup(true)
  const noPreferences = await makeBackup(false)
  const preflight = (bytes: Buffer) => api('/backups/preflight', first, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Uint8Array.from(bytes),
  })
  const future = Buffer.from(archive)
  future.writeUInt32BE(999, 8)
  const rejected = await preflight(future)
  assert.equal(rejected.status, 422)
  assert.match(await rejected.text(), /更新版本/)
  const without = await json<{ browserSettings: unknown }>(await preflight(noPreferences))
  assert.equal(without.browserSettings, null)
  const inspected = await json<{ preflightId: string; archiveSha256: string; browserSettings: unknown }>(await preflight(archive))
  assert.deepEqual(inspected.browserSettings, preferences)

  const restored = await json<{ libraryId: string }>(await write('/backups/restore', first, {
    preflightId: inspected.preflightId, archiveSha256: inspected.archiveSha256, confirm: true,
  }))
  const switched = await restart('/backups/switch', first, { libraryId: restored.libraryId, confirm: true })
  assert.equal(switched.library, `${rootId}:${restored.libraryId}`)
  assert.equal((await write('/reading-preferences', first, { version: 1, recentGroup: 'old-tab' }, 'PUT')).status, 409)
  assert.equal((await api('/backups/overview', first)).status, 409)
  assert.deepEqual(await json(await api('/reading-preferences', switched)), preferences)
  const targetPreferences = { ...preferences, recentGroup: 'restored-specific' }
  assert.deepEqual(await json(await write('/reading-preferences', switched, targetPreferences, 'PUT')), targetPreferences)
  await stop()

  const pointerFile = join(data, STATE_FILENAME)
  const relativePointer = JSON.parse(readFileSync(pointerFile, 'utf8'))
  assert.equal(relativePointer.version, 2)
  assert.equal(relativePointer.activeDir, `restored-libraries/${restored.libraryId}`)
  assert.equal(relativePointer.previousDir, '.')
  // Simulate a portable folder copied from a build that still wrote absolute pointers.
  writeFileSync(pointerFile, JSON.stringify({
    ...relativePointer, version: 1, originalDir: data, previousDir: data,
    activeDir: join(data, 'restored-libraries', restored.libraryId),
  }))
  // Move by copying, as when changing drives. No old database may remain addressable.
  const activeDb = join(data, 'restored-libraries', restored.libraryId, 'studio.sqlite3')
  await poll(async () => !existsSync(activeDb + '-shm') && !existsSync(activeDb + '-wal') ? true : undefined)
  await cp(original, moved, { recursive: true, errorOnExist: true, force: false })
  await rm(data, { recursive: true, maxRetries: 10, retryDelay: 100 })
  const reopened = await start(moved)
  assert.equal(reopened.library, switched.library)
  assert.notEqual(reopened.instanceId, switched.instanceId)
  assert.equal((await write('/reading-preferences', switched, { version: 1, recentGroup: 'stale-package' }, 'PUT')).status, 409)
  assert.deepEqual(await json(await api('/reading-preferences', reopened)), targetPreferences)
  const movedData = join(moved, '资料')
  assert.equal(JSON.parse(readFileSync(join(movedData, STATE_FILENAME), 'utf8')).version, 2)

  const returned = await restart('/backups/rollback', reopened, { toOriginal: true, confirm: true })
  assert.equal(returned.library, first.library)
  assert.deepEqual(await json(await api('/reading-preferences', returned)), preferences)

  // Inject a future DB schema into the restored library. Its boot must fall back safely.
  const bad = new DatabaseSync(join(movedData, 'restored-libraries', restored.libraryId, 'studio.sqlite3'))
  bad.prepare('INSERT INTO schema_migration VALUES (?, ?, ?)').run(999, 'future', new Date().toISOString())
  bad.close()
  const recovered = await restart('/backups/switch', returned, { libraryId: restored.libraryId, confirm: true })
  assert.equal(recovered.library, first.library)
  assert.equal(readSwitchState(movedData)?.status, 'rolled_back')
  assert.equal(readSwitchState(movedData)?.lastFailure?.failedLibraryId, restored.libraryId)
  assert.deepEqual(await json(await api('/reading-preferences', recovered)), preferences)
})

test('未来切库指针不被覆盖，固定目录隔离，受控恢复目录不接受链接', t => {
  const root = mkdtempSync(join(runtime, 'pointer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateFile = join(root, STATE_FILENAME)
  const future = JSON.stringify({ version: 3, activeDir: '.' })
  writeFileSync(stateFile, future)
  assert.throws(() => resolveBootstrap({ defaultDir: root, customDir: false }), /更新版本/)
  const explicitDir = join(root, 'explicit')
  assert.equal(resolveBootstrap({ defaultDir: root, customDir: true, explicitDir }).dataDir, explicitDir)
  assert.equal(readFileSync(stateFile, 'utf8'), future)

  mkdirSync(explicitDir)
  const db = new DatabaseSync(join(explicitDir, 'studio.sqlite3'))
  db.close()
  const restored = join(root, 'restored-libraries')
  mkdirSync(restored)
  symlinkSync(explicitDir, join(restored, 'lib-linked'), process.platform === 'win32' ? 'junction' : 'dir')
  writeFileSync(stateFile, JSON.stringify({
    version: 2, activeDir: 'restored-libraries/lib-linked', previousDir: '.', originalDir: '.', status: 'pending',
  }))
  assert.equal(resolveBootstrap({ defaultDir: root, customDir: false }).dataDir, root)
  assert.equal(readSwitchState(root)?.status, 'rolled_back')
})

test('网页健康轮询拒绝旧进程和同端口的另一知墨实例', async t => {
  const attempted: string[] = []
  const healthResponses = [
    { instanceId: 'our-instance', bootId: 'old', library: 'root:old' },
    { instanceId: 'neighbor', bootId: 'new', library: 'root:new' },
    { instanceId: 'our-instance', bootId: 'new', library: 'root:new' },
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    const next = healthResponses.shift()
    assert.ok(next)
    attempted.push(next.instanceId + ':' + next.bootId)
    return Response.json({ app: 'zhimo-studio', ...next }, {
      headers: { 'X-Zhimo-Instance': next.instanceId, 'X-Zhimo-Library': next.library },
    })
  })
  const identity = { instanceId: 'our-instance', bootId: 'old' }
  assert.deepEqual(await waitForServerHealth(identity, new AbortController().signal, 2000), { library: 'root:new' })
  assert.deepEqual(attempted, ['our-instance:old', 'neighbor:new', 'our-instance:new'])
})
