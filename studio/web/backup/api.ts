import type {
  BackupJobStatus,
  BackupOverview,
  BrowserSettingsSnapshot,
  RestoreCommitResult,
  RestorePreflightResult,
  SwitchLibraryResult,
} from '../../shared/backup'
import { api, change, request } from '../api'

const READING_PREFS_KEY = 'zhimo-reading-preferences'
const RECENT_GROUP_KEY = 'zhimo-recent-group'

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '未知'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

export function formatTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function themeLabel(theme: 'paper' | 'white' | 'night'): string {
  return { paper: '暖纸', white: '素白', night: '夜读' }[theme]
}

export function readBrowserSettings(): BrowserSettingsSnapshot | undefined {
  const snapshot: BrowserSettingsSnapshot = { version: 1 }
  try {
    const rawPrefs = localStorage.getItem(READING_PREFS_KEY)
    if (rawPrefs) {
      const parsed = JSON.parse(rawPrefs) as { size?: unknown; theme?: unknown }
      const size = Number(parsed?.size)
      const theme = parsed?.theme
      if (Number.isInteger(size) && size >= 15 && size <= 28 &&
          (theme === 'paper' || theme === 'white' || theme === 'night')) {
        snapshot.readingPreferences = { size, theme }
      }
    }
  } catch { /* ignore invalid localStorage */ }
  try {
    const rawRecent = localStorage.getItem(RECENT_GROUP_KEY)
    if (rawRecent) {
      const parsed = JSON.parse(rawRecent) as unknown
      if (typeof parsed === 'string' && parsed.trim()) {
        snapshot.recentGroup = parsed.slice(0, 200)
      }
    }
  } catch { /* ignore */ }
  return snapshot.readingPreferences || snapshot.recentGroup ? snapshot : undefined
}

export function applyBrowserSettings(settings?: BrowserSettingsSnapshot | null): boolean {
  if (!settings) return false
  let applied = false
  try {
    if (settings.readingPreferences) {
      localStorage.setItem(READING_PREFS_KEY, JSON.stringify(settings.readingPreferences))
      document.documentElement.dataset.theme = settings.readingPreferences.theme
      applied = true
    }
    if (typeof settings.recentGroup === 'string') {
      localStorage.setItem(RECENT_GROUP_KEY, JSON.stringify(settings.recentGroup))
      applied = true
    }
  } catch {
    return false
  }
  return applied
}

export function fetchBackupOverview(signal?: AbortSignal) {
  return api<BackupOverview>('/api/backups/overview', { signal })
}

export function startBackupJob(browserSettings?: BrowserSettingsSnapshot) {
  return change<BackupJobStatus>('/api/backups', 'POST', browserSettings ? { browserSettings } : {})
}

export function pollBackupJob(id: string, signal?: AbortSignal) {
  return api<BackupJobStatus>(`/api/backups/${encodeURIComponent(id)}`, { signal })
}

export function cancelBackupJob(id: string) {
  return change<BackupJobStatus>(`/api/backups/${encodeURIComponent(id)}/cancel`, 'POST', {})
}

export function deleteBackupJob(id: string) {
  return request(`/api/backups/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

interface SavePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string
    types?: { description: string; accept: Record<string, string[]> }[]
  }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>
}

/**
 * Stream backup file directly to disk using File System Access API in desktop Chromium
 * (avoids buffering large archives in browser RAM), with clean fallback to Blob download.
 */
export async function downloadBackupArchive(id: string, fileName: string, signal?: AbortSignal): Promise<'saved' | 'cancelled'> {
  const url = `/api/backups/${encodeURIComponent(id)}/download`
  const picker = (window as SavePickerWindow).showSaveFilePicker
  const canStreamToDisk = typeof picker === 'function' && !navigator.webdriver

  if (canStreamToDisk) {
    let handle: { createWritable(): Promise<WritableStream<Uint8Array>> } | undefined
    try {
      handle = await picker({
        suggestedName: fileName,
        types: [{ description: '知墨完整备份', accept: { 'application/octet-stream': ['.zmbak'] } }],
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'
      handle = undefined
    }
    if (handle) {
      const response = await request(url, { signal })
      if (response.body) {
        const writable = await handle.createWritable()
        await response.body.pipeTo(writable, { signal })
        return 'saved'
      }
    }
  }

  const response = await request(url, { signal })
  const blob = await response.blob()
  const objectUrl = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = fileName
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
  return 'saved'
}

export function preflightBackupFile(file: File, signal?: AbortSignal) {
  return api<RestorePreflightResult>('/api/backups/preflight', {
    method: 'POST',
    body: file,
    signal,
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    },
  })
}

export function cancelPreflight(preflightId: string) {
  return change<{ ok: true }>(`/api/backups/preflights/${encodeURIComponent(preflightId)}/cancel`, 'POST', {})
}

export function commitRestore(preflightId: string, archiveSha256: string) {
  return change<RestoreCommitResult>('/api/backups/restore', 'POST', {
    preflightId,
    archiveSha256,
    confirm: true,
  })
}

export function switchLibrary(options: {
  libraryId: string
  applyBrowserSettings?: boolean
  currentBrowserSettings?: BrowserSettingsSnapshot
  restart?: boolean
}) {
  return change<SwitchLibraryResult>('/api/backups/switch', 'POST', {
    ...options,
    confirm: true,
  })
}

export function rollbackLibrary(options: {
  toOriginal?: boolean
  restorePreviousBrowserSettings?: boolean
  restart?: boolean
}) {
  return change<SwitchLibraryResult>('/api/backups/rollback', 'POST', {
    ...options,
    confirm: true,
  })
}

export function acknowledgeBrowserSettings() {
  return change<{ ok: true }>('/api/backups/browser-settings/ack', 'POST', {})
}

export async function waitForServerHealth(signal: AbortSignal, timeoutMs = 35_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  // Wait briefly for the previous process to shut down before probing.
  await new Promise(resolve => setTimeout(resolve, 600))
  while (Date.now() < deadline && !signal.aborted) {
    try {
      const response = await fetch('/api/health', { cache: 'no-store', signal })
      if (response.ok) {
        const body = await response.json().catch(() => null) as { app?: string } | null
        if (body?.app === 'zhimo-studio') return true
      }
    } catch { /* server restarting */ }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return false
}
