import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { BrowserSettingsSnapshot } from '../../shared/backup.js'

export const STATE_FILENAME = '.zhimo-library-state.json'
export const RESTORED_DIRNAME = 'restored-libraries'
export const STAGING_DIRNAME = 'backup-staging'
export const LIBRARY_META_FILENAME = '.zhimo-restored-meta.json'
export const BROWSER_SETTINGS_FILENAME = 'browser-settings.json'

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/

export interface LibraryFailureRecord {
  at: string
  failedDir: string
  failedLibraryId?: string
  reason: string
}

export interface LibrarySwitchState {
  version: 1
  activeDir: string
  previousDir: string | null
  originalDir: string
  status: 'stable' | 'pending' | 'rolled_back'
  activeLibraryId?: string
  switchedAt?: string
  pendingAttempts?: number
  lastFailure?: LibraryFailureRecord
  pendingBrowserSettings?: BrowserSettingsSnapshot | null
  previousBrowserSettings?: BrowserSettingsSnapshot | null
}

export interface BootstrapOptions {
  defaultDir: string
  customDir: boolean
  explicitDir?: string
}

export interface BootstrapResult {
  dataDir: string
  defaultDir: string
  customDir: boolean
  activeLibraryId?: string
  rolledBack: boolean
  confirmHealthy(): void
  failBoot(error: unknown): boolean
}

export function normalizePathKey(target: string): string {
  const normalized = resolve(target)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function samePath(a: string, b: string): boolean {
  return normalizePathKey(a) === normalizePathKey(b)
}

export function isInsideDir(parent: string, child: string): boolean {
  const rel = relative(normalizePathKey(parent), normalizePathKey(child))
  return Boolean(rel) && !rel.startsWith('..') && !/^[a-zA-Z]:/.test(rel) && !rel.startsWith('/') && !rel.startsWith('\\')
}

export function isValidLibraryId(id: string): boolean {
  return SAFE_ID_PATTERN.test(id)
}

export function stateFilePath(defaultDir: string): string {
  return join(resolve(defaultDir), STATE_FILENAME)
}

export function restoredLibrariesRoot(baseDir: string): string {
  return join(resolve(baseDir), RESTORED_DIRNAME)
}

export function isAllowedManagedDir(defaultDir: string, candidate: string): boolean {
  const root = resolve(defaultDir)
  const target = resolve(candidate)
  if (samePath(root, target)) return true
  const restoredRoot = restoredLibrariesRoot(root)
  if (!isInsideDir(restoredRoot, target)) return false
  const rel = relative(restoredRoot, target)
  return !rel.includes('/') && !rel.includes('\\') && isValidLibraryId(rel)
}

function sleepSync(ms: number) {
  const buffer = new SharedArrayBuffer(4)
  const view = new Int32Array(buffer)
  Atomics.wait(view, 0, 0, ms)
}

/** Write JSON via temp file + fsync + atomic rename so interruptions never leave a partial pointer file. */
export function writeAtomicJson(filePath: string, payload: unknown): void {
  const dir = dirname(resolve(filePath))
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`)
  const content = JSON.stringify(payload, null, 2) + '\n'
  let fd: number | undefined
  try {
    fd = openSync(tmpPath, 'wx')
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    let lastError: unknown
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmpPath, filePath)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
          lastError = error
          sleepSync(35 * (attempt + 1))
          continue
        }
        throw error
      }
    }
    throw lastError
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw error
  }
}

export function sanitizeBootReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/legacy\.json/i.test(raw)) return '新资料库的旧书库文件（legacy.json）校验失败，已自动回退。'
  if (/sqlite|database|malformed|corrupt|not a database/i.test(raw)) return '新资料库数据库无法打开或已损坏，已自动回退。'
  if (/EACCES|EPERM/i.test(raw)) return '无法访问新资料库目录或权限不足，已自动回退。'
  if (/EBUSY|LOCKED/i.test(raw)) return '新资料库文件被占用，已自动回退。'
  if (/EADDRINUSE/i.test(raw)) return '本机服务端口被占用，未能完成切换。'
  if (raw && /[\u4e00-\u9fff]/u.test(raw) && !/[a-zA-Z]:[\\/]|\/(?:Users|home|tmp|var|etc)\b/i.test(raw) && raw.length <= 160) {
    return raw
  }
  return '新资料库启动健康检查失败，已自动回退到原资料库。'
}

function validBrowserSettings(value: unknown): BrowserSettingsSnapshot | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'object') return undefined
  const obj = value as Record<string, unknown>
  if (obj.version !== 1) return undefined
  const result: BrowserSettingsSnapshot = { version: 1 }
  if (obj.readingPreferences && typeof obj.readingPreferences === 'object') {
    const prefs = obj.readingPreferences as Record<string, unknown>
    const size = Number(prefs.size)
    const theme = prefs.theme
    if (Number.isInteger(size) && size >= 15 && size <= 28 &&
        (theme === 'paper' || theme === 'white' || theme === 'night')) {
      result.readingPreferences = { size, theme }
    }
  }
  if (typeof obj.recentGroup === 'string' && obj.recentGroup.length <= 200) {
    result.recentGroup = obj.recentGroup
  }
  return result
}

export function readSwitchState(defaultDir: string): LibrarySwitchState | null {
  const root = resolve(defaultDir)
  const file = stateFilePath(root)
  if (!existsSync(file)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Record<string, unknown>
  if (obj.version !== 1) return null
  if (typeof obj.activeDir !== 'string' || typeof obj.originalDir !== 'string') return null
  if (obj.status !== 'stable' && obj.status !== 'pending' && obj.status !== 'rolled_back') return null

  const activeDir = resolve(obj.activeDir)
  const originalDir = resolve(obj.originalDir)
  const previousDir = typeof obj.previousDir === 'string' ? resolve(obj.previousDir) : null

  if (!samePath(originalDir, root)) return null
  if (!isAllowedManagedDir(root, activeDir)) return null
  if (previousDir !== null && !isAllowedManagedDir(root, previousDir)) return null

  let lastFailure: LibraryFailureRecord | undefined
  if (obj.lastFailure && typeof obj.lastFailure === 'object') {
    const fail = obj.lastFailure as Record<string, unknown>
    if (typeof fail.at === 'string' && typeof fail.failedDir === 'string' && typeof fail.reason === 'string') {
      lastFailure = {
        at: fail.at,
        failedDir: resolve(fail.failedDir),
        failedLibraryId: typeof fail.failedLibraryId === 'string' ? fail.failedLibraryId : undefined,
        reason: fail.reason,
      }
    }
  }

  return {
    version: 1,
    activeDir,
    previousDir,
    originalDir,
    status: obj.status,
    activeLibraryId: typeof obj.activeLibraryId === 'string' && isValidLibraryId(obj.activeLibraryId)
      ? obj.activeLibraryId : undefined,
    switchedAt: typeof obj.switchedAt === 'string' ? obj.switchedAt : undefined,
    pendingAttempts: typeof obj.pendingAttempts === 'number' && Number.isInteger(obj.pendingAttempts) && obj.pendingAttempts >= 0
      ? obj.pendingAttempts : 0,
    lastFailure,
    pendingBrowserSettings: validBrowserSettings(obj.pendingBrowserSettings),
    previousBrowserSettings: validBrowserSettings(obj.previousBrowserSettings),
  }
}

function hasDatabase(dir: string): boolean {
  try {
    return statSync(join(dir, 'studio.sqlite3')).isFile()
  } catch {
    return false
  }
}

function libraryIdFromDir(defaultDir: string, dir: string): string | undefined {
  const root = resolve(defaultDir)
  if (samePath(root, dir)) return undefined
  const rel = relative(restoredLibrariesRoot(root), resolve(dir))
  return isValidLibraryId(rel) ? rel : undefined
}

export function rollbackPendingSwitch(defaultDir: string, reason: string): LibrarySwitchState | null {
  const root = resolve(defaultDir)
  const state = readSwitchState(root)
  if (!state) return null
  if (state.status !== 'pending') return state
  const target = state.previousDir && isAllowedManagedDir(root, state.previousDir) && existsSync(state.previousDir)
    ? state.previousDir
    : root
  const next: LibrarySwitchState = {
    version: 1,
    activeDir: target,
    previousDir: null,
    originalDir: root,
    status: 'rolled_back',
    activeLibraryId: libraryIdFromDir(root, target),
    switchedAt: new Date().toISOString(),
    pendingAttempts: 0,
    lastFailure: {
      at: new Date().toISOString(),
      failedDir: state.activeDir,
      failedLibraryId: state.activeLibraryId,
      reason: sanitizeBootReason(reason),
    },
    pendingBrowserSettings: null,
    previousBrowserSettings: state.previousBrowserSettings ?? null,
  }
  writeAtomicJson(stateFilePath(root), next)
  return next
}

export function stageSwitch(
  defaultDir: string,
  options: {
    targetDir: string
    libraryId: string
    currentDir: string
    pendingBrowserSettings?: BrowserSettingsSnapshot | null
    previousBrowserSettings?: BrowserSettingsSnapshot | null
  },
): LibrarySwitchState {
  const root = resolve(defaultDir)
  const target = resolve(options.targetDir)
  const current = resolve(options.currentDir)
  if (!isValidLibraryId(options.libraryId)) {
    throw new Error('目标资料库标识无效。')
  }
  const expectedTarget = join(restoredLibrariesRoot(root), options.libraryId)
  if (!samePath(target, expectedTarget)) {
    throw new Error('目标资料库不在受控隔离目录内。')
  }
  if (!hasDatabase(target)) {
    throw new Error('目标资料库缺少完整数据库文件，无法切换。')
  }
  const previous = isAllowedManagedDir(root, current) ? current : root
  const state: LibrarySwitchState = {
    version: 1,
    activeDir: target,
    previousDir: samePath(previous, target) ? root : previous,
    originalDir: root,
    status: 'pending',
    activeLibraryId: options.libraryId,
    switchedAt: new Date().toISOString(),
    pendingAttempts: 0,
    pendingBrowserSettings: options.pendingBrowserSettings ?? null,
    previousBrowserSettings: options.previousBrowserSettings ?? null,
  }
  writeAtomicJson(stateFilePath(root), state)
  return state
}

export function stageRollback(
  defaultDir: string,
  options?: { toOriginal?: boolean; restorePreviousBrowserSettings?: boolean },
): LibrarySwitchState {
  const root = resolve(defaultDir)
  const current = readSwitchState(root)
  const target = options?.toOriginal || !current?.previousDir || !existsSync(current.previousDir)
    ? root
    : current.previousDir
  const next: LibrarySwitchState = {
    version: 1,
    activeDir: target,
    previousDir: null,
    originalDir: root,
    status: 'stable',
    activeLibraryId: libraryIdFromDir(root, target),
    switchedAt: new Date().toISOString(),
    pendingAttempts: 0,
    pendingBrowserSettings: options?.restorePreviousBrowserSettings ? (current?.previousBrowserSettings ?? null) : null,
    previousBrowserSettings: null,
  }
  writeAtomicJson(stateFilePath(root), next)
  return next
}

export function acknowledgePendingBrowserSettings(defaultDir: string): void {
  const root = resolve(defaultDir)
  const state = readSwitchState(root)
  if (!state || !state.pendingBrowserSettings) return
  writeAtomicJson(stateFilePath(root), { ...state, pendingBrowserSettings: null })
}

/**
 * Call in server/main.ts BEFORE mkdirSync(dataDir) and new DatabaseSync(...).
 * - When customDir is true (ZHIMO_DATA_DIR is set), explicitDir takes strict precedence
 *   and defaultDir is never read or modified.
 * - When customDir is false, resolves the active library from defaultDir/.zhimo-library-state.json
 *   and automatically rolls back if a pending switch crashed or lost its database.
 * - Call confirmHealthy() immediately after app.listen() succeeds.
 * - Call failBoot(error) inside startup catch before rethrowing.
 */
export function resolveBootstrap(options: BootstrapOptions): BootstrapResult {
  const defaultDir = resolve(options.defaultDir)
  if (options.customDir) {
    const dataDir = resolve(options.explicitDir || process.env.ZHIMO_DATA_DIR || defaultDir)
    return {
      dataDir,
      defaultDir,
      customDir: true,
      activeLibraryId: undefined,
      rolledBack: false,
      confirmHealthy() { /* Custom ZHIMO_DATA_DIR never alters default user library pointer. */ },
      failBoot() { return false },
    }
  }

  const state = readSwitchState(defaultDir)
  if (!state) {
    return {
      dataDir: defaultDir,
      defaultDir,
      customDir: false,
      activeLibraryId: undefined,
      rolledBack: false,
      confirmHealthy() { /* Already on default library. */ },
      failBoot() { return false },
    }
  }

  if (state.status === 'pending') {
    const attempts = state.pendingAttempts ?? 0
    if (attempts >= 1 || !hasDatabase(state.activeDir)) {
      const reason = !hasDatabase(state.activeDir)
        ? '新资料库缺少数据库文件，已自动回退到原资料库。'
        : '新资料库上次启动未通过健康检查，已自动回退到原资料库。'
      const rolled = rollbackPendingSwitch(defaultDir, reason)
      return {
        dataDir: rolled?.activeDir ?? defaultDir,
        defaultDir,
        customDir: false,
        activeLibraryId: rolled?.activeLibraryId,
        rolledBack: true,
        confirmHealthy() { /* Already rolled back. */ },
        failBoot() { return false },
      }
    }

    // Record trial boot attempt BEFORE opening DB so a hard crash/SIGKILL triggers auto-rollback next boot.
    writeAtomicJson(stateFilePath(defaultDir), {
      ...state,
      pendingAttempts: attempts + 1,
    })

    let settled = false
    return {
      dataDir: state.activeDir,
      defaultDir,
      customDir: false,
      activeLibraryId: state.activeLibraryId,
      rolledBack: false,
      confirmHealthy() {
        if (settled) return
        settled = true
        const latest = readSwitchState(defaultDir)
        if (latest && latest.status === 'pending' && samePath(latest.activeDir, state.activeDir)) {
          writeAtomicJson(stateFilePath(defaultDir), {
            ...latest,
            status: 'stable',
            pendingAttempts: 0,
            lastFailure: undefined,
          })
        }
      },
      failBoot(error: unknown) {
        if (settled) return false
        settled = true
        rollbackPendingSwitch(defaultDir, sanitizeBootReason(error))
        return true
      },
    }
  }

  if (!samePath(state.activeDir, defaultDir) && !hasDatabase(state.activeDir)) {
    const next: LibrarySwitchState = {
      version: 1,
      activeDir: defaultDir,
      previousDir: null,
      originalDir: defaultDir,
      status: 'rolled_back',
      activeLibraryId: undefined,
      switchedAt: new Date().toISOString(),
      pendingAttempts: 0,
      lastFailure: {
        at: new Date().toISOString(),
        failedDir: state.activeDir,
        failedLibraryId: state.activeLibraryId,
        reason: '当前切换的资料库目录缺失或不可用，已自动回到原资料库。',
      },
      pendingBrowserSettings: null,
      previousBrowserSettings: state.previousBrowserSettings ?? null,
    }
    writeAtomicJson(stateFilePath(defaultDir), next)
    return {
      dataDir: defaultDir,
      defaultDir,
      customDir: false,
      activeLibraryId: undefined,
      rolledBack: true,
      confirmHealthy() {},
      failBoot() { return false },
    }
  }

  return {
    dataDir: state.activeDir,
    defaultDir,
    customDir: false,
    activeLibraryId: state.activeLibraryId,
    rolledBack: state.status === 'rolled_back',
    confirmHealthy() {},
    failBoot() { return false },
  }
}
