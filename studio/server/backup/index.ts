import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  BACKUP_FILE_EXTENSION,
  type BackupJobStatus,
  type BackupOverview,
  type BrowserSettingsSnapshot,
  type RestoreCommitResult,
  type RestorePreflightResult,
  type RestoredLibrarySummary,
  type SwitchLibraryResult,
} from '../../shared/backup.js'
import { AgentProblem } from '../agent/problem.js'
import { browserSettingsSchema, readReadingPreferences } from '../system/reading-preferences.js'
import {
  DEFAULT_ARCHIVE_LIMITS,
  defaultDiskSpace,
  extractAndVerifyArchive,
  writeArchive,
  type ArchiveLimits,
  type DiskSpaceProvider,
} from './archive.js'
import {
  acknowledgePendingBrowserSettings,
  BROWSER_SETTINGS_FILENAME,
  ensureManagedChildDir,
  hasManagedDatabase,
  isValidLibraryId,
  LIBRARY_META_FILENAME,
  readSwitchState,
  restoredLibrariesRoot,
  samePath,
  stageRollback,
  stageSwitch,
  STAGING_DIRNAME,
  writeAtomicJson,
} from './bootstrap.js'
import { scheduleRestart } from './restart.js'
import { createCleanSnapshot, inspectLibrarySummary } from './snapshot.js'
import { verifyAndPrepareRestoredDir } from './verify.js'

export interface BackupOptions {
  db: DatabaseSync
  dataDir: string
  defaultDir: string
  customDir: boolean
  busy: () => boolean
  appVersion?: string
  instanceId?: string
  bootId?: string
  /** Optional overrides for deterministic testing (not required in production). */
  getAvailableSpace?: DiskSpaceProvider
  limits?: Partial<ArchiveLimits>
  onScheduleRestart?: (info: { defaultDir: string; customDir: boolean; host: string; port: number }) => void
}

export interface BackupHandle {
  isMaintenance(): boolean
}

const INCLUDED_CATEGORIES = [
  '已发布读本、内置示例状态与旧书库副本（legacy.json）',
  '导入原稿文件、章节引文、词义概念与扫描识别结果',
  '阅读进度、本地段落改写与撤销依据',
  '划线、批注、独立笔记、标签、私密状态与回收站',
  '读者可见的会话历史、Agent 偏好与可恢复任务检查点',
  'Codex 会话、账号指纹和不超过 2000 字的项目偏好',
  '可选的浏览器阅读偏好（字号、主题与最近书组）',
]

const EXCLUDED_CATEGORIES = [
  'API 密钥、Windows DPAPI 密文与模型/OCR 连接配置',
  '临时网络回复（research_reply）与鉴权头',
  '可再生的全文检索索引、QMD 索引、运行日志与临时目录',
  'Codex 登录令牌、原生线程库和整个项目目录',
]

const RECONFIGURE_MODEL_NOTICE = '恢复完成后需要重新配置模型服务和 API 密钥；进行中的研究或 OCR 任务将以暂停状态载入，不会自动发起网络请求。恢复后在本机重新登录 Codex；账号不同则历史保留、桌面线程不沿用。'

const createBackupInput = z.object({
  browserSettings: browserSettingsSchema.optional(),
  includeBrowserSettings: z.boolean().optional(),
}).strict().optional()

const restoreCommitInput = z.object({
  preflightId: z.string().uuid(),
  archiveSha256: z.string().regex(/^[0-9a-f]{64}$/),
  confirm: z.literal(true),
}).strict()

const switchInput = z.object({
  libraryId: z.string().min(1).max(96),
  confirm: z.literal(true),
  applyBrowserSettings: z.boolean().optional(),
  currentBrowserSettings: browserSettingsSchema.optional(),
  restart: z.boolean().optional(),
}).strict()

const rollbackInput = z.object({
  confirm: z.literal(true),
  toOriginal: z.boolean().optional(),
  restorePreviousBrowserSettings: z.boolean().optional(),
  restart: z.boolean().optional(),
}).strict()

interface BackupJobRecord {
  status: BackupJobStatus
  archivePath?: string
  workDir: string
  controller?: AbortController
}

interface PreflightRecord {
  preflightId: string
  archivePath: string
  archiveSha256: string
  result: RestorePreflightResult
  createdAt: number
}

interface RestoredMetaFile {
  id: string
  createdAt: string
  archiveSha256: string
  groups: number
  annotations: number
  hasBrowserSettings: boolean
}

function formatTimestampForFile(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function readBrowserSettingsFile(dir: string): BrowserSettingsSnapshot | null {
  const file = join(dir, BROWSER_SETTINGS_FILENAME)
  try {
    if (!lstatSync(file).isFile()) return null
    const parsed = browserSettingsSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function listRestoredLibraries(managedRoot: string, currentDir: string): Promise<RestoredLibrarySummary[]> {
  const root = restoredLibrariesRoot(managedRoot)
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return []
  const items: RestoredLibrarySummary[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isValidLibraryId(entry.name)) continue
    const dir = join(root, entry.name)
    if (!hasManagedDatabase(managedRoot, dir)) continue
    let meta: RestoredMetaFile | null = null
    try {
      const file = join(dir, LIBRARY_META_FILENAME)
      if (lstatSync(file).isFile()) meta = JSON.parse(await readFile(file, 'utf8')) as RestoredMetaFile
    } catch { /* fallback to basic stat */ }
    const info = await stat(dir).catch(() => null)
    items.push({
      id: entry.name,
      createdAt: meta?.createdAt || info?.mtime.toISOString() || new Date().toISOString(),
      archiveSha256: meta?.archiveSha256 || '',
      groups: meta?.groups ?? 0,
      annotations: meta?.annotations ?? 0,
      active: samePath(dir, currentDir),
      hasBrowserSettings: Boolean(meta?.hasBrowserSettings || existsSync(join(dir, BROWSER_SETTINGS_FILENAME))),
    })
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

function serverHostPort(app: FastifyInstance): { host: string; port: number } {
  const addr = app.server?.address()
  if (addr && typeof addr === 'object') {
    return { host: addr.address === '::' ? '127.0.0.1' : addr.address, port: addr.port }
  }
  return { host: '127.0.0.1', port: Number(process.env.ZHIMO_PORT || 18769) }
}

function decodeFileNameHeader(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string' || !raw.trim()) return `backup${BACKUP_FILE_EXTENSION}`
  try {
    const decoded = decodeURIComponent(raw).trim()
    if (!decoded || decoded.length > 260 || /[\/\\\x00-\x1f]/.test(decoded)) return `backup${BACKUP_FILE_EXTENSION}`
    return decoded
  } catch {
    return `backup${BACKUP_FILE_EXTENSION}`
  }
}

export async function registerBackup(app: FastifyInstance, options: BackupOptions): Promise<BackupHandle> {
  const { db, customDir, busy } = options
  const dataDir = resolve(options.dataDir)
  const defaultDir = resolve(options.defaultDir)
  // Custom ZHIMO_DATA_DIR never reads or writes defaultDir!
  const managedRoot = customDir ? dataDir : defaultDir
  const stagingRoot = join(managedRoot, STAGING_DIRNAME)
  const getSpace = options.getAvailableSpace ?? defaultDiskSpace
  const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits }
  const restartFrom = options.instanceId && options.bootId
    ? { instanceId: options.instanceId, bootId: options.bootId }
    : undefined

  let maintenance = false
  let activeBackupId: string | undefined
  let activePreflightCount = 0
  const jobs = new Map<string, BackupJobRecord>()
  const preflights = new Map<string, PreflightRecord>()

  function restartAfterResponse(reply: { raw: NodeJS.EventEmitter }) {
    const { host, port } = serverHostPort(app)
    maintenance = true
    // close occurs after finish on success and also covers a disconnected browser.
    reply.raw.once('close', () => {
      if (options.onScheduleRestart) {
        options.onScheduleRestart({ defaultDir, customDir, host, port })
        maintenance = false
      } else if (restartFrom) {
        scheduleRestart({ app, defaultDir, customDir, host, port, ...restartFrom })
      }
    })
  }

  // Root maintenance guard: blocks all mutating API calls while allowing reads & read-only search.
  app.addHook('onRequest', async (request, reply) => {
    if (!maintenance) return
    const method = request.method.toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    const pathname = request.url.split('?', 1)[0]
    if (pathname === '/api/backups' || pathname.startsWith('/api/backups/') || pathname === '/api/quit') return
    if (method === 'POST' && (
      /^\/api\/groups\/[^/]+\/search$/.test(pathname) ||
      /^\/api\/groups\/[^/]+\/annotations\/export$/.test(pathname)
    )) return
    return reply.code(409).send({ error: '正在执行备份维护，当前仅可阅读与查阅；请稍候完成后再修改数据。' })
  })

  app.addHook('onClose', async () => {
    for (const record of jobs.values()) {
      record.controller?.abort()
    }
    maintenance = false
    for (const record of jobs.values()) {
      await rm(record.workDir, { recursive: true, force: true }).catch(() => undefined)
    }
    for (const preflight of preflights.values()) {
      await rm(preflight.archivePath, { force: true }).catch(() => undefined)
    }
    jobs.clear()
    preflights.clear()
  })

  await app.register(async function backupPlugin(plugin) {
    plugin.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload))
    plugin.setErrorHandler((error, _request, reply) => {
      if (error instanceof AgentProblem) {
        return reply.code(error.status).send({ error: error.message })
      }
      const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500
      return reply.code(status >= 400 && status < 500 ? status : 500).send({
        error: '备份或恢复操作失败，原资料库保持完好，请重试。',
      })
    })

    plugin.get('/api/backups/overview', async (): Promise<BackupOverview> => {
      const { stats, activeTasks } = inspectLibrarySummary(db, dataDir)
      const recordedState = customDir ? null : readSwitchState(defaultDir)
      const state = recordedState && samePath(recordedState.activeDir, dataDir) ? recordedState : null
      const switchedFromOriginal = !customDir && !samePath(dataDir, defaultDir)
      const canSwitch = !customDir
      const canRollback = !customDir && (switchedFromOriginal || Boolean(state?.previousDir && !samePath(state.previousDir, dataDir)))
      const availableDiskBytes = await getSpace(managedRoot)
      const restoredLibraries = await listRestoredLibraries(managedRoot, dataDir)
      const savedBrowserSettings = readBrowserSettingsFile(dataDir)

      return {
        busy: busy() || activeTasks.length > 0,
        maintenance,
        customDir,
        canSwitch,
        canRollback,
        switchedFromOriginal,
        activeLibraryId: state?.activeLibraryId,
        switchedAt: state?.switchedAt,
        lastFailure: state?.lastFailure ? {
          at: state.lastFailure.at,
          reason: state.lastFailure.reason,
          failedLibraryId: state.lastFailure.failedLibraryId,
        } : undefined,
        pendingBrowserSettings: state?.pendingBrowserSettings ?? null,
        savedBrowserSettings,
        previousBrowserSettings: state?.previousBrowserSettings ?? null,
        availableDiskBytes,
        stats,
        activeTasks,
        includedCategories: INCLUDED_CATEGORIES,
        excludedCategories: EXCLUDED_CATEGORIES,
        restoredLibraries,
      }
    })

    plugin.post('/api/backups', async (request, reply) => {
      const parsed = createBackupInput.safeParse(request.body ?? undefined)
      if (!parsed.success) throw new AgentProblem(422, '请检查备份参数和阅读偏好格式。')
      if (maintenance || activeBackupId) {
        throw new AgentProblem(409, '已有备份或维护操作正在进行，请等待完成或先取消。')
      }
      if (busy()) {
        throw new AgentProblem(409, '当前有正在执行的研究任务或 Agent 对话，请等待完成或手动暂停后再创建备份。')
      }

      const id = randomUUID()
      const workDir = join(stagingRoot, 'job-' + id)
      const fileName = `zhimo-backup-${formatTimestampForFile()}${BACKUP_FILE_EXTENSION}`
      const archivePath = join(workDir, fileName)
      const controller = new AbortController()
      const record: BackupJobRecord = {
        workDir,
        controller,
        status: {
          id,
          state: 'running',
          phase: 'prepare',
          progress: 5,
          detail: '正在进入短时维护状态并准备快照…',
          fileName,
          createdAt: new Date().toISOString(),
        },
      }

      jobs.set(id, record)
      activeBackupId = id
      maintenance = true

      const run = async () => {
        const snapshotDir = join(workDir, 'snapshot')
        let ownsWorkDir = false
        try {
          ensureManagedChildDir(managedRoot, stagingRoot)
          await mkdir(workDir)
          ownsWorkDir = true
          await mkdir(snapshotDir, { recursive: true })
          record.status.phase = 'snapshot'
          const snapshot = await createCleanSnapshot(db, dataDir, snapshotDir, {
            browserSettings: parsed.data?.includeBrowserSettings === false ? undefined
              : parsed.data?.browserSettings ?? (parsed.data?.includeBrowserSettings ? readReadingPreferences(db) ?? undefined : undefined),
            appVersion: options.appVersion,
            signal: controller.signal,
            onProgress(percent, detail) {
              if (record.status.state === 'running') {
                record.status.progress = percent
                record.status.detail = detail
              }
            },
          })

          // Release maintenance as soon as DB + legacy + manuscripts are frozen into snapshotDir!
          maintenance = false

          record.status.phase = 'pack'
          record.status.progress = 50
          record.status.detail = '正在流式封装备份归档并计算校验和…'

          const written = await writeArchive({
            outputPath: archivePath,
            files: snapshot.files,
            manifestBase: snapshot.manifestBase,
            signal: controller.signal,
            getAvailableSpace: getSpace,
            limits,
            onProgress(percent, detail) {
              if (record.status.state === 'running') {
                record.status.progress = percent
                record.status.detail = detail
              }
            },
          })

          await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined)
          record.archivePath = written.outputPath
          record.status = {
            ...record.status,
            state: 'ready',
            phase: 'done',
            progress: 100,
            detail: '完整备份已生成并校验通过，可以下载保存。',
            archiveSize: written.archiveSize,
            archiveSha256: written.archiveSha256,
            manifest: written.manifest,
          }
        } catch (error) {
          if (ownsWorkDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
          if (controller.signal.aborted) {
            record.status = {
              ...record.status,
              state: 'cancelled',
              phase: 'cancelled',
              detail: '备份已取消，临时文件已清理。',
            }
          } else {
            const message = error instanceof AgentProblem ? error.message : '创建备份失败，原资料库不受影响。'
            record.status = {
              ...record.status,
              state: 'failed',
              phase: 'failed',
              detail: message,
              error: message,
            }
          }
        } finally {
          if (activeBackupId === id) {
            activeBackupId = undefined
            maintenance = false
          }
          record.controller = undefined
        }
      }

      void run()
      return reply.code(202).send(record.status)
    })

    plugin.get<{ Params: { id: string } }>('/api/backups/:id', async request => {
      const record = jobs.get(request.params.id)
      if (!record) throw new AgentProblem(404, '找不到该备份任务记录。')
      return record.status
    })

    plugin.post<{ Params: { id: string } }>('/api/backups/:id/cancel', async request => {
      const record = jobs.get(request.params.id)
      if (!record) throw new AgentProblem(404, '找不到该备份任务记录。')
      if (record.status.state === 'running') {
        record.controller?.abort()
        record.status = {
          ...record.status,
          state: 'cancelled',
          phase: 'cancelled',
          detail: '正在取消备份并清理临时文件…',
        }
      }
      return record.status
    })

    plugin.get<{ Params: { id: string } }>('/api/backups/:id/download', async (request, reply) => {
      const record = jobs.get(request.params.id)
      if (!record || record.status.state !== 'ready' || !record.archivePath || !existsSync(record.archivePath)) {
        throw new AgentProblem(404, '备份文件尚未就绪或已被清理。')
      }
      const info = await stat(record.archivePath)
      const fileName = record.status.fileName || `zhimo-backup${BACKUP_FILE_EXTENSION}`
      reply.header('Content-Type', 'application/octet-stream')
      reply.header('Content-Length', String(info.size))
      reply.header('Content-Disposition', `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
      if (record.status.archiveSha256) reply.header('X-Backup-Sha256', record.status.archiveSha256)
      return reply.send(createReadStream(record.archivePath, { highWaterMark: 64 * 1024 }))
    })

    plugin.delete<{ Params: { id: string } }>('/api/backups/:id', async request => {
      const record = jobs.get(request.params.id)
      if (!record) throw new AgentProblem(404, '找不到该备份任务记录。')
      if (record.status.state === 'running') throw new AgentProblem(409, '请先取消进行中的备份任务。')
      jobs.delete(request.params.id)
      await rm(record.workDir, { recursive: true, force: true }).catch(() => undefined)
      return { ok: true }
    })

    plugin.post<{ Body: Readable }>('/api/backups/preflight', async request => {
      if (!request.body || typeof (request.body as Readable).pipe !== 'function') {
        throw new AgentProblem(415, '请以二进制流上传 .zmbak 备份文件。')
      }
      if (activePreflightCount >= 2) {
        throw new AgentProblem(409, '已有备份预检正在进行，请稍候。')
      }

      const preflightId = randomUUID()
      const fileName = decodeFileNameHeader(request.headers['x-file-name'])
      const archivePath = join(stagingRoot, `preflight-${preflightId}${BACKUP_FILE_EXTENSION}`)
      const inspectDir = join(stagingRoot, `inspect-${preflightId}`)
      const controller = new AbortController()
      request.raw.once('aborted', () => controller.abort())
      activePreflightCount++

      let safeStaging = false
      let ownsInspectDir = false
      try {
        ensureManagedChildDir(managedRoot, stagingRoot)
        safeStaging = true
        const availableBefore = await getSpace(stagingRoot)
        if (availableBefore !== undefined && availableBefore < limits.diskHeadroomBytes) {
          throw new AgentProblem(507, '磁盘可用空间不足，无法接收并预检备份文件。')
        }

        let uploadedBytes = 0
        await pipeline(
          request.body,
          async function* (chunks) {
            for await (const raw of chunks) {
              controller.signal.throwIfAborted()
              const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
              uploadedBytes += buf.length
              if (uploadedBytes > limits.maxTotalBytes) {
                throw new AgentProblem(413, '上传的备份文件体积超出系统上限。')
              }
              if (availableBefore !== undefined && uploadedBytes + limits.diskHeadroomBytes > availableBefore) {
                throw new AgentProblem(507, '磁盘可用空间不足，无法保存上传的备份文件。')
              }
              yield buf
            }
          },
          createWriteStream(archivePath, { flags: 'wx' }),
        )
        if (uploadedBytes === 0) {
          throw new AgentProblem(422, '上传的备份文件为空。')
        }

        await mkdir(inspectDir)
        ownsInspectDir = true
        const extracted = await extractAndVerifyArchive(archivePath, {
          targetDir: inspectDir,
          signal: controller.signal,
          limits,
          getAvailableSpace: getSpace,
        })
        const verified = await verifyAndPrepareRestoredDir(inspectDir, { db, dataDir })

        const requiredDiskBytes = extracted.manifest.entries.reduce((sum, entry) => sum + entry.size, 0) + limits.diskHeadroomBytes
        const availableDiskBytes = await getSpace(managedRoot)
        if (availableDiskBytes !== undefined && availableDiskBytes < requiredDiskBytes) {
          throw new AgentProblem(507, '目标磁盘剩余空间不足，无法恢复该备份。')
        }

        const result: RestorePreflightResult = {
          preflightId,
          archiveSha256: extracted.archiveSha256,
          archiveSize: extracted.archiveSize,
          fileName,
          manifest: extracted.manifest,
          verified: true,
          warnings: verified.warnings,
          unlocatableAnnotations: verified.unlocatableAnnotations,
          unappliedEdits: verified.unappliedEdits,
          invalidPositions: verified.invalidPositions,
          pausedOnRestore: verified.pausedOnRestore,
          diff: verified.diff,
          availableDiskBytes,
          requiredDiskBytes,
          canSwitch: !customDir,
          customDir,
          reconfigureModelNotice: RECONFIGURE_MODEL_NOTICE,
          browserSettings: verified.browserSettings,
        }

        // Keep only the verified staged archive bound to preflightId + archiveSha256
        preflights.set(preflightId, {
          preflightId,
          archivePath,
          archiveSha256: extracted.archiveSha256,
          result,
          createdAt: Date.now(),
        })
        return result
      } catch (error) {
        if (safeStaging) await rm(archivePath, { force: true }).catch(() => undefined)
        throw error
      } finally {
        activePreflightCount--
        if (ownsInspectDir) await rm(inspectDir, { recursive: true, force: true }).catch(() => undefined)
      }
    })

    plugin.get<{ Params: { id: string } }>('/api/backups/preflights/:id', async request => {
      const record = preflights.get(request.params.id)
      if (!record) throw new AgentProblem(404, '找不到对应的预检结果，请重新选择备份文件检查。')
      return record.result
    })

    plugin.post<{ Params: { id: string } }>('/api/backups/preflights/:id/cancel', async request => {
      const record = preflights.get(request.params.id)
      if (!record) return { ok: true }
      preflights.delete(request.params.id)
      await rm(record.archivePath, { force: true }).catch(() => undefined)
      return { ok: true }
    })

    plugin.post('/api/backups/restore', async request => {
      const parsed = restoreCommitInput.safeParse(request.body)
      if (!parsed.success) {
        throw new AgentProblem(422, '必须先通过备份预检并明确确认后，才允许恢复到新资料库目录。')
      }
      if (maintenance || activeBackupId) {
        throw new AgentProblem(409, '当前正在执行其他备份维护，请稍候重试。')
      }
      if (busy()) {
        throw new AgentProblem(409, '当前有活跃的研究或 Agent 任务，请先等待或暂停后再执行恢复。')
      }

      const record = preflights.get(parsed.data.preflightId)
      if (!record || !existsSync(record.archivePath)) {
        throw new AgentProblem(404, '预检记录已过期或已清理，请重新检查备份文件。')
      }
      if (record.archiveSha256 !== parsed.data.archiveSha256) {
        throw new AgentProblem(409, '备份文件指纹与预检结果不匹配，已拒绝恢复。')
      }

      const libraryId = `lib-${formatTimestampForFile()}-${randomUUID().slice(0, 8)}`
      const targetRoot = restoredLibrariesRoot(managedRoot)
      const targetDir = join(targetRoot, libraryId)
      const workDir = join(stagingRoot, `restore-${randomUUID()}`)
      if (existsSync(targetDir)) {
        throw new AgentProblem(409, '目标隔离目录已存在，请重试。')
      }

      maintenance = true
      let ownsWorkDir = false
      try {
        ensureManagedChildDir(managedRoot, targetRoot)
        ensureManagedChildDir(managedRoot, stagingRoot)
        await mkdir(workDir)
        ownsWorkDir = true
        const extracted = await extractAndVerifyArchive(record.archivePath, {
          targetDir: workDir,
          limits,
          getAvailableSpace: getSpace,
        })
        if (extracted.archiveSha256 !== parsed.data.archiveSha256) {
          throw new AgentProblem(409, '备份文件内容在恢复期间发生变化，已取消并清理。')
        }
        const verified = await verifyAndPrepareRestoredDir(workDir, { db, dataDir })

        const meta: RestoredMetaFile = {
          id: libraryId,
          createdAt: new Date().toISOString(),
          archiveSha256: extracted.archiveSha256,
          groups: extracted.manifest.stats.groups,
          annotations: extracted.manifest.stats.annotations,
          hasBrowserSettings: Boolean(verified.browserSettings),
        }
        writeAtomicJson(join(workDir, LIBRARY_META_FILENAME), meta)
        // Windows can briefly retain handles on freshly verified SQLite files.
        // Keep the atomic rename and never replace a pre-existing library.
        for (let attempt = 0; ; attempt++) {
          try {
            await rename(workDir, targetDir)
            break
          } catch (error) {
            if (attempt >= 6 || process.platform !== 'win32' || existsSync(targetDir) ||
              !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
            await delay(50 * 2 ** attempt)
          }
        }

        // Clean up staged preflight upload now that isolated restored dir is committed
        preflights.delete(record.preflightId)
        await rm(record.archivePath, { force: true }).catch(() => undefined)

        const response: RestoreCommitResult = {
          libraryId,
          archiveSha256: extracted.archiveSha256,
          canSwitch: !customDir,
          customDir,
          customDirHint: customDir
            ? '当前通过环境变量 ZHIMO_DATA_DIR 指定了固定目录；已将备份恢复到独立的隔离目录，未改动默认用户目录。如需使用该恢复库，请调整 ZHIMO_DATA_DIR 后重启。'
            : undefined,
          manifest: extracted.manifest,
          warnings: verified.warnings,
          unlocatableAnnotations: verified.unlocatableAnnotations,
          unappliedEdits: verified.unappliedEdits,
          invalidPositions: verified.invalidPositions,
          pausedOnRestore: verified.pausedOnRestore,
          browserSettings: verified.browserSettings,
        }
        return response
      } finally {
        if (ownsWorkDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
        maintenance = false
      }
    })

    plugin.post('/api/backups/switch', async (request, reply) => {
      const parsed = switchInput.safeParse(request.body)
      if (!parsed.success || !isValidLibraryId(parsed.data.libraryId)) {
        throw new AgentProblem(422, '请确认要切换的目标资料库标识。')
      }
      if (customDir) {
        throw new AgentProblem(409, '当前由 ZHIMO_DATA_DIR 指定固定目录，不改动默认启动配置；请手动更新 ZHIMO_DATA_DIR 指向恢复目录。')
      }
      if (maintenance || activeBackupId) {
        throw new AgentProblem(409, '当前正在执行备份维护，请稍候。')
      }
      if (busy()) {
        throw new AgentProblem(409, '当前有活跃的研究或 Agent 任务，请先暂停或等待完成后再切换资料库。')
      }

      const targetDir = join(restoredLibrariesRoot(defaultDir), parsed.data.libraryId)
      if (samePath(targetDir, dataDir) || !hasManagedDatabase(defaultDir, targetDir)) {
        throw new AgentProblem(404, '找不到目标恢复资料库或其数据库不完整。')
      }
      const shouldRestart = parsed.data.restart !== false
      if (shouldRestart && !restartFrom && !options.onScheduleRestart) {
        throw new AgentProblem(503, '无法确认当前启动身份，请重新打开知墨后再切换资料库。')
      }

      const restoredBrowserSettings = parsed.data.applyBrowserSettings === false
        ? null
        : readBrowserSettingsFile(targetDir)

      stageSwitch(defaultDir, {
        targetDir,
        libraryId: parsed.data.libraryId,
        currentDir: dataDir,
        pendingBrowserSettings: restoredBrowserSettings,
        previousBrowserSettings: readReadingPreferences(db) ?? parsed.data.currentBrowserSettings ?? null,
      })

      if (shouldRestart) restartAfterResponse(reply)

      const result: SwitchLibraryResult & { restartFrom?: typeof restartFrom } = {
        ok: true,
        restarting: shouldRestart,
        restartFrom,
        activeLibraryId: parsed.data.libraryId,
        appliedBrowserSettings: restoredBrowserSettings,
        message: shouldRestart
          ? '已写入切换标记并正在重启知墨；若新资料库健康检查失败将自动回退原资料库。'
          : '已写入切换标记，下次启动将验证并切换到新资料库。',
      }
      return result
    })

    plugin.post('/api/backups/rollback', async (request, reply) => {
      const parsed = rollbackInput.safeParse(request.body)
      if (!parsed.success) {
        throw new AgentProblem(422, '请明确确认回到原资料库。')
      }
      if (customDir) {
        throw new AgentProblem(409, '当前由 ZHIMO_DATA_DIR 指定固定目录，未改动默认用户目录。')
      }
      if (maintenance || activeBackupId) {
        throw new AgentProblem(409, '当前正在执行备份维护，请稍候。')
      }
      if (busy()) {
        throw new AgentProblem(409, '当前有活跃的研究或 Agent 任务，请先暂停或等待完成后再回退。')
      }

      const currentState = readSwitchState(defaultDir)
      const shouldRestart = parsed.data.restart !== false
      if (shouldRestart && !restartFrom && !options.onScheduleRestart) {
        throw new AgentProblem(503, '无法确认当前启动身份，请重新打开知墨后再回退资料库。')
      }
      const switchedFromOriginal = !samePath(dataDir, defaultDir)
      if (!switchedFromOriginal && !currentState?.previousDir) {
        throw new AgentProblem(409, '当前已在原资料库中，无需回退。')
      }

      const nextState = stageRollback(defaultDir, {
        toOriginal: parsed.data.toOriginal ?? true,
        restorePreviousBrowserSettings: parsed.data.restorePreviousBrowserSettings ?? false,
      })

      if (shouldRestart) restartAfterResponse(reply)

      const result: SwitchLibraryResult & { restartFrom?: typeof restartFrom } = {
        ok: true,
        restarting: shouldRestart,
        restartFrom,
        activeLibraryId: nextState.activeLibraryId,
        rolledBack: true,
        appliedBrowserSettings: nextState.pendingBrowserSettings ?? null,
        message: shouldRestart
          ? '已切回原资料库并正在重启知墨。'
          : '已切回原资料库，下次启动生效。',
      }
      return result
    })

    plugin.post('/api/backups/browser-settings/ack', async () => {
      if (!customDir) acknowledgePendingBrowserSettings(defaultDir, dataDir)
      return { ok: true }
    })
  })

  return {
    isMaintenance: () => maintenance || Boolean(activeBackupId) || activePreflightCount > 0,
  }
}
