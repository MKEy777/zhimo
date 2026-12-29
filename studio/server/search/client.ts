import { Worker } from 'node:worker_threads'
import type { SourceDocument } from '../../shared/types.js'
import type { SearchResponse } from '../../shared/search.js'
import {
  SearchAbortedError,
  SearchEngine,
  type EngineSearchParams,
  type SearchEngineOptions,
} from './engine.js'
import { removeGroupIndexFiles } from './fts.js'
import type { SearchWorkerReply, SearchWorkerRequest } from './worker.js'

export interface SearchClientOptions extends SearchEngineOptions {
  useWorker?: boolean
}

interface PendingJob {
  resolve(value: SearchResponse | undefined): void
  reject(error: Error): void
  cleanup?: () => void
}

export class SearchClient {
  private worker: Worker | null = null
  private fallbackEngine: SearchEngine | null = null
  private useWorker: boolean
  private closed = false
  private nextId = 1
  private readonly pending = new Map<number, PendingJob>()
  private readonly syncedSources = new Map<string, string>()

  constructor(private readonly options: SearchClientOptions = {}) {
    this.useWorker = options.useWorker !== false
  }

  private getFallbackEngine(): SearchEngine {
    if (!this.fallbackEngine) {
      this.fallbackEngine = new SearchEngine(this.options)
    }
    return this.fallbackEngine
  }

  private ensureWorker(): Worker | null {
    if (this.closed || !this.useWorker) return null
    if (this.worker) return this.worker

    try {
      const development = import.meta.url.endsWith('.ts')
      const filename = new URL(development ? './worker.ts' : './worker.js', import.meta.url)
      const worker = new Worker(filename, {
        workerData: {
          indexDir: this.options.indexDir,
          ftsMode: this.options.ftsMode,
          maxCachedGroups: this.options.maxCachedGroups,
        } satisfies SearchEngineOptions,
        execArgv: development ? ['--import', import.meta.resolve('tsx')] : [],
        resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 8 },
      })
      worker.unref()

      worker.on('message', (reply: SearchWorkerReply) => {
        const job = this.pending.get(reply.id)
        if (!job) return
        this.pending.delete(reply.id)
        job.cleanup?.()
        if (reply.ok) {
          job.resolve(reply.result)
        } else if (reply.aborted) {
          job.reject(new SearchAbortedError())
        } else {
          job.reject(new Error(reply.error || '全文检索暂时无法完成，请重试。'))
        }
      })

      const failAll = (reason: Error) => {
        if (this.worker === worker) {
          this.worker = null
          this.syncedSources.clear()
        }
        for (const [id, job] of this.pending) {
          this.pending.delete(id)
          job.cleanup?.()
          job.reject(reason)
        }
      }

      worker.on('error', () => {
        failAll(new Error('检索线程异常退出，请重试。'))
      })
      worker.on('exit', () => {
        if (!this.closed) {
          failAll(new Error('检索线程已退出，请重试。'))
        }
      })

      this.worker = worker
      return worker
    } catch {
      this.useWorker = false
      return null
    }
  }

  private sendToWorker(
    worker: Worker,
    request: SearchWorkerRequest,
    signal?: AbortSignal,
    cancelView?: Int32Array,
  ): Promise<SearchResponse | undefined> {
    if (signal?.aborted) {
      if (cancelView) Atomics.store(cancelView, 0, 1)
      return Promise.reject(new SearchAbortedError())
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (cancelView) Atomics.store(cancelView, 0, 1)
        const job = this.pending.get(request.id)
        if (job) {
          this.pending.delete(request.id)
          job.cleanup?.()
          job.reject(new SearchAbortedError())
        }
      }

      const cleanup = signal ? () => signal.removeEventListener('abort', onAbort) : undefined
      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      this.pending.set(request.id, { resolve, reject, cleanup })
      try {
        worker.postMessage(request)
      } catch {
        this.pending.delete(request.id)
        cleanup?.()
        reject(new Error('无法连接检索线程，请重试。'))
      }
    })
  }

  private runInProcess(
    params: Omit<EngineSearchParams, 'isCancelled'>,
    sourceRevision: string,
    sources: SourceDocument[],
    signal?: AbortSignal,
  ): SearchResponse {
    const engine = this.getFallbackEngine()
    if (!engine.hasSources(params.groupId, sourceRevision)) {
      engine.syncSources(params.groupId, sourceRevision, sources)
    }
    const result = engine.search({
      ...params,
      isCancelled: () => Boolean(signal?.aborted),
    })
    if (result.indexStatus === 'building') {
      const gid = params.groupId
      setImmediate(() => {
        if (!this.closed) engine.buildPendingFts(gid)
      })
    }
    return result
  }

  async search(
    params: Omit<EngineSearchParams, 'isCancelled'>,
    sourceRevision: string,
    sources: SourceDocument[],
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    if (signal?.aborted) throw new SearchAbortedError()

    const worker = this.ensureWorker()
    if (!worker) {
      return this.runInProcess(params, sourceRevision, sources, signal)
    }

    try {
      if (this.syncedSources.get(params.groupId) !== sourceRevision) {
        const syncId = this.nextId++
        await this.sendToWorker(
          worker,
          {
            type: 'sync-sources',
            id: syncId,
            groupId: params.groupId,
            sourceRevision,
            sources,
          },
          signal,
        )
        this.syncedSources.set(params.groupId, sourceRevision)
      }

      if (signal?.aborted) throw new SearchAbortedError()

      const cancelBuffer = new SharedArrayBuffer(4)
      const cancelView = new Int32Array(cancelBuffer)
      const searchId = this.nextId++
      const result = await this.sendToWorker(
        worker,
        {
          type: 'search',
          id: searchId,
          cancelBuffer,
          params,
        },
        signal,
        cancelView,
      )
      if (!result) throw new Error('检索未返回有效结果，请重试。')
      return result
    } catch (error) {
      if (error instanceof SearchAbortedError || signal?.aborted) throw new SearchAbortedError()
      // Fallback to in-process deterministic scan if worker fails unexpectedly.
      return this.runInProcess(params, sourceRevision, sources, signal)
    }
  }

  evict(groupId: string, removeDiskIndex = true): void {
    this.syncedSources.delete(groupId)
    this.fallbackEngine?.evictGroup(groupId, removeDiskIndex)
    if (removeDiskIndex && this.options.indexDir) {
      removeGroupIndexFiles(this.options.indexDir, groupId)
    }
    if (!this.worker || this.closed) return
    const id = this.nextId++
    void this.sendToWorker(this.worker, {
      type: 'evict',
      id,
      groupId,
      removeDiskIndex,
    }).catch(() => undefined)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.syncedSources.clear()
    this.fallbackEngine?.close()
    this.fallbackEngine = null

    const worker = this.worker
    this.worker = null
    for (const [id, job] of this.pending) {
      this.pending.delete(id)
      job.cleanup?.()
      job.reject(new SearchAbortedError())
    }
    if (!worker) return
    try {
      await worker.terminate()
    } catch {
      // ignore termination errors on shutdown
    }
  }
}
