import { send } from './api'

// Order writes for each record. Snapshots wait for the last version of every
// edited record, including textarea drafts and the current reading session.
const pending = new Map<string, Promise<unknown>>()
const failed = new Map<string, unknown>()
const writer = crypto.randomUUID()
let sequence = 0
const flushers = new Set<() => void>()

export function onFlush(flush: () => void) {
  flushers.add(flush)
  return () => { flushers.delete(flush) }
}

export function writeRecord<T>(path: string, data: unknown, method = 'PUT'): Promise<T> {
  // Notes may be closed or re-opened before an earlier response arrives.
  // Each write carries the entire draft and a server-checked per-window order.
  const note = path.startsWith('/api/notes/')
  const body = note ? { ...data as object, _writer:writer, _sequence:++sequence } : data
  const write = () => {
    const keepalive = new Blob([JSON.stringify(body)]).size <= 56 * 1024
    return send<T>(path, body, method, { keepalive })
  }
  const current = pending.get(path)
  const result = current && !note ? current.then(write, write) : write()
  pending.set(path, result)
  const clear = (error?:unknown) => {
    if (pending.get(path) !== result) return
    pending.delete(path)
    if (error && note) failed.set(path,error)
    else failed.delete(path)
  }
  result.then(()=>clear(), clear)
  return result
}

export async function saveAll() {
  for (const flush of flushers) flush()
  while (pending.size) await Promise.all(pending.values())
  if (failed.size) throw failed.values().next().value
}

export async function waitForNote(id:string) {
  const path='/api/notes/'+encodeURIComponent(id)
  while (pending.has(path)) await pending.get(path)
  if (failed.has(path)) throw failed.get(path)
}

export function clearNoteConflict(id:string) {
  failed.delete('/api/notes/'+encodeURIComponent(id))
}

window.addEventListener('beforeunload',event=>{
  if (failed.size) {
    event.preventDefault()
    event.returnValue=true
  }
})
