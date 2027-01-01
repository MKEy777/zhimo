import { useEffect, useSyncExternalStore } from 'react'
import type { AgentSettings } from '../shared/agent-provider'
import { api, messageOf } from './api'

type CatalogSnapshot = { settings?: AgentSettings; refreshing: boolean; error?: string }

const empty: CatalogSnapshot = { refreshing: false }
const listeners = new Set<() => void>()
let snapshot = empty
let pending: Promise<AgentSettings> | undefined

function publish(next: CatalogSnapshot) {
  snapshot = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The page binds to one library. The discovery can outlive any individual picker.
export function refreshCodexCatalog(accountChanged = false) {
  if (pending && !accountChanged) return pending
  const current: Promise<AgentSettings> = api<AgentSettings>('/api/agent/codex').then(settings => {
    if (pending === current) publish({ settings, refreshing: false })
    return settings
  }, error => {
    if (pending === current) publish({ settings: snapshot.settings, refreshing: false, error: messageOf(error) })
    throw error
  }).finally(() => { if (pending === current) pending = undefined })
  pending = current
  publish({ settings: accountChanged ? undefined : snapshot.settings, refreshing: true })
  return current
}

export function useCodexCatalog(enabled: boolean) {
  const state = useSyncExternalStore(subscribe, () => snapshot)
  useEffect(() => {
    if (enabled && !snapshot.settings) void refreshCodexCatalog().catch(() => undefined)
  }, [enabled])
  return enabled ? state : empty
}
