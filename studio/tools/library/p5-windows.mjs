// Isolated Windows launch, automatic restart and native rollback. Run after npm run build.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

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
async function launch(...args) {
  const shell = spawn('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(cwd, 'launch.ps1'), '-NoBrowser', ...args],
  { cwd, env, windowsHide: true, timeout: 80000, stdio: 'ignore' })
  const [code] = await once(shell, 'exit')
  assert.equal(code, 0, 'Windows launcher ' + args.join(' '))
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
  await launch()
  started = true
  assert.equal((await api('health')).offlineReading, true)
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
