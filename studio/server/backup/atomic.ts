import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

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
