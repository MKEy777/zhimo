import { parentPort, workerData } from 'node:worker_threads'
import type { SourceDocument } from '../../shared/types.js'
import type { SearchResponse } from '../../shared/search.js'
import {
  SearchAbortedError,
  SearchEngine,
  type EngineSearchParams,
  type SearchEngineOptions,
} from './engine.js'

export type SearchWorkerRequest =
  | {
      type: 'sync-sources'
      id: number
      groupId: string
      sourceRevision: string
      sources: SourceDocument[]
    }
  | {
      type: 'search'
      id: number
      cancelBuffer: SharedArrayBuffer
      params: Omit<EngineSearchParams, 'isCancelled'>
    }
  | {
      type: 'evict'
      id: number
      groupId: string
      removeDiskIndex: boolean
    }
  | {
      type: 'close'
      id: number
    }

export type SearchWorkerReply =
  | { id: number; ok: true; result?: SearchResponse }
  | { id: number; ok: false; aborted?: boolean; error: string }

if (!parentPort) {
  throw new Error('检索工作线程必须在 Node worker 中运行。')
}

const port = parentPort
const options = (workerData ?? {}) as SearchEngineOptions
const engine = new SearchEngine(options)
const pendingFtsGroups = new Set<string>()
let ftsTimer: ReturnType<typeof setTimeout> | null = null

function scheduleFtsBuild(groupId: string) {
  if (!engine.needsBackgroundFts(groupId)) return
  pendingFtsGroups.add(groupId)
  if (ftsTimer) return
  const tick = () => {
    ftsTimer = null
    const next = pendingFtsGroups.values().next().value
    if (!next) return
    let status: ReturnType<typeof engine.stepPendingFts> = null
    try {
      status = engine.stepPendingFts(next, 2500)
    } catch {
      status = 'fallback'
    }
    if (status !== 'building') {
      pendingFtsGroups.delete(next)
    }
    if (pendingFtsGroups.size > 0) {
      ftsTimer = setTimeout(tick, 4)
      ftsTimer.unref()
    }
  }
  ftsTimer = setTimeout(tick, 10)
  ftsTimer.unref()
}

port.on('message', (message: SearchWorkerRequest) => {
  try {
    if (message.type === 'sync-sources') {
      engine.syncSources(message.groupId, message.sourceRevision, message.sources)
      port.postMessage({ id: message.id, ok: true } satisfies SearchWorkerReply)
      return
    }

    if (message.type === 'evict') {
      pendingFtsGroups.delete(message.groupId)
      engine.evictGroup(message.groupId, message.removeDiskIndex)
      port.postMessage({ id: message.id, ok: true } satisfies SearchWorkerReply)
      return
    }

    if (message.type === 'close') {
      if (ftsTimer) {
        clearTimeout(ftsTimer)
        ftsTimer = null
      }
      pendingFtsGroups.clear()
      engine.close()
      port.postMessage({ id: message.id, ok: true } satisfies SearchWorkerReply)
      return
    }

    if (message.type === 'search') {
      const cancelView = new Int32Array(message.cancelBuffer)
      const isCancelled = () => Atomics.load(cancelView, 0) !== 0
      if (isCancelled()) {
        port.postMessage({ id: message.id, ok: false, aborted: true, error: '检索已取消' } satisfies SearchWorkerReply)
        return
      }
      const result = engine.search({ ...message.params, isCancelled })
      port.postMessage({ id: message.id, ok: true, result } satisfies SearchWorkerReply)
      if (result.indexStatus === 'building') {
        scheduleFtsBuild(message.params.groupId)
      }
    }
  } catch (error) {
    if (error instanceof SearchAbortedError) {
      port.postMessage({ id: message.id, ok: false, aborted: true, error: '检索已取消' } satisfies SearchWorkerReply)
      return
    }
    port.postMessage({
      id: message.id,
      ok: false,
      error: '全文检索暂时无法完成，请重试。',
    } satisfies SearchWorkerReply)
  }
})
