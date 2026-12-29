import { useEffect, useSyncExternalStore } from 'react'
import type { BrowserSettingsSnapshot, ReadingPreferencesSnapshot } from '../../shared/backup'
import { api, change } from '../api'
import { libraryId } from '../library'

const endpoint = '/api/reading-preferences'
const prefsKey = 'zhimo-reading-preferences'
const groupKey = 'zhimo-recent-group'
const defaults: ReadingPreferencesSnapshot = { size: 19, theme: 'paper' }
const listeners = new Set<() => void>()
const pending = new Map<symbol, BrowserSettingsSnapshot>()
let confirmed: BrowserSettingsSnapshot = { version: 1 }
let snapshot = confirmed
let loading: Promise<void> | undefined
let writes: Promise<unknown> = Promise.resolve()

function publish() {
  snapshot = Object.assign({}, confirmed, ...pending.values())
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function readLegacyValue(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') } catch { return null }
}

function legacySettings(): BrowserSettingsSnapshot | undefined {
  // Old browser keys had no library namespace and belong to the source default library.
  if (libraryId() !== 'original') return
  const saved = readLegacyValue(prefsKey) as Partial<ReadingPreferencesSnapshot> | null
  const recent = readLegacyValue(groupKey)
  const result: BrowserSettingsSnapshot = { version: 1 }
  if (typeof saved?.size === 'number' && Number.isInteger(saved.size) && saved.size >= 15 && saved.size <= 28 &&
      (saved.theme === 'paper' || saved.theme === 'white' || saved.theme === 'night')) {
    result.readingPreferences = { size: saved.size, theme: saved.theme }
  }
  if (typeof recent === 'string' && recent.trim() && recent.length <= 200) result.recentGroup = recent
  if (result.readingPreferences || result.recentGroup) return result
}

function loadReadingPreferences() {
  loading ??= (async () => {
    let current = await api<BrowserSettingsSnapshot>(endpoint)
    if (!current.readingPreferences && !current.recentGroup) {
      const legacy = legacySettings()
      if (legacy) {
        current = await change<BrowserSettingsSnapshot>(endpoint, 'PUT', legacy, { headers: { 'If-None-Match': '*' } })
        try {
          localStorage.removeItem(prefsKey)
          localStorage.removeItem(groupKey)
        } catch { /* The library already has the settings. */ }
      }
    }
    confirmed = current
    publish()
  })().catch(error => {
    loading = undefined
    throw error
  })
  return loading
}

export function updateReadingPreferences(settings: BrowserSettingsSnapshot) {
  const token = Symbol()
  pending.set(token, settings)
  publish()
  const update = writes.then(async () => {
    try {
      await loadReadingPreferences()
      confirmed = await change<BrowserSettingsSnapshot>(endpoint, 'PUT', settings)
      return confirmed
    } finally {
      pending.delete(token)
      publish()
    }
  })
  writes = update.catch(() => undefined)
  return update
}

export function useReadingSettingsSnapshot() {
  const settings = useSyncExternalStore(subscribe, () => snapshot)
  useEffect(() => { void loadReadingPreferences().catch(() => undefined) }, [])
  return settings
}

export function useReadingPreferences(routeId?: string) {
  const settings = useReadingSettingsSnapshot()
  const prefs = settings.readingPreferences ?? defaults
  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme
  }, [prefs.theme])

  useEffect(() => {
    if (!routeId) return
    let current = true
    void loadReadingPreferences().then(() => {
      if (current && snapshot.recentGroup !== routeId) {
        return updateReadingPreferences({ version: 1, recentGroup: routeId })
      }
    }).catch(() => undefined)
    return () => { current = false }
  }, [routeId])

  return {
    prefs,
    setPrefs(next: ReadingPreferencesSnapshot) {
      void updateReadingPreferences({ version: 1, readingPreferences: next }).catch(() => undefined)
    },
    recentGroup: settings.recentGroup ?? '',
  }
}
