import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdtemp, rename, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { AgentProblem } from '../agent/problem.js'
import { extractAndVerifyArchive, type DiskSpaceProvider } from './archive.js'
import {
  ensureManagedChildDir, LIBRARY_META_FILENAME, readSwitchState, restoredLibrariesRoot,
  stageSwitch, STAGING_DIRNAME, stateFilePath, writeAtomicJson,
} from './bootstrap.js'
import { verifyAndPrepareRestoredDir } from './verify.js'

type RecoveryOptions = { root: string; file: string; signal?: AbortSignal; getAvailableSpace?: DiskSpaceProvider }
type Approval = { archiveSha256: string; settings: boolean }

/** The launcher holds the same directory lock as normal boot throughout both passes.
 * Never open the damaged database, including when comparing a backup for preview. */
export async function recoverLibrary(options: RecoveryOptions, approval?: Approval) {
  const { file, signal, getAvailableSpace } = options
  const root = resolve(options.root)
  if (!isAbsolute(file) || !/\.zmbak$/i.test(file) || !(await lstat(file)).isFile())
    throw new AgentProblem(422, '请选择本地 .zmbak 备份文件。')
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid library root')
  const before = readSwitchState(root)
  const pointer = stateFilePath(root)
  if (existsSync(pointer) && !(await lstat(pointer)).isFile()) throw new Error('Invalid library pointer')
  if (before?.status === 'pending') throw new AgentProblem(409, '上次切库尚未结束，请先重新启动。')
  const staging = join(root, STAGING_DIRNAME)
  ensureManagedChildDir(root, staging)
  const work = await mkdtemp(join(staging, 'rescue-'))
  try {
    const { archiveSha256, manifest } = await extractAndVerifyArchive(file, { targetDir: work, signal, getAvailableSpace })
    if (approval && approval.archiveSha256 !== archiveSha256)
      throw new AgentProblem(409, '备份文件已改变，请重新检查。')
    const checked = await verifyAndPrepareRestoredDir(work)
    const summary = {
      archiveSha256, createdAt: manifest.createdAt, groups: checked.diff.backupGroups,
      annotations: checked.diff.backupAnnotations, threads: checked.diff.backupThreads,
      unlocatable: checked.unlocatableAnnotations.length, unapplied: checked.unappliedEdits,
      invalidPositions: checked.invalidPositions, paused: checked.pausedOnRestore.length,
      hasBrowserSettings: !!checked.browserSettings,
    }
    signal?.throwIfAborted()
    if (!approval) return { type: 'preview' as const, ...summary }

    const id = 'lib-recovery-' + randomUUID()
    const parent = restoredLibrariesRoot(root)
    ensureManagedChildDir(root, parent)
    const target = join(parent, id)
    if (existsSync(target)) throw new Error('Recovery directory exists')
    // Keep the old pointer with this particular recovery, even if it could not be parsed.
    if (existsSync(pointer)) await copyFile(pointer, join(work, '.previous-library-state.json'))
    writeAtomicJson(join(work, LIBRARY_META_FILENAME), {
      id, createdAt: new Date().toISOString(), archiveSha256, groups: summary.groups,
      annotations: summary.annotations, hasBrowserSettings: summary.hasBrowserSettings,
    })
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try { await rename(work, target); break }
      catch (error) {
        if (attempt >= 5 || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await delay(60 * (attempt + 1))
      }
    }
    // No more destructive cleanup beyond this point. A complete verified directory survives
    // even if the pointer could not be committed or the first health check fails.
    signal?.throwIfAborted()
    stageSwitch(root, {
      recoveryTrial: true, targetDir: target, libraryId: id, currentDir: before?.activeDir ?? root,
      pendingBrowserSettings: approval.settings ? checked.browserSettings : null,
    })
    return { type: 'restored' as const, libraryId: id }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
  }
}

export function recoveryMessage(error: unknown) {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC' || error instanceof AgentProblem && error.status === 507)
    return '磁盘空间不足，请释放空间后重试。'
  const message = error instanceof Error ? error.message : ''
  if (/更新版本|版本过新|不支持.*版本/.test(message)) return '资料或备份版本过新，请使用新版知墨。'
  if (error instanceof AgentProblem && error.status === 409) return error.message
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '找不到所选备份，请重新选择。'
  return '无法恢复，请检查备份是否完整、资料目录是否可写。原库已保留。'
}

// The file path only travels inside the launcher's single-use pipe. No HTTP listener,
// command-line filenames, credentials or database connection are needed for recovery.
async function run() {
  const name = process.env.ZHIMO_RECOVERY_PIPE
  const portable = process.env.ZHIMO_PORTABLE_ROOT
  if (!portable || !isAbsolute(portable) || !name || !/^zhimo-recovery-[a-f0-9]{32}$/.test(name))
    throw new Error('Missing launcher context')
  const pipe = createConnection('\\\\.\\pipe\\' + name)
  const stop = new AbortController()
  pipe.on('error', () => stop.abort())
  pipe.on('close', () => stop.abort())
  pipe.on('end', () => stop.abort())
  pipe.setEncoding('utf8')
  pipe.setTimeout(30 * 60_000, () => pipe.destroy())
  const chunks = pipe.iterator({ destroyOnReturn: false })
  let buffer = ''
  const receive = async () => {
    while (!buffer.includes('\n')) {
      const chunk = await chunks.next()
      if (chunk.done || buffer.length + chunk.value.length > 131072) throw new Error('Invalid recovery frame')
      buffer += chunk.value
    }
    const pos = buffer.indexOf('\n')
    const frame: unknown = JSON.parse(buffer.slice(0, pos).replace(/^\uFEFF/, ''))
    buffer = buffer.slice(pos + 1)
    return frame
  }
  const send = (value: unknown) => pipe.write(JSON.stringify(value) + '\n')
  try {
    const { file } = z.object({ file: z.string().min(1).max(32767) }).strict().parse(await receive())
    const options = { root: join(portable, '资料'), file, signal: stop.signal }
    const preview = await recoverLibrary(options)
    send(preview)
    const decision = z.discriminatedUnion('action', [
      z.object({ action: z.literal('cancel') }),
      z.object({ action: z.literal('restore'), archiveSha256: z.string().regex(/^[a-f0-9]{64}$/), settings: z.boolean() }),
    ]).parse(await receive())
    if (decision.action === 'cancel') send({ type: 'cancelled' })
    else {
      if (preview.type !== 'preview' || preview.archiveSha256 !== decision.archiveSha256) throw new Error('Invalid approval')
      send(await recoverLibrary(options, decision))
    }
  } catch (error) {
    if (!pipe.destroyed) send({ type: 'error', message: recoveryMessage(error) })
    process.exitCode = 1
  } finally {
    pipe.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch(() => { process.exitCode = 1 })
}
