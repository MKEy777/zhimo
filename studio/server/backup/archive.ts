import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm, statfs } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Readable, type Writable } from 'node:stream'
import { createGunzip, createGzip } from 'node:zlib'
import { z } from 'zod'
import {
  BACKUP_FORMAT_VERSION,
  type BackupCompression,
  type BackupEntryKind,
  type BackupManifest,
  type BackupManifestEntry,
} from '../../shared/backup.js'
import { AgentProblem } from '../agent/problem.js'
import { isInsideDir } from './bootstrap.js'

export const ARCHIVE_MAGIC = Buffer.from('ZMBAK001', 'ascii')
export const FRAME_ENTRY_START = 1
export const FRAME_ENTRY_CHUNK = 2
export const FRAME_ENTRY_END = 3
export const FRAME_MANIFEST = 4
export const FRAME_TRAILER = 5

const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const SHA256_HEX = /^[0-9a-f]{64}$/

export interface ArchiveLimits {
  maxEntries: number
  maxEntryBytes: number
  maxTotalBytes: number
  maxChunkBytes: number
  maxHeaderBytes: number
  maxManifestBytes: number
  diskHeadroomBytes: number
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 10_000,
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxChunkBytes: 2 * 1024 * 1024,
  maxHeaderBytes: 64 * 1024,
  maxManifestBytes: 16 * 1024 * 1024,
  diskHeadroomBytes: 32 * 1024 * 1024,
}

export type DiskSpaceProvider = (dir: string) => Promise<number | undefined>

export async function defaultDiskSpace(dir: string): Promise<number | undefined> {
  try {
    const info = await statfs(dir)
    return Number(info.bavail) * Number(info.bsize)
  } catch {
    return undefined
  }
}

export function classifyAndValidateArchivePath(entryPath: string): BackupEntryKind {
  if (!entryPath || entryPath.length > 512) {
    throw new AgentProblem(422, '备份包含无效文件路径。')
  }
  if (/[\x00-\x1f\x7f\\]/.test(entryPath)) {
    throw new AgentProblem(422, '备份包含不允许的路径字符。')
  }
  if (entryPath.startsWith('/') || entryPath.endsWith('/') || /^[a-zA-Z]:/.test(entryPath)) {
    throw new AgentProblem(422, '备份包含绝对路径或盘符路径，已拒绝。')
  }
  const segments = entryPath.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new AgentProblem(422, '备份包含越界或空路径段，已拒绝。')
  }
  if (entryPath === 'data/studio.sqlite3') return 'database'
  if (entryPath === 'data/legacy.json') return 'legacy'
  if (entryPath === 'meta/browser-settings.json') return 'settings'
  if (segments.length === 3 && segments[0] === 'materials') {
    const [, jobId, bookId] = segments
    if (jobId.toLowerCase() === 'index' || bookId.toLowerCase() === 'index') {
      throw new AgentProblem(422, '备份包含不允许的索引路径，已拒绝。')
    }
    if ([jobId, bookId].every(segment => SAFE_SEGMENT.test(segment) && !RESERVED_WINDOWS_NAME.test(segment))) {
      return 'manuscript'
    }
  }
  if (segments.length === 2 && segments[0] === 'codex-memory' && segments[1].endsWith('.md')) {
    const id = segments[1].slice(0, -3)
    if (z.uuid().safeParse(id).success && SAFE_SEGMENT.test(id) && !RESERVED_WINDOWS_NAME.test(id)) return 'memory'
  }
  throw new AgentProblem(422, `备份包含不支持的文件路径（${segments[0]}），已拒绝。`)
}

const entryStartSchema = z.object({
  path: z.string().min(1).max(512),
  kind: z.enum(['database', 'legacy', 'manuscript', 'settings', 'memory']),
  compression: z.enum(['none', 'gzip']),
}).strict()

const entryEndSchema = z.object({
  size: z.number().int().nonnegative(),
  storedSize: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_HEX),
}).strict()

const manifestEntrySchema = z.object({
  path: z.string().min(1).max(512),
  kind: z.enum(['database', 'legacy', 'manuscript', 'settings', 'memory']),
  size: z.number().int().nonnegative(),
  storedSize: z.number().int().nonnegative(),
  compression: z.enum(['none', 'gzip']),
  sha256: z.string().regex(SHA256_HEX),
}).strict()

const manifestSchema = z.object({
  formatVersion: z.number().int().positive(),
  appVersion: z.string().min(1).max(64),
  createdAt: z.string().min(1).max(64),
  hasLegacy: z.boolean(),
  hasBrowserSettings: z.boolean(),
  stats: z.object({
    groups: z.number().int().nonnegative(),
    publishedGroups: z.number().int().nonnegative(),
    legacyGroups: z.number().int().nonnegative(),
    sampleHidden: z.boolean(),
    annotations: z.number().int().nonnegative(),
    privateAnnotations: z.number().int().nonnegative(),
    trashedAnnotations: z.number().int().nonnegative(),
    threads: z.number().int().nonnegative(),
    turns: z.number().int().nonnegative(),
    paragraphEdits: z.number().int().nonnegative(),
    readingPositions: z.number().int().nonnegative(),
    commissions: z.number().int().nonnegative(),
    activeCommissions: z.number().int().nonnegative(),
    pausedCommissions: z.number().int().nonnegative(),
    manuscripts: z.number().int().nonnegative(),
    manuscriptBytes: z.number().int().nonnegative(),
    legacyBytes: z.number().int().nonnegative(),
    databaseBytes: z.number().int().nonnegative(),
    totalEstimatedBytes: z.number().int().nonnegative(),
  }),
  entries: z.array(manifestEntrySchema),
  groupSummaries: z.array(z.object({
    id: z.string().min(1).max(256),
    title: z.string().max(400),
    source: z.enum(['sample', 'legacy', 'published']),
    hidden: z.boolean(),
  })),
})

async function writeBuf(stream: Writable, chunk: Buffer, hash: ReturnType<typeof createHash>, counter: { bytes: number }) {
  hash.update(chunk)
  counter.bytes += chunk.length
  if (!stream.write(chunk)) {
    await new Promise<void>((resolveWrite, rejectWrite) => {
      const onDrain = () => { cleanup(); resolveWrite() }
      const onError = (err: Error) => { cleanup(); rejectWrite(err) }
      const onClose = () => { cleanup(); rejectWrite(new Error('写入流意外关闭')) }
      const cleanup = () => {
        stream.off('drain', onDrain)
        stream.off('error', onError)
        stream.off('close', onClose)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
      stream.once('close', onClose)
    })
  }
}

function mapFsError(error: unknown, phase: 'write' | 'read'): AgentProblem {
  if (error instanceof AgentProblem) return error
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOSPC') return new AgentProblem(507, '磁盘可用空间不足，已停止操作并保留原有数据。')
  if (code === 'EACCES' || code === 'EPERM') {
    return new AgentProblem(403, phase === 'write' ? '目录无写入权限，无法完成操作。' : '文件或目录无访问权限，无法读取备份。')
  }
  if (code === 'EBUSY' || code === 'EAGAIN') {
    return new AgentProblem(409, '目标文件正在被其他程序占用，请稍后重试。')
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new AgentProblem(499, '操作已取消。')
  }
  return new AgentProblem(500, phase === 'write' ? '写入备份归档失败，已清理临时文件。' : '读取或解压备份归档失败。')
}

export interface ArchiveInputFile {
  archivePath: string
  sourcePath: string
  compression: BackupCompression
}

export interface WriteArchiveOptions {
  outputPath: string
  files: ArchiveInputFile[]
  manifestBase: Omit<BackupManifest, 'entries'>
  signal?: AbortSignal
  onProgress?: (percent: number, detail: string) => void
  getAvailableSpace?: DiskSpaceProvider
  limits?: Partial<ArchiveLimits>
}

export interface WriteArchiveResult {
  outputPath: string
  archiveSize: number
  archiveSha256: string
  manifest: BackupManifest
}

export async function writeArchive(options: WriteArchiveOptions): Promise<WriteArchiveResult> {
  const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits }
  const getSpace = options.getAvailableSpace ?? defaultDiskSpace
  const signal = options.signal
  signal?.throwIfAborted()

  if (options.files.length > limits.maxEntries) {
    throw new AgentProblem(422, '待打包文件数量超出安全限制。')
  }

  const seenLower = new Set<string>()
  const prepared: { archivePath: string; sourcePath: string; kind: BackupEntryKind; compression: BackupCompression; size: number }[] = []
  let totalInputBytes = 0

  for (const item of options.files) {
    signal?.throwIfAborted()
    const kind = classifyAndValidateArchivePath(item.archivePath)
    const lower = item.archivePath.toLowerCase()
    if (seenLower.has(lower)) {
      throw new AgentProblem(422, '待打包文件清单存在重复路径。')
    }
    seenLower.add(lower)
    const info = await lstat(item.sourcePath).catch(err => { throw mapFsError(err, 'read') })
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new AgentProblem(422, '备份仅允许打包常规文件，已拒绝符号链接或目录。')
    }
    if (info.size > limits.maxEntryBytes || (kind === 'memory' && info.size > 8192)) {
      throw new AgentProblem(422, '单个文件体积超过备份支持上限。')
    }
    totalInputBytes += info.size
    if (totalInputBytes > limits.maxTotalBytes) {
      throw new AgentProblem(422, '资料库总大小超过单次备份上限。')
    }
    prepared.push({ ...item, kind, size: info.size })
  }

  const outDir = dirname(resolve(options.outputPath))
  await mkdir(outDir, { recursive: true })
  const available = await getSpace(outDir)
  const requiredEstimate = totalInputBytes + limits.diskHeadroomBytes
  if (available !== undefined && available < requiredEstimate) {
    throw new AgentProblem(507, '磁盘可用空间不足，无法创建备份文件。')
  }

  const tmpPath = options.outputPath + '.part'
  const out = createWriteStream(tmpPath, { flags: 'wx' })
  const archiveHash = createHash('sha256')
  const archiveCounter = { bytes: 0 }
  const entries: BackupManifestEntry[] = []
  let processedInputBytes = 0

  try {
    // 16-byte header: 8-byte magic + u32be formatVersion + u32be flags (0)
    const header = Buffer.alloc(16)
    ARCHIVE_MAGIC.copy(header, 0)
    header.writeUInt32BE(BACKUP_FORMAT_VERSION, 8)
    header.writeUInt32BE(0, 12)
    await writeBuf(out, header, archiveHash, archiveCounter)

    for (let index = 0; index < prepared.length; index++) {
      signal?.throwIfAborted()
      const file = prepared[index]
      const startMeta = Buffer.from(JSON.stringify({
        path: file.archivePath,
        kind: file.kind,
        compression: file.compression,
      }), 'utf8')
      const startFrame = Buffer.alloc(5)
      startFrame.writeUInt8(FRAME_ENTRY_START, 0)
      startFrame.writeUInt32BE(startMeta.length, 1)
      await writeBuf(out, startFrame, archiveHash, archiveCounter)
      await writeBuf(out, startMeta, archiveHash, archiveCounter)

      const entryHash = createHash('sha256')
      let uncompressedSize = 0
      let storedSize = 0

      const sourceStream = createReadStream(file.sourcePath, { highWaterMark: 64 * 1024 })
      const encoder = file.compression === 'gzip'
        ? createGzip({ level: 6, chunkSize: 64 * 1024 })
        : new PassThrough({ highWaterMark: 64 * 1024 })

      const pipeErrorPromise = new Promise<never>((_res, rej) => {
        sourceStream.once('error', err => rej(mapFsError(err, 'read')))
        encoder.once('error', err => rej(mapFsError(err, 'write')))
      })

      sourceStream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        entryHash.update(buf)
        uncompressedSize += buf.length
        processedInputBytes += buf.length
        if (options.onProgress && totalInputBytes > 0) {
          const pct = Math.min(95, Math.round(50 + (processedInputBytes / totalInputBytes) * 45))
          options.onProgress(pct, `正在封装备份文件（${index + 1}/${prepared.length}）…`)
        }
      })

      sourceStream.pipe(encoder)

      const iterator = encoder[Symbol.asyncIterator]()
      try {
        while (true) {
          signal?.throwIfAborted()
          const next = await Promise.race([iterator.next(), pipeErrorPromise])
          if (next.done) break
          const encoded = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
          // Split if needed to stay strictly under maxChunkBytes
          let offset = 0
          while (offset < encoded.length) {
            const slice = encoded.subarray(offset, Math.min(encoded.length, offset + 512 * 1024))
            const chunkHeader = Buffer.alloc(5)
            chunkHeader.writeUInt8(FRAME_ENTRY_CHUNK, 0)
            chunkHeader.writeUInt32BE(slice.length, 1)
            await writeBuf(out, chunkHeader, archiveHash, archiveCounter)
            await writeBuf(out, slice, archiveHash, archiveCounter)
            storedSize += slice.length
            offset += slice.length
          }
        }
      } catch (err) {
        sourceStream.destroy()
        encoder.destroy()
        throw err
      }

      const sha256 = entryHash.digest('hex')
      const endMeta = Buffer.from(JSON.stringify({ size: uncompressedSize, storedSize, sha256 }), 'utf8')
      const endFrame = Buffer.alloc(5)
      endFrame.writeUInt8(FRAME_ENTRY_END, 0)
      endFrame.writeUInt32BE(endMeta.length, 1)
      await writeBuf(out, endFrame, archiveHash, archiveCounter)
      await writeBuf(out, endMeta, archiveHash, archiveCounter)

      entries.push({
        path: file.archivePath,
        kind: file.kind,
        size: uncompressedSize,
        storedSize,
        compression: file.compression,
        sha256,
      })
    }

    signal?.throwIfAborted()
    const manifest: BackupManifest = {
      ...options.manifestBase,
      formatVersion: BACKUP_FORMAT_VERSION,
      entries,
    }
    const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
    if (manifestBuf.length > limits.maxManifestBytes) {
      throw new AgentProblem(422, '备份清单体积超出上限。')
    }
    const manifestFrame = Buffer.alloc(5)
    manifestFrame.writeUInt8(FRAME_MANIFEST, 0)
    manifestFrame.writeUInt32BE(manifestBuf.length, 1)
    await writeBuf(out, manifestFrame, archiveHash, archiveCounter)
    await writeBuf(out, manifestBuf, archiveHash, archiveCounter)

    const manifestDigest = createHash('sha256').update(manifestBuf).digest()
    const totalUncompressed = entries.reduce((sum, item) => sum + item.size, 0)
    const trailer = Buffer.alloc(1 + 32 + 4 + 8)
    trailer.writeUInt8(FRAME_TRAILER, 0)
    manifestDigest.copy(trailer, 1)
    trailer.writeUInt32BE(entries.length, 33)
    trailer.writeBigUInt64BE(BigInt(totalUncompressed), 37)
    await writeBuf(out, trailer, archiveHash, archiveCounter)

    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once('error', rejectEnd)
      out.end(() => resolveEnd())
    })
    await rename(tmpPath, options.outputPath)
    options.onProgress?.(100, '备份归档已完成。')
    return {
      outputPath: options.outputPath,
      archiveSize: archiveCounter.bytes,
      archiveSha256: archiveHash.digest('hex'),
      manifest,
    }
  } catch (error) {
    out.destroy()
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw mapFsError(error, 'write')
  }
}

class StreamByteReader {
  private chunks: Buffer[] = []
  private headOffset = 0
  private buffered = 0
  private ended = false
  private iterator: AsyncIterator<Buffer>
  readonly archiveHash = createHash('sha256')
  archiveBytes = 0

  constructor(source: Readable, private signal?: AbortSignal) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false
    this.signal?.throwIfAborted()
    const next = await this.iterator.next()
    if (next.done) {
      this.ended = true
      return false
    }
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
    if (buf.length > 0) {
      this.archiveHash.update(buf)
      this.archiveBytes += buf.length
      this.chunks.push(buf)
      this.buffered += buf.length
    }
    return true
  }

  async readExact(length: number, eofMessage = '备份文件不完整或已被截断。'): Promise<Buffer> {
    while (this.buffered < length) {
      const got = await this.pull()
      if (!got) throw new AgentProblem(422, eofMessage)
    }
    if (length === 0) return Buffer.alloc(0)
    const first = this.chunks[0]
    if (first.length - this.headOffset >= length) {
      const view = first.subarray(this.headOffset, this.headOffset + length)
      this.headOffset += length
      this.buffered -= length
      if (this.headOffset === first.length) {
        this.chunks.shift()
        this.headOffset = 0
      }
      return Buffer.from(view)
    }
    const result = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length) {
      const head = this.chunks[0]
      const available = head.length - this.headOffset
      const take = Math.min(length - copied, available)
      head.copy(result, copied, this.headOffset, this.headOffset + take)
      copied += take
      this.headOffset += take
      this.buffered -= take
      if (this.headOffset === head.length) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    return result
  }

  async hasTrailingBytes(): Promise<boolean> {
    if (this.buffered > 0) return true
    while (!this.ended) {
      await this.pull()
      if (this.buffered > 0) return true
    }
    return false
  }
}

export interface ExtractArchiveOptions {
  targetDir: string
  signal?: AbortSignal
  limits?: Partial<ArchiveLimits>
  getAvailableSpace?: DiskSpaceProvider
}

export interface ExtractArchiveResult {
  manifest: BackupManifest
  archiveSha256: string
  archiveSize: number
  extractedFiles: Map<string, string>
}

function destPathFor(targetDir: string, archivePath: string): string {
  const root = resolve(targetDir)
  let dest: string
  if (archivePath === 'data/studio.sqlite3') dest = join(root, 'studio.sqlite3')
  else if (archivePath === 'data/legacy.json') dest = join(root, 'legacy.json')
  else if (archivePath === 'meta/browser-settings.json') dest = join(root, 'browser-settings.json')
  else dest = join(root, ...archivePath.split('/'))
  const resolved = resolve(dest)
  if (!isInsideDir(root, resolved)) {
    throw new AgentProblem(422, '备份目标路径越界，已拒绝。')
  }
  return resolved
}

export async function extractAndVerifyArchive(
  source: Readable | string,
  options: ExtractArchiveOptions,
): Promise<ExtractArchiveResult> {
  const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits }
  const getSpace = options.getAvailableSpace ?? defaultDiskSpace
  const signal = options.signal
  const targetDir = resolve(options.targetDir)
  await mkdir(targetDir, { recursive: true })
  if (!(await lstat(targetDir)).isDirectory() || (await readdir(targetDir)).length) {
    throw new AgentProblem(422, '备份解压需要独立的空目录。')
  }

  const initialSpace = await getSpace(targetDir)
  if (initialSpace !== undefined && initialSpace < limits.diskHeadroomBytes) {
    throw new AgentProblem(507, '目标磁盘可用空间不足，无法校验或恢复备份。')
  }

  const stream = typeof source === 'string' ? createReadStream(source, { highWaterMark: 64 * 1024 }) : source
  const reader = new StreamByteReader(stream, signal)
  const extractedFiles = new Map<string, string>()
  const seenLower = new Set<string>()
  const extractedEntries: BackupManifestEntry[] = []
  let totalUncompressed = 0
  let manifest: BackupManifest | undefined
  let manifestDigest: Buffer | undefined

  try {
    const header = await reader.readExact(16, '文件过短，不是有效的知墨备份文件。')
    if (!header.subarray(0, 8).equals(ARCHIVE_MAGIC)) {
      throw new AgentProblem(422, '文件格式不正确，仅支持知墨生成的完整备份文件（.zmbak）。')
    }
    const formatVersion = header.readUInt32BE(8)
    const flags = header.readUInt32BE(12)
    if (formatVersion > BACKUP_FORMAT_VERSION) {
      throw new AgentProblem(422, `此备份由更新版本的知墨创建（格式 v${formatVersion}），当前版本不支持导入。`)
    }
    if (formatVersion < 1 || flags !== 0) {
      throw new AgentProblem(422, '备份文件头版本或标记无效。')
    }

    let finished = false
    while (!finished) {
      signal?.throwIfAborted()
      const frameType = (await reader.readExact(1)).readUInt8(0)

      if (frameType === FRAME_ENTRY_START) {
        if (manifest) throw new AgentProblem(422, '备份结构异常：清单之后出现多余文件条目。')
        if (extractedEntries.length >= limits.maxEntries) {
          throw new AgentProblem(422, '备份包含的文件数量超出安全上限，已拒绝。')
        }
        const headerLen = (await reader.readExact(4)).readUInt32BE(0)
        if (headerLen === 0 || headerLen > limits.maxHeaderBytes) {
          throw new AgentProblem(422, '备份文件条目头长度无效。')
        }
        const rawStart = await reader.readExact(headerLen)
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(rawStart.toString('utf8'))
        } catch {
          throw new AgentProblem(422, '备份文件条目头已损坏。')
        }
        const parsedStart = entryStartSchema.safeParse(parsedJson)
        if (!parsedStart.success) {
          throw new AgentProblem(422, '备份文件条目包含不支持的字段或文件类型（已拒绝非普通文件/链接）。')
        }
        const { path: archivePath, kind, compression } = parsedStart.data
        const expectedKind = classifyAndValidateArchivePath(archivePath)
        if (expectedKind !== kind) {
          throw new AgentProblem(422, '备份文件路径与声明类别不一致。')
        }
        const lower = archivePath.toLowerCase()
        if (seenLower.has(lower)) {
          throw new AgentProblem(422, '备份包含重复或冲突的文件路径，已拒绝。')
        }
        seenLower.add(lower)

        const destPath = destPathFor(targetDir, archivePath)
        await mkdir(dirname(destPath), { recursive: true })
        const outStream = createWriteStream(destPath, { flags: 'wx' })
        const decoder = compression === 'gzip'
          ? createGunzip({ chunkSize: 64 * 1024 })
          : new PassThrough({ highWaterMark: 64 * 1024 })
        const entryHash = createHash('sha256')
        let entryUncompressed = 0
        let entryStored = 0
        let streamFailure: Error | undefined

        const failStream = (err: Error) => {
          if (!streamFailure) streamFailure = err
          decoder.destroy()
          outStream.destroy()
        }

        const outDone = new Promise<void>((resolveOut, rejectOut) => {
          outStream.once('finish', resolveOut)
          outStream.once('error', err => {
            failStream(mapFsError(err, 'write'))
            rejectOut(streamFailure)
          })
        })
        outDone.catch(() => undefined)

        decoder.on('error', () => {
          failStream(new AgentProblem(422, '备份压缩数据损坏或校验失败。'))
        })

        const drainOut = () => new Promise<void>((resolveDrain, rejectDrain) => {
          if (streamFailure) { rejectDrain(streamFailure); return }
          const onDrain = () => { cleanup(); resolveDrain() }
          const onError = (err: Error) => { cleanup(); rejectDrain(mapFsError(err, 'write')) }
          const onClose = () => { cleanup(); rejectDrain(streamFailure ?? new AgentProblem(500, '写入流意外关闭。')) }
          const cleanup = () => {
            outStream.off('drain', onDrain)
            outStream.off('error', onError)
            outStream.off('close', onClose)
          }
          outStream.once('drain', onDrain)
          outStream.once('error', onError)
          outStream.once('close', onClose)
        })

        const decodeDone = (async () => {
          try {
            for await (const raw of decoder) {
              signal?.throwIfAborted()
              if (streamFailure) throw streamFailure
              const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
              entryUncompressed += buf.length
              totalUncompressed += buf.length
              if (entryUncompressed > limits.maxEntryBytes || (kind === 'memory' && entryUncompressed > 8192)) {
                throw new AgentProblem(422, '备份内单个文件解压后超过允许上限，已拒绝。')
              }
              if (totalUncompressed > limits.maxTotalBytes) {
                throw new AgentProblem(422, '备份解压总大小超过允许上限，已拒绝。')
              }
              if (initialSpace !== undefined && totalUncompressed + limits.diskHeadroomBytes > initialSpace) {
                throw new AgentProblem(507, '磁盘可用空间不足，无法完整展开备份。')
              }
              entryHash.update(buf)
              if (!outStream.write(buf)) await drainOut()
            }
            if (streamFailure) throw streamFailure
            outStream.end()
            await outDone
          } catch (err) {
            const problem = err instanceof AgentProblem ? err : mapFsError(err, 'read')
            failStream(problem)
            throw problem
          }
        })()
        decodeDone.catch(() => undefined)

        let entryEnded = false
        try {
          while (!entryEnded) {
            signal?.throwIfAborted()
            if (streamFailure) throw streamFailure
            const innerType = (await reader.readExact(1)).readUInt8(0)
            if (innerType === FRAME_ENTRY_CHUNK) {
              const chunkLen = (await reader.readExact(4)).readUInt32BE(0)
              if (chunkLen === 0 || chunkLen > limits.maxChunkBytes) {
                throw new AgentProblem(422, '备份数据块长度超出限制。')
              }
              const payload = await reader.readExact(chunkLen)
              entryStored += payload.length
              if (!decoder.write(payload)) {
                await new Promise<void>((resolveDrain, rejectDrain) => {
                  if (streamFailure) { rejectDrain(streamFailure); return }
                  const onDrain = () => { cleanup(); resolveDrain() }
                  const onError = () => { cleanup(); rejectDrain(streamFailure ?? new AgentProblem(422, '备份压缩数据损坏。')) }
                  const onClose = () => { cleanup(); rejectDrain(streamFailure ?? new AgentProblem(422, '解压流意外终止。')) }
                  const cleanup = () => {
                    decoder.off('drain', onDrain)
                    decoder.off('error', onError)
                    decoder.off('close', onClose)
                  }
                  decoder.once('drain', onDrain)
                  decoder.once('error', onError)
                  decoder.once('close', onClose)
                })
              }
            } else if (innerType === FRAME_ENTRY_END) {
              decoder.end()
              await decodeDone
              const footerLen = (await reader.readExact(4)).readUInt32BE(0)
              if (footerLen === 0 || footerLen > limits.maxHeaderBytes) {
                throw new AgentProblem(422, '备份文件校验尾长度无效。')
              }
              const rawEnd = await reader.readExact(footerLen)
              let endJson: unknown
              try {
                endJson = JSON.parse(rawEnd.toString('utf8'))
              } catch {
                throw new AgentProblem(422, '备份文件校验尾已损坏。')
              }
              const parsedEnd = entryEndSchema.safeParse(endJson)
              if (!parsedEnd.success) {
                throw new AgentProblem(422, '备份文件校验尾格式无效。')
              }
              const actualSha = entryHash.digest('hex')
              if (parsedEnd.data.size !== entryUncompressed ||
                  parsedEnd.data.storedSize !== entryStored ||
                  parsedEnd.data.sha256 !== actualSha) {
                throw new AgentProblem(422, '备份文件内容校验和不一致，文件可能已损坏。')
              }
              extractedFiles.set(archivePath, destPath)
              extractedEntries.push({
                path: archivePath,
                kind,
                size: entryUncompressed,
                storedSize: entryStored,
                compression,
                sha256: actualSha,
              })
              entryEnded = true
            } else {
              throw new AgentProblem(422, '备份文件内部帧顺序异常。')
            }
          }
        } catch (err) {
          decoder.destroy()
          outStream.destroy()
          await decodeDone.catch(() => undefined)
          throw err
        }
      } else if (frameType === FRAME_MANIFEST) {
        if (manifest) throw new AgentProblem(422, '备份包含重复清单。')
        const manifestLen = (await reader.readExact(4)).readUInt32BE(0)
        if (manifestLen === 0 || manifestLen > limits.maxManifestBytes) {
          throw new AgentProblem(422, '备份清单大小无效。')
        }
        const manifestBuf = await reader.readExact(manifestLen)
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(manifestBuf.toString('utf8'))
        } catch {
          throw new AgentProblem(422, '备份清单 JSON 已损坏。')
        }
        const parsedManifest = manifestSchema.safeParse(parsedJson)
        if (!parsedManifest.success) {
          throw new AgentProblem(422, '备份清单结构无效或缺少必需字段。')
        }
        if (parsedManifest.data.formatVersion > BACKUP_FORMAT_VERSION) {
          throw new AgentProblem(422, `备份清单版本过新（v${parsedManifest.data.formatVersion}），当前版本不支持。`)
        }
        if (parsedManifest.data.formatVersion !== BACKUP_FORMAT_VERSION) {
          throw new AgentProblem(422, '备份清单版本号与文件头不一致。')
        }
        manifest = parsedManifest.data
        manifestDigest = createHash('sha256').update(manifestBuf).digest()
      } else if (frameType === FRAME_TRAILER) {
        if (!manifest || !manifestDigest) {
          throw new AgentProblem(422, '备份缺少清单，文件不完整。')
        }
        const trailer = await reader.readExact(32 + 4 + 8, '备份尾部校验信息不完整。')
        const expectedDigest = trailer.subarray(0, 32)
        const expectedCount = trailer.readUInt32BE(32)
        const expectedTotalBytes = trailer.readBigUInt64BE(36)
        if (!expectedDigest.equals(manifestDigest)) {
          throw new AgentProblem(422, '备份清单摘要校验失败，文件可能已被篡改或损坏。')
        }
        if (expectedCount !== extractedEntries.length || expectedTotalBytes !== BigInt(totalUncompressed)) {
          throw new AgentProblem(422, '备份尾部文件数量或字节总数与实际不符。')
        }
        finished = true
      } else {
        throw new AgentProblem(422, '备份包含未知帧类型，文件已损坏。')
      }
    }

    if (await reader.hasTrailingBytes()) {
      throw new AgentProblem(422, '备份尾部存在多余未校验字节，已拒绝。')
    }
    if (!manifest) {
      throw new AgentProblem(422, '备份缺少清单。')
    }

    // Reconcile manifest entries against exact extracted entries (no missing, no extra, exact checksums)
    if (manifest.entries.length !== extractedEntries.length) {
      throw new AgentProblem(422, '备份清单与实际包含的文件数量不一致（可能缺件或多余）。')
    }
    const actualByPath = new Map(extractedEntries.map(item => [item.path, item]))
    const manifestSeenLower = new Set<string>()
    for (const declared of manifest.entries) {
      const lower = declared.path.toLowerCase()
      if (manifestSeenLower.has(lower)) {
        throw new AgentProblem(422, '备份清单包含重复条目。')
      }
      manifestSeenLower.add(lower)
      const actual = actualByPath.get(declared.path)
      if (!actual) {
        throw new AgentProblem(422, `备份缺少清单声明的文件：${declared.path}`)
      }
      if (actual.kind !== declared.kind || actual.size !== declared.size ||
          actual.storedSize !== declared.storedSize || actual.compression !== declared.compression ||
          actual.sha256 !== declared.sha256) {
        throw new AgentProblem(422, `备份文件与清单校验信息不符：${declared.path}`)
      }
    }

    if (!extractedFiles.has('data/studio.sqlite3')) {
      throw new AgentProblem(422, '备份缺少核心数据库文件（studio.sqlite3）。')
    }
    if (manifest.hasLegacy && !extractedFiles.has('data/legacy.json')) {
      throw new AgentProblem(422, '备份清单声明包含旧书库，但缺少 legacy.json。')
    }
    if (manifest.hasBrowserSettings && !extractedFiles.has('meta/browser-settings.json')) {
      throw new AgentProblem(422, '备份清单声明包含阅读偏好，但缺少设置文件。')
    }

    return {
      manifest,
      archiveSha256: reader.archiveHash.digest('hex'),
      archiveSize: reader.archiveBytes,
      extractedFiles,
    }
  } catch (error) {
    if (typeof source === 'string') stream.destroy()
    await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
    throw mapFsError(error, 'read')
  }
}
