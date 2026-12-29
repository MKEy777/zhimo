import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { readSwitchState, rollbackPendingSwitch } from './bootstrap.js'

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

async function launchOnce(payload: RespawnPayload): Promise<{ healthy: boolean; childPid?: number }> {
  let exited = false
  let cleanExit = false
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
  child.once('exit', code => { cleanExit = code === 0; exited = true })
  child.once('error', () => { exited = true })
  child.unref()

  const deadline = Date.now() + 25_000
  while (!exited && Date.now() < deadline) {
    if (await probeHealth(payload) && !exited) {
      return { healthy: true, childPid: child.pid }
    }
    await delay(250)
  }
  return { healthy: cleanExit, childPid: exited ? undefined : child.pid }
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

  const first = await launchOnce(payload)
  if (first.healthy) process.exit(0)

  // First boot failed: stop unhealthy child if still lingering, roll back pending switch, and retry once.
  if (first.childPid && isPidAlive(first.childPid)) {
    try { process.kill(first.childPid, 'SIGTERM') } catch { /* ignore */ }
    await delay(500)
  }

  if (!payload.customDir) {
    const state = readSwitchState(payload.defaultDir)
    if (state?.status === 'pending') {
      rollbackPendingSwitch(payload.defaultDir, '新资料库重启后健康检查未通过，已自动回退到原资料库。')
    }
    const second = await launchOnce(payload)
    process.exit(second.healthy ? 0 : 1)
  }
  process.exit(1)
}

void main().catch(() => { process.exitCode = 1 })
