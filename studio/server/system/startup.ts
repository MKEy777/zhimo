import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicJson } from '../backup/atomic.js'

type Phase = 'database' | 'service' | 'ready' | 'failed'
type Failure = 'database' | 'future' | 'space' | 'permission' | 'native' | 'native-missing' |
  'frontend' | 'server-component' | 'port' | 'recovery' | 'unknown'

export const PORT_CONFLICT_EXIT = 75

/** Only write stable codes. Library paths, filenames and raw exceptions stay out of the marker. */
export function startupFailure(error: unknown): Failure {
  const { code, errcode, message } = (error ?? {}) as { code?: string; errcode?: number; message?: string }
  const sqlite = (errcode ?? 0) & 255
  if (code === 'EADDRINUSE') return 'port'
  if (code === 'ENOSPC' || sqlite === 13) return 'space'
  if (code === 'EACCES' || code === 'EPERM' || sqlite === 8 || sqlite === 14) return 'permission'
  if (code === 'ZHIMO_FRONTEND_MISSING') return 'frontend'
  if (code === 'ZHIMO_NATIVE_MISSING') return 'native-missing'
  if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') return 'server-component'
  if (code === 'ERR_DLOPEN_FAILED') return 'native'
  if (code === 'ZHIMO_RECOVERY_FAILED') return 'recovery'
  if (/更新版本的知墨|使用支持该数据版本/.test(message ?? '')) return 'future'
  if (sqlite === 11 || sqlite === 26 || /database disk image is malformed|file is not a database/i.test(message ?? '')) return 'database'
  return 'unknown'
}

function missingComponent(code: string) { return Object.assign(new Error(code), { code }) }

function requireFile(path: string, code: string) {
  try {
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error
  }
  throw missingComponent(code)
}

function validatePortableComponents() {
  const frontend = 'ZHIMO_FRONTEND_MISSING'
  const index = join('dist', 'index.html')
  requireFile(index, frontend)
  let modules = 0
  for (const [tag, kind] of readFileSync(index, 'utf8').matchAll(/<(script|link)\b[^>]*>/gi)) {
    const attrs = new Map(Array.from(tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
      ([, key, quoted, single]) => [key.toLowerCase(), quoted ?? single]))
    const script = kind.toLowerCase() === 'script' && attrs.get('type') === 'module'
    const link = kind.toLowerCase() === 'link' && ['stylesheet', 'modulepreload'].includes(attrs.get('rel') ?? '')
    if (!script && !link) continue
    const url = attrs.get(script ? 'src' : 'href')
    // Only check the local primary resources referenced by the production index.
    if (!url || !/^\/assets\/(?:[\w.-]+\/)*[\w.-]+$/.test(url) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(url))
      throw missingComponent(frontend)
    requireFile(join('dist', url.slice(1)), frontend)
    if (script) modules++
  }
  if (!modules) throw missingComponent(frontend)

  if (process.platform === 'win32' && process.arch === 'x64') {
    const canvas = join('node_modules', '@napi-rs', 'canvas-win32-x64-msvc')
    for (const file of ['skia.win32-x64-msvc.node', 'icudtl.dat'])
      requireFile(join(canvas, file), 'ZHIMO_NATIVE_MISSING')
  }
}

// The packaged launcher runs this small entry so dependency loads can fail after
// the redacted startup reporter is available. Direct source entry still works.
async function runPortable() {
  const root = process.env.ZHIMO_DATA_DIR ? undefined : process.env.ZHIMO_PORTABLE_ROOT
  const instanceId = process.env.ZHIMO_INSTANCE_ID ||= randomUUID()
  const report = startupReporter(root, instanceId, randomUUID())
  try {
    if (root) validatePortableComponents()
    await import('../main.js')
  } catch (error) {
    if (!root) throw error
    report('failed', error)
    console.error('STARTUP_FAILED')
    process.exitCode = 1
  }
}

// Let this module finish evaluating before main imports the reporter above.
if (import.meta.main) void runPortable()

export function startupReporter(root: string | undefined, instanceId: string, bootId: string) {
  return (phase: Phase, error?: unknown) => {
    if (!root) return
    try {
      writeAtomicJson(join(root, '资料', '.zhimo-startup.json'), {
        instanceId, bootId, phase, ...(phase === 'failed' ? { reason: startupFailure(error) } : {}),
      })
    } catch { /* Read-only/full disk: the launcher also checks directory access independently. */ }
  }
}
