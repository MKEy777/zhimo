import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const slash = path => path.replaceAll(sep, '/')
export const pathId = path => createHash('sha256').update(path).digest('hex').slice(0, 20)
export const sha256 = /^[a-f0-9]{64}$/

export function relativePath(root, path) {
  const name = slash(relative(root, path))
  if (!name || name === '..' || name.startsWith('../') || isAbsolute(name)) return null
  return name
}

export function portableName(name) {
  return name.split('/').every(part =>
    part && part !== '.' && part !== '..' && part.normalize('NFC') === part &&
    !/[<>:"\\|?*\x00-\x1f\x7f]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
}

export async function checkedDirectory(path) {
  if (!isAbsolute(path) || /(?:^|[\\/])\.local(?:[\\/]|$)/i.test(path)) return false
  try {
    return (await lstat(path)).isDirectory() &&
      slash(await realpath(path)).toLowerCase() === slash(resolve(path)).toLowerCase()
  } catch {
    return false
  }
}

export async function* walk(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
  for (const entry of entries) {
    const name = prefix ? prefix + '/' + entry.name : entry.name
    yield [name, entry]
    if (entry.isDirectory() && portableName(name)) yield* walk(root, name)
  }
}

export async function fileHash(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
