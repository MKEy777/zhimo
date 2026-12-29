import type { FastifyInstance } from 'fastify'
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { retrievalInfo } from '../retrieval/index.js'

const codes = ['started', 'rollback', 'shutdown', 'startup-failed', 'storage-full', 'request-failed'] as const
type EventCode = typeof codes[number]
interface DiagnosticEvent { time: string; code: EventCode }

export const appVersion: string = JSON.parse(readFileSync(new URL(
  import.meta.url.endsWith('.ts') ? '../../package.json' : '../../../package.json', import.meta.url), 'utf8')).version

/** Never log request paths, parameters, raw errors or the contents of a library. */
export function diagnostics(root: string) {
  const dir = join(root, 'logs')
  const file = join(dir, 'studio.log')
  const recent: DiagnosticEvent[] = []
  function record(code: EventCode) {
    const event = { time: new Date().toISOString(), code }
    recent.push(event)
    if (recent.length > 100) recent.shift()
    try {
      mkdirSync(dir, { recursive: true })
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= 5 * 1024 ** 2) {
        rmSync(file + '.2', { force: true })
        if (statSync(file + '.1', { throwIfNoEntry: false })) renameSync(file + '.1', file + '.2')
        renameSync(file, file + '.1')
      }
      appendFileSync(file, JSON.stringify(event) + '\n')
    } catch { /* The in-memory timeline also works on a full or read-only disk. */ }
  }
  return { record, events: () => recent.slice() }
}

export function registerSystem(app: FastifyInstance, portable: boolean, log: ReturnType<typeof diagnostics>) {
  async function info() {
    return { appVersion, portable, dataLocation: portable ? '知墨目录下的「资料」文件夹'
      : process.env.ZHIMO_DATA_DIR ? '自定义资料目录' : 'Studio 目录下的 .local 文件夹',
      retrieval: await retrievalInfo() }
  }
  async function report() {
    return { ...await info(), platform: process.platform, arch: process.arch, node: process.version,
      uptimeSeconds: Math.floor(process.uptime()), events: log.events() }
  }
  app.get('/api/system/info', info)
  app.get('/api/system/diagnostics', report)
  app.post('/api/system/diagnostics/export', async (_request, reply) => {
    reply.header('Content-Disposition', 'attachment; filename="zhimo-diagnostics.json"')
    return report()
  })
  const help = [
    ['guide.html', '使用说明.html', 'text/html'],
    ['privacy.html', '隐私说明.html', 'text/html'],
    ['licenses.txt', 'THIRD-PARTY-NOTICES.txt', 'text/plain'],
  ] as const
  for (const [route, name, type] of help) {
    app.get('/help/' + route, async (_request, reply) => {
      try {
        const contents = readFileSync(join(process.env.ZHIMO_PORTABLE_ROOT || 'docs/release', name))
        return reply.type(type + '; charset=utf-8').send(contents)
      } catch {
        return reply.code(404).type('text/plain; charset=utf-8').send('缺少本地说明文件，请检查发行包。')
      }
    })
  }
}
