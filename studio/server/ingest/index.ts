import { Worker } from 'node:worker_threads'
import type { Inspection } from '../../shared/commission.js'
import { checkPage, readOcrBlocks } from './text.js'

export type IngestJob =
  | { operation: 'inspect'; path: string; name: string }
  | { operation: 'illustration'; path: string; section: string; image: number }
  | { operation: 'render'; path: string; page: number }

type IngestReply<T> = { result: T } | { error: string }

async function run<T>(job: IngestJob, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const development = import.meta.url.endsWith('.ts')
  const filename = new URL(development ? './worker.ts' : './worker.js', import.meta.url)
  return new Promise((resolve, reject) => {
    const worker = new Worker(filename, {
      workerData: job,
      execArgv: development ? ['--import', import.meta.resolve('tsx')] : [],
      resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 8 },
    })

    const abort = () => {
      signal?.removeEventListener('abort', abort)
      void worker.terminate()
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })

    worker.once('message', (reply: IngestReply<T>) => {
      signal?.removeEventListener('abort', abort)
      if ('error' in reply) reject(new Error(reply.error))
      else resolve(reply.result)
    })
    worker.once('error', (error) => {
      signal?.removeEventListener('abort', abort)
      reject(new Error('书稿处理线程异常退出，请重试。', { cause: error }))
    })
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', abort)
      reject(new Error(`书稿处理线程已退出（${code}），请重试。`))
    })
  })
}

export function inspectBook(path: string, name: string, signal?: AbortSignal): Promise<Inspection> {
  return run({ operation: 'inspect', path, name }, signal)
}

export async function renderPage(path: string, page: number, signal?: AbortSignal): Promise<Uint8Array> {
  checkPage(page)
  return run({ operation: 'render', path, page }, signal)
}

export const ocrBlocks = readOcrBlocks

export function readIllustration(path: string, section: string, image: number, signal?: AbortSignal) {
  return run<{ type: string; data: Uint8Array }>({ operation: 'illustration', path, section, image }, signal)
}
