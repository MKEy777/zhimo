import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { BrowserSettingsSnapshot } from '../../shared/backup.js'
import { browserSettingsSchema, writeReadingPreferences } from '../system/reading-preferences.js'

export const STATE_FILENAME = '.zhimo-library-state.json'
const ROOT_ID_FILENAME = '.zhimo-library-root.json'
export const RESTORED_DIRNAME = 'restored-libraries'
export const STAGING_DIRNAME = 'backup-staging'
export const LIBRARY_META_FILENAME = '.zhimo-restored-meta.json'
export const BROWSER_SETTINGS_FILENAME = 'browser-settings.json'

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export interface LibraryFailureRecord {
  at: string
  failedDir: string
  failedLibraryId?: string
  reason: string
}

export interface LibrarySwitchState {
  version: 1 | 2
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
  confirmHealthy(db?: DatabaseSync): void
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
  return SAFE_ID_PATTERN.test(id) && !RESERVED_WINDOWS_NAME.test(id)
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

export function ensureManagedChildDir(parent: string, dir: string): void {
  if (!samePath(dirname(dir), parent)) throw new Error('目标目录不在受控范围内。')
  mkdirSync(parent, { recursive: true })
  try {
    mkdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!lstatSync(dir).isDirectory()) throw new Error('受控目录不可用。')
}

export function getOrCreateLibraryRootId(defaultDir: string): string {
  const file = join(defaultDir, ROOT_ID_FILENAME)
  if (existsSync(file)) {
    if (!lstatSync(file).isFile()) throw new Error('资料根目录标识无效。')
    const { id } = JSON.parse(readFileSync(file, 'utf8')) as { id?: string }
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error('资料根目录标识无效。')
    }
    return id
  }
  const id = randomUUID()
  writeAtomicJson(file, { id })
  return id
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
  if (raw && /[\u4e00-\u9fff]/u.test(raw) && !/[\\/\r\n]/.test(raw) && raw.length <= 160) {
    return raw
  }
  return '新资料库启动健康检查失败，已自动回退到原资料库。'
}

function validBrowserSettings(value: unknown): BrowserSettingsSnapshot | null | undefined {
  if (value === null) return null
  const result = browserSettingsSchema.safeParse(value)
  return result.success ? result.data : undefined
}

function readManagedPointer(root: string, value: unknown, formerRoot?: string): string | null {
  if (typeof value !== 'string') return null
  if (formerRoot) {
    if (!isAbsolute(value) || !isAllowedManagedDir(formerRoot, value)) return null
    return resolve(root, relative(formerRoot, value))
  }
  if (value === '.') return root
  const [folder, id, ...extra] = value.split('/')
  if (folder !== RESTORED_DIRNAME || !id || extra.length || !isValidLibraryId(id)) return null
  return join(root, folder, id)
}

function writeSwitchState(root: string, state: LibrarySwitchState): void {
  const pointer = (dir: string) => relative(root, dir).replaceAll('\\', '/') || '.'
  writeAtomicJson(stateFilePath(root), {
    ...state,
    version: 2,
    originalDir: '.',
    activeDir: pointer(state.activeDir),
    previousDir: state.previousDir ? pointer(state.previousDir) : null,
    lastFailure: state.lastFailure && { ...state.lastFailure, failedDir: pointer(state.lastFailure.failedDir) },
  })
}

export function readSwitchState(defaultDir: string): LibrarySwitchState | null {
  const root = resolve(defaultDir)
  const file = stateFilePath(root)
  if (!existsSync(file)) return null
  let parsed: unknown
  try {
    if (!lstatSync(file).isFile()) return null
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Record<string, unknown>
  if (typeof obj.version === 'number' && obj.version > 2) {
    throw new Error('资料库切换记录由更新版本的知墨创建，请使用支持该版本的知墨打开。')
  }
  if (obj.version !== 1 && obj.version !== 2) return null
  if (typeof obj.activeDir !== 'string' || typeof obj.originalDir !== 'string') return null
  if (obj.status !== 'stable' && obj.status !== 'pending' && obj.status !== 'rolled_back') return null

  if (obj.version === 1 ? !isAbsolute(obj.originalDir) : obj.originalDir !== '.') return null
  const formerRoot = obj.version === 1 ? obj.originalDir : undefined
  const activeDir = readManagedPointer(root, obj.activeDir, formerRoot)
  const previousDir = readManagedPointer(root, obj.previousDir, formerRoot)
  if (!activeDir || (obj.previousDir != null && !previousDir)) return null

  let lastFailure: LibraryFailureRecord | undefined
  if (obj.lastFailure && typeof obj.lastFailure === 'object') {
    const fail = obj.lastFailure as Record<string, unknown>
    const failedDir = readManagedPointer(root, fail.failedDir, formerRoot)
    if (typeof fail.at === 'string' && failedDir && typeof fail.reason === 'string') {
      lastFailure = {
        at: fail.at,
        failedDir,
        failedLibraryId: libraryIdFromDir(root, failedDir),
        reason: sanitizeBootReason(fail.reason),
      }
    }
  }

  return {
    version: obj.version,
    activeDir,
    previousDir,
    originalDir: root,
    status: obj.status,
    activeLibraryId: libraryIdFromDir(root, activeDir),
    switchedAt: typeof obj.switchedAt === 'string' ? obj.switchedAt : undefined,
    pendingAttempts: typeof obj.pendingAttempts === 'number' && Number.isInteger(obj.pendingAttempts) && obj.pendingAttempts >= 0
      ? obj.pendingAttempts : 0,
    lastFailure,
    pendingBrowserSettings: validBrowserSettings(obj.pendingBrowserSettings),
    previousBrowserSettings: validBrowserSettings(obj.previousBrowserSettings),
  }
}

export function hasManagedDatabase(root: string, dir: string): boolean {
  try {
    return isAllowedManagedDir(root, dir) &&
      (samePath(root, dir) || (lstatSync(restoredLibrariesRoot(root)).isDirectory() && lstatSync(dir).isDirectory())) &&
      lstatSync(join(dir, 'studio.sqlite3')).isFile()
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
  const target = state.previousDir && hasManagedDatabase(root, state.previousDir)
    ? state.previousDir
    : root
  const next: LibrarySwitchState = {
    version: 2,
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
  writeSwitchState(root, next)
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
  readSwitchState(root) // Refuse to replace a pointer written by a future version.
  const target = resolve(options.targetDir)
  const current = resolve(options.currentDir)
  if (!isValidLibraryId(options.libraryId)) {
    throw new Error('目标资料库标识无效。')
  }
  const expectedTarget = join(restoredLibrariesRoot(root), options.libraryId)
  if (!samePath(target, expectedTarget)) {
    throw new Error('目标资料库不在受控隔离目录内。')
  }
  if (!hasManagedDatabase(root, target)) {
    throw new Error('目标资料库缺少完整数据库文件，无法切换。')
  }
  const previous = isAllowedManagedDir(root, current) ? current : root
  const state: LibrarySwitchState = {
    version: 2,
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
  writeSwitchState(root, state)
  return state
}

export function stageRollback(
  defaultDir: string,
  options?: { toOriginal?: boolean; restorePreviousBrowserSettings?: boolean },
): LibrarySwitchState {
  const root = resolve(defaultDir)
  const current = readSwitchState(root)
  const target = options?.toOriginal || !current?.previousDir || !hasManagedDatabase(root, current.previousDir)
    ? root
    : current.previousDir
  const next: LibrarySwitchState = {
    version: 2,
    activeDir: target,
    previousDir: null,
    originalDir: root,
    status: 'stable',
    activeLibraryId: libraryIdFromDir(root, target),
    switchedAt: new Date().toISOString(),
    pendingAttempts: 0,
    pendingBrowserSettings: options?.restorePreviousBrowserSettings && current?.previousDir &&
      samePath(target, current.previousDir) ? (current.previousBrowserSettings ?? null) : null,
    previousBrowserSettings: null,
  }
  writeSwitchState(root, next)
  return next
}

export function acknowledgePendingBrowserSettings(defaultDir: string, dataDir: string): void {
  const root = resolve(defaultDir)
  const state = readSwitchState(root)
  if (!state || state.status === 'pending' || !samePath(state.activeDir, dataDir) || !state.pendingBrowserSettings) return
  writeSwitchState(root, { ...state, pendingBrowserSettings: null })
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
    const hasDatabase = hasManagedDatabase(defaultDir, state.activeDir)
    if (attempts >= 1 || !hasDatabase) {
      const reason = !hasDatabase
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
    writeSwitchState(defaultDir, {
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
      confirmHealthy(db) {
        if (settled) return
        const latest = readSwitchState(defaultDir)
        if (latest && latest.status === 'pending' && samePath(latest.activeDir, state.activeDir)) {
          if (db && latest.pendingBrowserSettings) writeReadingPreferences(db, latest.pendingBrowserSettings)
          writeSwitchState(defaultDir, {
            ...latest,
            status: 'stable',
            pendingAttempts: 0,
            lastFailure: undefined,
            pendingBrowserSettings: db ? null : latest.pendingBrowserSettings,
          })
        }
        settled = true
      },
      failBoot(error: unknown) {
        if (settled) return false
        settled = true
        rollbackPendingSwitch(defaultDir, sanitizeBootReason(error))
        return true
      },
    }
  }

  if (!samePath(state.activeDir, defaultDir) && !hasManagedDatabase(defaultDir, state.activeDir)) {
    const next: LibrarySwitchState = {
      version: 2,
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
    writeSwitchState(defaultDir, next)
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
    confirmHealthy(db) {
      const latest = readSwitchState(defaultDir)
      if (!latest || latest.status === 'pending' || !samePath(latest.activeDir, state.activeDir)) return
      if (db && latest.pendingBrowserSettings) writeReadingPreferences(db, latest.pendingBrowserSettings)
      if (latest.version === 1 || (db && latest.pendingBrowserSettings)) {
        writeSwitchState(defaultDir, { ...latest, pendingBrowserSettings: db ? null : latest.pendingBrowserSettings })
      }
    },
    failBoot() { return false },
  }
}
