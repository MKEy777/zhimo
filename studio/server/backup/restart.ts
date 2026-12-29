import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'

export interface RestartOptions {
  app: FastifyInstance
  defaultDir: string
  customDir: boolean
  host: string
  port: number
  instanceId: string
  bootId: string
}

export function scheduleRestart(options: RestartOptions): void {
  const entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './respawn.ts' : './respawn.js', import.meta.url))
  const payload = Buffer.from(JSON.stringify({
    parentPid: process.pid,
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv.slice(1),
    cwd: process.cwd(),
    host: options.host,
    port: options.port,
    defaultDir: options.defaultDir,
    customDir: options.customDir,
    instanceId: options.instanceId,
    bootId: options.bootId,
  }), 'utf8').toString('base64')

  void (async () => {
    try {
      await options.app.close()
    } catch { /* proceed with respawn */ }
    const child = spawn(process.execPath, [...process.execArgv, entry, payload], {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    })
    try {
      await once(child, 'spawn')
      child.unref()
    } catch {
      process.exitCode = 1
    }
    process.exit(process.exitCode ?? 0)
  })()
}
