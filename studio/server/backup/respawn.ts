import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { join, resolve } from 'node:path'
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

async function probeHealth(host: string, port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return false
    const body = await response.json().catch(() => null) as { app?: string } | null
    return body?.app === 'zhimo-studio'
  } catch {
    return false
  }
}

function logDirFor(defaultDir: string, customDir: boolean): string {
  if (customDir && process.env.ZHIMO_DATA_DIR) return resolve(process.env.ZHIMO_DATA_DIR)
  const state = readSwitchState(defaultDir)
  return state?.activeDir || resolve(defaultDir)
}

async function launchOnce(payload: RespawnPayload): Promise<{ healthy: boolean; childPid?: number }> {
  const logDir = logDirFor(payload.defaultDir, payload.customDir)
  mkdirSync(logDir, { recursive: true })
  const outFd = openSync(join(logDir, 'server.log'), 'a')
  const errFd = openSync(join(logDir, 'server.err.log'), 'a')
  let exited = false
  let childPid: number | undefined
  try {
    const child = spawn(payload.execPath, [...payload.execArgv, ...payload.argv], {
      cwd: payload.cwd,
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    })
    childPid = child.pid
    child.once('exit', () => { exited = true })
    child.unref()

    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      if (await probeHealth(payload.host, payload.port)) {
        return { healthy: true, childPid }
      }
      if (exited) return { healthy: false, childPid }
      await delay(250)
    }
    return { healthy: false, childPid }
  } finally {
    try { closeSync(outFd) } catch { /* ignore */ }
    try { closeSync(errFd) } catch { /* ignore */ }
  }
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

void main()
