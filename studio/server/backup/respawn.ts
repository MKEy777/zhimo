import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { readSwitchState, rollbackPendingSwitch } from './bootstrap.js'
import { PORT_CONFLICT_EXIT } from '../system/startup.js'

interface RespawnPayload {
  parentPid: number
  execPath: string
  execArgv: string[]
  argv: string[]
  cwd: string
  host: string
  port: number
  defaultDir: string
  customDir: boolean
  instanceId: string
  bootId: string
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function probeHealth(payload: RespawnPayload): Promise<boolean> {
  try {
    const response = await fetch(`http://${payload.host}:${payload.port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return false
    const body = await response.json() as { app?: string; bootId?: string; instanceId?: string }
    return body.app === 'zhimo-studio' && body.instanceId === payload.instanceId &&
      Boolean(body.bootId) && body.bootId !== payload.bootId
  } catch {
    return false
  }
}

type Outcome = 'ready' | 'stopped' | 'port' | 'failed'

async function launchOnce(payload: RespawnPayload): Promise<{ outcome: Outcome; child?: ChildProcess }> {
  let result: Outcome | undefined
  const child = spawn(payload.execPath, [...payload.execArgv, ...payload.argv], {
    cwd: payload.cwd,
    env: { ...process.env, ZHIMO_PORT: String(payload.port), ZHIMO_INSTANCE_ID: payload.instanceId },
    detached: true,
    windowsHide: true,
    // Startup errors may embed absolute user paths or process arguments.
    stdio: 'ignore',
  })
  // A user can quit or switch again as soon as the new page responds, before
  // our next health probe. A clean service exit must never resurrect that copy.
  child.once('exit', code => { result = code === 0 ? 'stopped' : code === PORT_CONFLICT_EXIT ? 'port' : 'failed' })
  child.once('error', () => { result = 'failed' })
  child.unref()

  const deadline = Date.now() + 25_000
  while (!result && Date.now() < deadline) {
    if (await probeHealth(payload) && !result &&
        (payload.customDir || readSwitchState(payload.defaultDir)?.status !== 'pending')) {
      return { outcome: 'ready' }
    }
    await delay(250)
  }
  return { outcome: result ?? 'failed', child: result ? undefined : child }
}

async function stopFailedChild(child: ChildProcess | undefined): Promise<boolean> {
  const exited = () => !child || child.exitCode !== null || child.signalCode !== null
  if (exited()) return true
  try { child?.kill('SIGTERM') } catch { /* Check exit before touching the pointer. */ }
  const deadline = Date.now() + 4000
  while (!exited() && Date.now() < deadline) await delay(100)
  return exited()
}

async function main() {
  const encoded = process.argv[2]
  if (!encoded) process.exit(1)
  const payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as RespawnPayload

  // Wait for the previous process to finish releasing SQLite locks and TCP port.
  const waitUntil = Date.now() + 12_000
  while (Date.now() < waitUntil && isPidAlive(payload.parentPid)) {
    await delay(150)
  }
  if (isPidAlive(payload.parentPid)) process.exit(1)
  await delay(150)

  const recoveryTrial = !payload.customDir && readSwitchState(payload.defaultDir)?.recoveryTrial
  let first = await launchOnce(payload)
  if (first.outcome === 'port') {
    // Browser tabs still address the original port. If it stays occupied, a
    // fresh launcher can select another port and retry the same pending library.
    await delay(500)
    first = await launchOnce(payload)
  }
  if (first.outcome === 'ready' || first.outcome === 'stopped') process.exit(0)
  if (first.outcome === 'port' || !await stopFailedChild(first.child)) process.exit(1)

  if (!payload.customDir) {
    const state = readSwitchState(payload.defaultDir)
    if (state?.status === 'pending') {
      rollbackPendingSwitch(payload.defaultDir, '新资料库重启后健康检查未通过，已自动回退到原资料库。')
    }
    if (recoveryTrial) process.exit(1)
    const second = await launchOnce(payload)
    if (second.outcome === 'ready' || second.outcome === 'stopped') process.exit(0)
    await stopFailedChild(second.child)
  }
  process.exit(1)
}

void main().catch(() => { process.exitCode = 1 })
