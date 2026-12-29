import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export interface QmdTrust {
  schema: 1
  appVersion: string
  version: string
  platform: 'win32'
  arch: 'x64'
  files: Record<string, string>
}

async function sha256(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function verifyExtension(
  root: string, trustPath: string, appVersion: string, signal?: AbortSignal,
): Promise<QmdTrust> {
  const trust = JSON.parse(await readFile(trustPath, 'utf8')) as QmdTrust
  if (trust.schema !== 1 || trust.platform !== process.platform || trust.arch !== process.arch ||
      trust.appVersion !== appVersion || typeof trust.version !== 'string' ||
      !trust.files || typeof trust.files !== 'object' || Array.isArray(trust.files)) {
    throw new Error('Incompatible QMD extension')
  }

  const pending = new Set(Object.keys(trust.files))
  const filePaths: string[] = []
  const expectedVersion = 'node_modules/@tobilu/qmd/package.json'
  if (!pending.has('entry.mjs') || !pending.has(expectedVersion) || !pending.has('manifest.json')) {
    throw new Error('Incomplete QMD manifest')
  }
  const directories = new Set<string>()
  for (const path of pending.keys()) {
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) directories.add(parts.slice(0, depth).join('/'))
  }

  async function verifyDirectory(relative: string) {
    signal?.throwIfAborted()
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? relative + '/' + entry.name : entry.name
      if (entry.isDirectory() && directories.has(path)) await verifyDirectory(path)
      else if (entry.isFile() && pending.delete(path)) filePaths.push(path)
      else {
        throw new Error('Unexpected QMD file')
      }
    }
  }
  await verifyDirectory('')
  if (pending.size) throw new Error('Missing QMD file')
  for (let offset = 0; offset < filePaths.length; offset += 16) {
    signal?.throwIfAborted()
    const batch = filePaths.slice(offset, offset + 16)
    const checks = await Promise.all(batch.map(async path => await sha256(join(root, path)) === trust.files[path]))
    if (checks.includes(false)) throw new Error('Damaged QMD file')
  }
  const metadata = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(join(root, expectedVersion), 'utf8'))
  if (metadata.schema !== 1 || metadata.appVersion !== appVersion || metadata.version !== trust.version ||
      metadata.platform !== trust.platform || metadata.arch !== trust.arch ||
      pkg.name !== '@tobilu/qmd' || pkg.version !== trust.version) {
    throw new Error('Incorrect QMD version')
  }
  return trust
}

export async function optionalDirectory(path: string) {
  try {
    const entry = await lstat(path)
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Invalid QMD directory')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
