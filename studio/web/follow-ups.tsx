import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Pencil, X } from 'lucide-react'
import { libraryId } from './library'

export type FollowUpTarget = { workspace?: string; session?: string }
export type FollowUp<T> = { id: string; text: string; data: T; target: FollowUpTarget; attempted?: true }
type Queue<T> = { key?: string; entries: FollowUp<T>[]; paused: FollowUpTarget[] }

export function sameFollowUpTarget(left?: FollowUpTarget, right?: FollowUpTarget) {
  return left === right || Boolean(left?.session && left.session === right?.session && left.workspace === right.workspace)
}

function withoutEntry<T>(queue: Queue<T>, id: string): Queue<T> {
  const entries = queue.entries.filter(entry => entry.id !== id)
  if (entries.length === queue.entries.length) return queue
  const paused = queue.paused.filter(target => entries.some(entry => sameFollowUpTarget(entry.target, target)))
  return { ...queue, entries, paused }
}

function readQueue<T>(key: string | undefined, validData: (data: unknown) => boolean): Queue<T> {
  const entries: FollowUp<T>[] = []
  try {
    const saved: unknown = key && JSON.parse(sessionStorage.getItem(key) || '[]')
    if (Array.isArray(saved)) {
      const seen = new Set<string>()
      for (const entry of saved) {
        if (!entry || typeof entry.id !== 'string' || seen.has(entry.id) ||
          typeof entry.text !== 'string' || !entry.text.trim() ||
          typeof entry.target?.workspace !== 'string' || !entry.target.workspace ||
          typeof entry.target.session !== 'string' || !entry.target.session ||
          !validData(entry.data)) continue
        entries.push(entry)
        seen.add(entry.id)
      }
    }
  } catch { /* A malformed or unavailable snapshot must not prevent opening the composer. */ }
  // Require the user to resume after reload, even if this tab closed during an automatic send.
  return { key, entries, paused: entries.map(entry => entry.target) }
}

export function useFollowUps<T>(scope: string, target: FollowUpTarget | undefined, blocked: boolean,
  validData: (data: unknown) => boolean,
  deliver: (entry: FollowUp<T>) => Promise<boolean | undefined>) {
  const library = libraryId()
  const key = library && 'zhimo:follow-up:v1:' + encodeURIComponent(library) + ':' + encodeURIComponent(scope)
  const [queue, setQueue] = useState(() => readQueue<T>(key, validData))
  if (queue.key !== key) setQueue(readQueue<T>(key, validData))
  const [storageError, setStorageError] = useState(false)
  const active = useRef<string>(undefined)
  const [sendingId, setSendingId] = useState<string>()
  useLayoutEffect(() => {
    if (!key || queue.key !== key) return
    try {
      if (queue.entries.length) sessionStorage.setItem(key, JSON.stringify(queue.entries))
      else sessionStorage.removeItem(key)
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [key, queue.entries])
  const entries = queue.entries.filter(entry => sameFollowUpTarget(entry.target, target))
  const paused = queue.paused.some(item => sameFollowUpTarget(item, target))
  const next = entries[0]
  const dispatch = useEffectEvent(async (entry: FollowUp<T>) => {
    active.current = entry.id
    setSendingId(entry.id)
    let accepted: boolean | undefined
    try {
      accepted = await deliver(entry)
    } catch { /* Keep the message available for a retry. */ }
    finally {
      setQueue(current => {
        if (!current.entries.some(item => item.id === entry.id)) return current
        if (accepted) return withoutEntry(current, entry.id)
        return current.paused.some(item => sameFollowUpTarget(item, entry.target)) ? current
          : { ...current, paused: [...current.paused, entry.target] }
      })
      active.current = undefined
      setSendingId(undefined)
    }
  })
  useEffect(() => {
    if (blocked || paused || active.current || !next) return
    if (next.attempted) {
      void dispatch(next)
      return
    }
    // Commit the marker to storage before sending. A lost response must leave the original payload intact.
    setQueue(current => ({
      ...current, entries: current.entries.map(entry => entry.id === next.id ? { ...entry, attempted: true } : entry),
    }))
  }, [blocked, paused, next, sendingId])
  return {
    entries: entries.filter(item => item.id !== sendingId),
    paused,
    storageError: (storageError || !key) && entries.length > 0,
    hasEntries: queue.entries.length > 0,
    elsewhere: queue.entries.length > entries.length,
    restoreSession(workspace: string, eligible?: (session: string) => boolean) {
      return queue.entries.findLast(({ target: saved }) => saved.workspace === workspace &&
        saved.session && (!eligible || eligible(saved.session)))?.target.session
    },
    reconcile(conversation: FollowUpTarget, completedRequest?: string) {
      if (!completedRequest) return
      setQueue(current => current.entries.some(entry => entry.id === completedRequest &&
        sameFollowUpTarget(entry.target, conversation)) ? withoutEntry(current, completedRequest) : current)
    },
    enqueue(text: string, data: T) {
      if (!target?.workspace || !target.session) return false
      const entry = { id: crypto.randomUUID(), text, data, target: { ...target } }
      setQueue(current => ({ ...current, entries: [...current.entries, entry] }))
      return true
    },
    remove(id: string) {
      if (active.current === id) return
      setQueue(current => withoutEntry(current, id))
    },
    edit(id: string, text: string) {
      setQueue(current => ({
        ...current,
        entries: current.entries.map(entry =>
          entry.id === id && !entry.attempted && sameFollowUpTarget(entry.target, target) ? { ...entry, text } : entry),
      }))
    },
    moveEarlier(id: string) {
      setQueue(current => {
        const entries = [...current.entries]
        const index = entries.findIndex(entry => entry.id === id && sameFollowUpTarget(entry.target, target))
        const before = entries.findLastIndex((entry, position) => position < index &&
          entry.id !== active.current && sameFollowUpTarget(entry.target, target))
        if (before < 0 || id === active.current) return current
        const previous = entries[before]
        entries[before] = entries[index]
        entries[index] = previous
        return { ...current, entries }
      })
    },
    pause(conversation = target) {
      if (!conversation) return
      setQueue(current => current.entries.some(entry => sameFollowUpTarget(entry.target, conversation)) &&
        !current.paused.some(item => sameFollowUpTarget(item, conversation))
        ? { ...current, paused: [...current.paused, conversation] } : current)
    },
    resume(conversation = target) {
      setQueue(current => ({ ...current, paused: current.paused.filter(item => !sameFollowUpTarget(item, conversation)) }))
    },
  }
}

export function FollowUpQueue({ queue, blocked, onResume, maxLength = 20_000 }: {
  queue: Pick<ReturnType<typeof useFollowUps<unknown>>, 'entries' | 'paused' | 'storageError' | 'remove' | 'resume' | 'pause' | 'moveEarlier' | 'edit'>
  blocked: boolean
  onResume?: () => void
  maxLength?: number
}) {
  const [edit, setEdit] = useState<{ id: string; text: string }>()
  const editing = edit && queue.entries.some(entry => entry.id === edit.id && !entry.attempted) ? edit : undefined
  function save() {
    const text = editing?.text.trim()
    if (!editing || !text || text.length > maxLength) return
    queue.edit(editing.id, text)
    setEdit(undefined)
  }
  if (!queue.entries.length) return null
  return <section className="follow-up-queue" aria-label="待发送消息">
    <header><span>{queue.paused ? '队列已暂停' : '排队中'} · {queue.entries.length}</span>
      {queue.paused
        ? <button className="quiet" type="button" disabled={blocked || !!editing} onClick={() => onResume ? onResume() : queue.resume()}>继续发送</button>
        : <button className="quiet" type="button" onClick={() => queue.pause()}>暂停队列</button>}
    </header>
    {queue.storageError && <p role="status">本次队列无法保存，刷新会丢失待发消息。</p>}
    <ol>{queue.entries.map((entry, index) => editing?.id === entry.id
      ? <li className="follow-up-edit" key={entry.id}>
        <textarea aria-label="编辑待发消息" autoFocus maxLength={maxLength} rows={3}
          value={editing.text} onChange={event => setEdit({ id: entry.id, text: event.target.value })}
          onKeyDown={event => {
            event.stopPropagation()
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              setEdit(undefined)
            }
          }} />
        <div className="follow-up-row-actions">
          <button className="quiet" type="button" onClick={() => setEdit(undefined)}>取消</button>
          <button className="quiet" type="button" disabled={!editing.text.trim() || editing.text.length > maxLength} onClick={save}>保存修改</button>
        </div>
      </li>
      : <li key={entry.id}>
        <span title={entry.text}>{entry.text}</span>
        <div className="follow-up-row-actions">
          {index > 0 && <button className="icon-btn small" type="button" aria-label={`上移排队消息 ${entry.text}`}
            title="上移" onClick={() => queue.moveEarlier(entry.id)}><ArrowUp size={13} /></button>}
          {!entry.attempted && <button className="icon-btn small" type="button" aria-label={`编辑排队消息 ${entry.text}`}
            title="编辑并暂停队列" onClick={() => {
              queue.pause()
              setEdit({ id: entry.id, text: entry.text })
            }}><Pencil size={13} /></button>}
          <button className="icon-btn small" type="button" aria-label={`移除排队消息 ${entry.text}`}
            title="移除" onClick={() => queue.remove(entry.id)}><X size={13} /></button>
        </div>
      </li>)}</ol>
  </section>
}
