export const BACKUP_FORMAT_VERSION = 1
export const BACKUP_FILE_EXTENSION = '.zmbak'
export const BACKUP_APP_VERSION = '1.0.0-alpha.1'

export const readingWidth = { min: 50, max: 100, step: 5, default: 90 } as const

export interface ReadingPreferencesSnapshot {
  size: number
  /** Percentage of the reading pane after margins. Older libraries have no value. */
  widthPercent?: number
  theme: 'paper' | 'white' | 'night'
}

export interface BrowserSettingsSnapshot {
  version: 1
  readingPreferences?: ReadingPreferencesSnapshot
  recentGroup?: string
}

export type BackupEntryKind = 'database' | 'legacy' | 'manuscript' | 'settings' | 'memory'
export type BackupCompression = 'none' | 'gzip'

export interface BackupManifestEntry {
  path: string
  kind: BackupEntryKind
  size: number
  storedSize: number
  compression: BackupCompression
  sha256: string
}

export interface BackupGroupSummary {
  id: string
  title: string
  source: 'sample' | 'legacy' | 'published'
  hidden: boolean
}

export interface BackupStats {
  groups: number
  publishedGroups: number
  legacyGroups: number
  sampleHidden: boolean
  annotations: number
  privateAnnotations: number
  trashedAnnotations: number
  threads: number
  turns: number
  paragraphEdits: number
  readingPositions: number
  commissions: number
  activeCommissions: number
  pausedCommissions: number
  manuscripts: number
  manuscriptBytes: number
  legacyBytes: number
  databaseBytes: number
  totalEstimatedBytes: number
}

export interface BackupManifest {
  formatVersion: number
  appVersion: string
  createdAt: string
  stats: BackupStats
  entries: BackupManifestEntry[]
  hasLegacy: boolean
  hasBrowserSettings: boolean
  groupSummaries: BackupGroupSummary[]
}

export interface BackupTaskRef {
  id: string
  title: string
  status: string
  stage: string
}

export interface RestoredLibrarySummary {
  id: string
  createdAt: string
  archiveSha256: string
  groups: number
  annotations: number
  active: boolean
  hasBrowserSettings: boolean
}

export interface BackupFailureNotice {
  at: string
  reason: string
  failedLibraryId?: string
}

export interface BackupOverview {
  busy: boolean
  maintenance: boolean
  customDir: boolean
  canSwitch: boolean
  canRollback: boolean
  switchedFromOriginal: boolean
  activeLibraryId?: string
  switchedAt?: string
  lastFailure?: BackupFailureNotice
  pendingBrowserSettings?: BrowserSettingsSnapshot | null
  savedBrowserSettings?: BrowserSettingsSnapshot | null
  previousBrowserSettings?: BrowserSettingsSnapshot | null
  availableDiskBytes?: number
  stats: BackupStats
  activeTasks: BackupTaskRef[]
  includedCategories: string[]
  excludedCategories: string[]
  restoredLibraries: RestoredLibrarySummary[]
}

export type BackupJobPhase = 'prepare' | 'snapshot' | 'pack' | 'done' | 'cancelled' | 'failed'
export type BackupJobState = 'running' | 'ready' | 'cancelled' | 'failed'

export interface BackupJobStatus {
  id: string
  state: BackupJobState
  phase: BackupJobPhase
  progress: number
  detail: string
  fileName?: string
  archiveSize?: number
  archiveSha256?: string
  manifest?: BackupManifest
  error?: string
  createdAt: string
}

export interface UnlocatableAnnotationInfo {
  id: string
  groupId: string
  groupTitle: string
  kind: string
  private: boolean
  /** Always omitted when private is true. */
  excerpt?: string
  reason: string
}

export interface PausedOnRestoreInfo {
  id: string
  title: string
  previousStatus: string
  hadPendingRequest: boolean
}

export interface RestoreDiffSummary {
  currentGroups: number
  backupGroups: number
  addedTitles: string[]
  keptTitles: string[]
  onlyInCurrentTitles: string[]
  currentAnnotations: number
  backupAnnotations: number
  currentThreads: number
  backupThreads: number
  currentCommissions: number
  backupCommissions: number
}

export interface RestorePreflightResult {
  preflightId: string
  archiveSha256: string
  archiveSize: number
  fileName: string
  manifest: BackupManifest
  verified: boolean
  warnings: string[]
  unlocatableAnnotations: UnlocatableAnnotationInfo[]
  unappliedEdits: number
  invalidPositions: number
  pausedOnRestore: PausedOnRestoreInfo[]
  diff: RestoreDiffSummary
  availableDiskBytes?: number
  requiredDiskBytes: number
  canSwitch: boolean
  customDir: boolean
  reconfigureModelNotice: string
  browserSettings?: BrowserSettingsSnapshot | null
}

export interface RestoreCommitResult {
  libraryId: string
  archiveSha256: string
  canSwitch: boolean
  customDir: boolean
  customDirHint?: string
  manifest: BackupManifest
  warnings: string[]
  unlocatableAnnotations: UnlocatableAnnotationInfo[]
  unappliedEdits: number
  invalidPositions: number
  pausedOnRestore: PausedOnRestoreInfo[]
  browserSettings?: BrowserSettingsSnapshot | null
}

export interface SwitchLibraryResult {
  ok: true
  restarting: boolean
  activeLibraryId?: string
  rolledBack?: boolean
  appliedBrowserSettings?: BrowserSettingsSnapshot | null
  message: string
}
