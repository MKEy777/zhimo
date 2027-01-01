// Isolated Windows launch, automatic restart and native rollback. Run after npm run build.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { buildLauncher } from '../release/launcher.mjs'

assert.equal(process.platform, 'win32')
const root = fileURLToPath(new URL('../../', import.meta.url))
const scratch = join(root, '.runtime', 'p5')
await mkdir(scratch, { recursive: true })
const cwd = await mkdtemp(join(scratch, 'win-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const { port } = probe.address()
await new Promise(resolve => probe.close(resolve))
const origin = 'http://127.0.0.1:' + port
const env = { ...process.env, ZHIMO_PORT: String(port), ZHIMO_DATA_DIR: undefined }
const launcher = join(cwd, 'build', 'launcher', '知墨.exe')
async function launchExit(...args) {
  const shell = args.length
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(cwd, 'launch.ps1'), '-NoBrowser', ...args],
      { cwd, env, windowsHide: true, timeout: 80000, stdio: 'ignore' })
    : spawn(launcher, ['--no-browser'], { cwd, env, windowsHide: false, timeout: 80000, stdio: 'ignore' })
  const [code] = await once(shell, 'exit')
  return code
}
async function launch(...args) {
  assert.equal(await launchExit(...args), 0, 'Windows launcher ' + args.join(' '))
}
async function api(path, body, download = false) {
  const binary = Buffer.isBuffer(body)
  const response = await fetch(origin + '/api/' + path, {
    headers: { 'X-Zhimo': 'studio', 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(6000),
    body: binary ? body : JSON.stringify(body),
  })
  if (!response.ok) throw Error(path + ' ' + response.status + ' ' + (await response.text()).slice(0, 150))
  return download ? Buffer.from(await response.arrayBuffer()) : response.json()
}
let started = false
try {
  for (const name of ['package.json', 'launch.ps1', 'dist', 'build', 'skills']) {
    await cp(join(root, name), join(cwd, name), { recursive: true })
  }
  await buildLauncher(launcher, { source: true })
  const manifest = join(cwd, 'package.json')
  const current = await readFile(manifest, 'utf8')
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(current), version: '1.0.0-fixture' }))
  await launch()
  started = true
  const first = await api('health')
  await launch()
  assert.equal((await api('health')).bootId, first.bootId, 'An unchanged build should reuse its server')
  await writeFile(manifest, current)
  await launch()
  const upgraded = await api('health')
  assert.notEqual(upgraded.bootId, first.bootId)
  assert.equal(upgraded.appVersion, JSON.parse(current).version)
  assert.equal(upgraded.shelfCodex, true)
  assert.deepEqual(await api('agent/codex/selection'), {})

  const now = new Date()
  await utimes(join(cwd, 'build/server/main.js'), now, now)
  const db = new DatabaseSync(join(cwd, '.local', 'studio.sqlite3'))
  try {
    db.prepare('INSERT INTO commission VALUES (?, 1, ?)').run('busy', JSON.stringify({ status: 'running' }))
    assert.equal((await api('health')).busy, true)
    assert.equal(await launchExit(), 1, 'An update must wait for active work')
    // A task can also start between the health check and the shutdown request.
    await assert.rejects(api('quit', { onlyIfIdle: true }), /quit 409/)
    assert.equal((await api('health')).bootId, upgraded.bootId)
  } finally {
    db.prepare('DELETE FROM commission WHERE id=?').run('busy')
    db.close()
  }
  await launch()
  const rebuilt = await api('health')
  assert.notEqual(rebuilt.bootId, upgraded.bootId, 'A rebuild can keep the same version number')
  assert.equal(rebuilt.offlineReading, true)
  const notes = 'groups/learning/annotations'
  await api(notes, { kind: 'note', body: 'before' })
  let job = await api('backups', {})
  const path = 'backups/' + job.id
  for (let i = 0; job.state === 'running' && i < 150; i++) {
    await delay(100)
    job = await api(path)
  }
  assert.equal(job.state, 'ready', job.error)
  const bytes = await api(path + '/download', undefined, true)
  const { preflightId, archiveSha256 } = await api('backups/preflight', bytes)
  const { libraryId } = await api('backups/restore', { preflightId, archiveSha256, confirm: true })
  await api(notes, { kind: 'note', body: 'after' })
  const result = await api('backups/switch', { libraryId, confirm: true })
  assert.ok(result.restarting)
  let switched = false
  for (let i = 0; i < 150; i++) {
    await delay(300)
    const info = await api('backups/overview').catch(() => null)
    if (info?.activeLibraryId === libraryId) {
      assert.equal(info.stats.annotations, 1)
      switched = true
      break
    }
  }
  assert.ok(switched, 'Automatic restart failed')
  await launch('-Rollback')
  await launch()
  const original = await api('backups/overview')
  assert.equal(original.switchedFromOriginal, false)
  assert.equal(original.stats.annotations, 2)
  console.log('Windows isolated launch, automatic switch, native rollback and original library OK', port)
} finally {
  if (started) await launch('-StopServer')
  await rm(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 350 })
}
