import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { optionalDirectory, verifyExtension } from './integrity.js'

export interface RetrievalInfo {
  mode: 'basic' | 'qmd'
  status: 'missing' | 'ready' | 'invalid' | 'disabled'
  version?: string
}

interface Extension {
  entry: string
  version: string
  portable: boolean
}

type Request =
  | { type: 'probe' }
  | { type: 'search'; root: string; layer: string; texts: string[]; query: string; terms: string[]; limit: number; model?: string }

interface Candidates { lexical: number[]; vector: number[] }
const MODEL = 'embeddinggemma-300M-Q8_0.gguf'

async function packageVersion(path: string): Promise<string> {
  const { version } = JSON.parse(await readFile(path, 'utf8'))
  if (typeof version !== 'string' || !version) throw new Error('Missing package version')
  return version
}

async function resolveExtension(signal?: AbortSignal): Promise<{ info: RetrievalInfo; extension?: Extension }> {
  signal?.throwIfAborted()
  if (process.env.ZHIMO_DISABLE_QMD === '1') return { info: { mode: 'basic', status: 'disabled' } }
  const portable = process.env.ZHIMO_PORTABLE_ROOT
  try {
    let root: string
    let version: string
    if (portable) {
      const extensions = join(portable, '扩展')
      root = join(extensions, 'qmd')
      if (!await optionalDirectory(extensions) || !await optionalDirectory(root)) {
        return { info: { mode: 'basic', status: 'missing' } }
      }
      const program = join(portable, '程序')
      const trust = await verifyExtension(root, join(program, 'qmd-trust.json'), await packageVersion(join(program, 'package.json')), signal)
      version = trust.version
    } else {
      // Source and locally compiled development builds use the existing npm install.
      const modules = resolve('node_modules')
      try {
        version = await packageVersion(join(modules, '@tobilu', 'qmd', 'package.json'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { info: { mode: 'basic', status: 'missing' } }
        throw error
      }
      root = resolve('extensions', 'qmd')
    }
    return {
      extension: { entry: join(root, 'entry.mjs'), version, portable: Boolean(portable) },
      info: { mode: 'qmd', status: 'ready', version },
    }
  } catch {
    signal?.throwIfAborted()
    return { info: { mode: 'basic', status: 'invalid' } }
  }
}

async function availableModel() {
  const portable = process.env.ZHIMO_PORTABLE_ROOT
  const explicit = process.env.QMD_EMBED_MODEL
  const candidates = [
    explicit && isAbsolute(explicit) ? explicit : undefined,
    portable ? join(portable, '扩展', 'qmd-models', MODEL) : undefined,
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'qmd', 'models', 'hf_ggml-org_' + MODEL),
  ]
  for (const file of candidates) {
    if (!file || file.startsWith('\\\\') || file.startsWith('//')) continue
    const handle = await open(file, 'r').catch(() => undefined)
    if (!handle) continue
    try {
      const stat = await handle.stat()
      const header = Buffer.alloc(24)
      if (!stat.isFile() || stat.size <= header.length) continue
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (bytesRead === header.length && header.toString('ascii', 0, 4) === 'GGUF' &&
          [2, 3].includes(header.readUInt32LE(4))) {
        return { file, revision: [file, stat.size, stat.mtimeMs, stat.ctimeMs] }
      }
    } catch {
      // Inaccessible models are equivalent to a missing model.
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
}

// The native loader parses these options even on a fully offline install.
export const offlineLlamaEnv = {
  QMD_FORCE_CPU: '1',
  NODE_LLAMA_CPP_SKIP_DOWNLOAD: 'true',
  NODE_LLAMA_CPP_POSTINSTALL: 'skip',
} as const

function invoke(extension: Extension, request: Request, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted()
  return new Promise((resolveResult, reject) => {
    const env: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      ...offlineLlamaEnv,
      QMD_SQLITE_BUSY_TIMEOUT: '1000',
    }
    if (request.type === 'search') {
      env.XDG_CACHE_HOME = request.root
      env.TEMP = request.root
      env.TMP = request.root
    }
    const child = fork(extension.entry, extension.portable ? ['--portable'] : [], {
      env, execArgv: [], cwd: dirname(extension.entry), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let reply: unknown
    let timedOut = false
    const stop = () => { child.kill() }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, request.type === 'probe' ? 8000 : 45_000)
    timer.unref()
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
    child.on('message', result => { reply = result })
    child.once('error', error => {
      cleanup()
      reject(error)
    })
    child.once('exit', code => {
      cleanup()
      if (signal?.aborted) reject(signal.reason)
      else if ((code === 0 || timedOut) && reply !== undefined) resolveResult(reply)
      else reject(new Error('QMD process unavailable'))
    })
    signal?.addEventListener('abort', stop, { once: true })
    child.send(request, error => { if (error) stop() })
  })
}

export async function retrievalInfo(): Promise<RetrievalInfo> {
  const { extension, info } = await resolveExtension()
  if (!extension) return info
  try {
    if (await invoke(extension, { type: 'probe' }) === 'ready') return info
  } catch { /* Native packages may be incompatible with this Node runtime. */ }
  return { mode: 'basic', status: 'invalid' }
}

// Serialize optional native work to keep concurrent research jobs within one model's memory budget.
let queue: Promise<unknown> = Promise.resolve()
export async function qmdCandidates(input: {
  directory: string; id: string; layer: string; texts: string[];
  query: string; terms: string[]; limit: number; signal?: AbortSignal
}): Promise<Candidates | undefined> {
  const request = async () => {
    input.signal?.throwIfAborted()
    const { extension } = await resolveExtension(input.signal)
    if (!extension) return undefined

    const model = await availableModel()
    const hash = createHash('sha256')
      .update(JSON.stringify([2, extension.version, input.layer, input.id, input.texts, model?.revision])).digest('hex')
    try {
      const reply = await invoke(extension, {
        type: 'search',
        root: join(resolve(input.directory), hash.slice(0, 32)),
        layer: input.layer,
        texts: input.texts,
        query: input.query,
        terms: input.terms,
        limit: input.limit,
        model: model?.file,
      }, input.signal)
      if (reply && typeof reply === 'object' && 'lexical' in reply && 'vector' in reply &&
          Array.isArray(reply.lexical) && Array.isArray(reply.vector)) {
        const valid = (values: unknown[]) => values.filter((index): index is number =>
          typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < input.texts.length)
        return { lexical: valid(reply.lexical), vector: valid(reply.vector) }
      }
    } catch {
      input.signal?.throwIfAborted()
    }
    return undefined
  }
  const pending = queue.then(request)
  queue = pending.catch(() => undefined)
  return pending
}
