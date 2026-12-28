import { crc32 } from 'node:zlib'
import yauzl from 'yauzl'
import type { Entry, ZipFile } from 'yauzl'

const mib = 1024 * 1024
const maxEntries = 20_000
const maxExpanded = 512 * mib
const maxEntry = 128 * mib
const maxDocument = 16 * mib

export function openZip(bytes: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
      if (error) reject(new Error('EPUB 压缩包结构无效或文件已损坏。', { cause: error }))
      else resolve(zip)
    })
  })
}

export function listZip(zip: ZipFile): Promise<Map<string, Entry>> {
  if (zip.entryCount > maxEntries) throw new Error('EPUB 压缩包中的条目过多。')
  const entries = new Map<string, Entry>()
  let expanded = 0
  return new Promise((resolve, reject) => {
    zip.on('error', (error) => reject(new Error('EPUB 压缩包目录无效或含有不安全的路径。', { cause: error })))
    zip.once('end', () => resolve(entries))
    zip.on('entry', (entry: Entry) => {
      const path = entry.fileName
      const directory = path.endsWith('/')
      const components = (directory ? path.slice(0, -1) : path).split('/')
      const unixMode = (entry.externalFileAttributes >>> 16) & 0xf000
      if (components.some((part) => !part || part === '.' || part === '..' || /[:\\\u0000-\u001f\u007f]/.test(part)) || unixMode === 0xa000) {
        reject(new Error('EPUB 压缩包包含不安全的路径或符号链接。'))
        return
      }
      if (entries.has(path)) {
        reject(new Error('EPUB 压缩包包含同名条目，无法确定书稿内容。'))
        return
      }
      expanded += entry.uncompressedSize
      if (entry.uncompressedSize > maxEntry || expanded > maxExpanded) {
        reject(new Error('EPUB 压缩包解压后的体积超出处理上限。'))
        return
      }
      entries.set(path, entry)
      zip.readEntry()
    })
    zip.readEntry()
  })
}

export async function readZipEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  if (entry.uncompressedSize > maxDocument) throw new Error('EPUB 的单个文本条目超过 16 MiB。')
  if (entry.isEncrypted()) throw new Error('EPUB 条目已加密，无法读取。')
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value))
  })
  const chunks: Buffer[] = []
  let size = 0
  let checksum = 0
  for await (const chunk of stream) {
    const bytes = chunk as Buffer
    size += bytes.length
    if (size > entry.uncompressedSize || size > maxDocument) throw new Error('EPUB 条目的解压大小异常。')
    checksum = crc32(bytes, checksum)
    chunks.push(bytes)
  }
  if (size !== entry.uncompressedSize || checksum !== entry.crc32) {
    throw new Error('EPUB 条目的完整性校验失败。')
  }
  return Buffer.concat(chunks, size)
}
