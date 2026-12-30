import { createRequire } from 'node:module'
import type { Readable } from 'node:stream'

interface ZipOptions {
  mtime?: Date
  mode?: number
}

interface ZipWriter {
  outputStream: Readable
  addBuffer(buffer: Buffer, metadataPath: string, options?: ZipOptions): void
  addEmptyDirectory(metadataPath: string, options?: ZipOptions): void
  end(): void
  on(event: 'error', listener: (error: Error) => void): void
}

const require = createRequire(import.meta.url)
const { ZipFile } = require('yazl') as { ZipFile: new () => ZipWriter }

export interface ZipEntry {
  path: string
  text?: string
  directory?: boolean
}

const exportedAt = new Date('2026-01-01T00:00:00Z')

/** Pack already-sanitized relative paths. Callers must not pass absolute paths or "..". */
export function writeZip(entries: ZipEntry[]): Promise<Buffer> {
  const zip = new ZipFile()
  const chunks: Buffer[] = []
  let settled = false
  let fail: (error: unknown) => void = () => {}
  const done = new Promise<Buffer>((resolve, reject) => {
    fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error instanceof Error ? error : new Error('研究资料暂时无法导出，请稍后再试。'))
    }
    zip.outputStream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    zip.outputStream.on('error', fail)
    zip.outputStream.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    zip.on('error', fail)
  })
  try {
    for (const entry of entries) {
      if (entry.directory) zip.addEmptyDirectory(entry.path, { mtime: exportedAt, mode: 0o040755 })
      else zip.addBuffer(Buffer.from(entry.text ?? '', 'utf8'), entry.path, { mtime: exportedAt, mode: 0o100644 })
    }
    zip.end()
  } catch (error) {
    fail(error)
  }
  return done
}
