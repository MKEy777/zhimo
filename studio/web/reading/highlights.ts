import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { NotebookProps, NoteTarget } from '../../shared/location'
import { libraryId } from '../library'

type Highlight = NonNullable<NotebookProps['highlight']>

// Only ordinary reader highlights use this queue. A delayed JS chunk or a
// reload after a lost reply must not replace a selection or change its opId.
function read(key?: string): Highlight[] {
  if (!key) return []
  try {
    const rows: Highlight[] = JSON.parse(sessionStorage.getItem(key) ?? '[]')
    if (Array.isArray(rows)) return rows.filter(row => typeof row?.opId === 'string' && row.target?.kind === 'reader')
  } catch { /* Unavailable tab storage. */ }
  return []
}

export function useHighlights(groupId: string) {
  const library = libraryId()
  const key = library && 'zhimo:highlights:' + encodeURIComponent(library) + ':' + encodeURIComponent(groupId)
  const [pending, setPending] = useState(() => read(key))
  const queue = useRef(pending)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const update = useCallback((items: Highlight[]) => {
    queue.current = items
    setPending(items)
    if (key) try {
      if (items.length) sessionStorage.setItem(key, JSON.stringify(items))
      else sessionStorage.removeItem(key)
    } catch { /* Keep the in-memory queue when storage is full. */ }
  }, [key])
  const done = useCallback((opId: string) => {
    if (mounted.current && queue.current[0]?.opId === opId) update(queue.current.slice(1))
  }, [update])
  function add(target: NoteTarget, targets?: NoteTarget[]) {
    update([...queue.current, { opId: crypto.randomUUID(), target, targets }])
  }
  return { next: pending[0], add, done }
}
