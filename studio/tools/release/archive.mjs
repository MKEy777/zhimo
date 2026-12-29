import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, readdirSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import yazl from 'yazl'
import yauzl from 'yauzl'

export async function digest(file) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('hex')
}

export function files(root, prefix = '') {
  const entries = []
  for (const item of readdirSync(join(root, prefix), {withFileTypes: true})) {
    const name = prefix + item.name
    if (item.isDirectory()) entries.push(...files(root, name + '/'))
    else if (item.isFile()) entries.push(name)
    else throw Error('Unexpected link or device in staging area')
  }
  return entries.sort()
}

export async function archive(root, filename, folder) {
  const writer = new yazl.ZipFile()
  const done = pipeline(writer.outputStream, createWriteStream(filename, {flags:'wx'}))
  writer.on('error', err => writer.outputStream.destroy(err))
  const options = { mtime: new Date('2026-01-01T00:00:00Z'), mode: 0o100644 }
  for (const name of files(root)) writer.addFile(join(root, name), folder + '/' + name, options)
  writer.end()
  await done
}

export async function unpack(filename, output, folder, original) {
  const zip = await promisify(yauzl.open)(filename, {lazyEntries:true, strictFileNames:true})
  const pending = original && new Set(files(original))
  let count = 0, bytes = 0
  try {
    await new Promise((resolve, reject) => {
      zip.once('error', reject)
      zip.once('end', resolve)
      async function extract(item) {
        const name = item.fileName.slice(folder.length + 1)
        if (!item.fileName.startsWith(folder + '/') || !name || /[:\\]/.test(name) ||
          name.split('/').some(part => !part || /[. ]$/.test(part)) || (pending && !pending.delete(name)) ||
          (item.externalFileAttributes >>> 28) === 10) throw Error('Unexpected archive path')
        const file = join(output, name)
        if ((bytes += item.uncompressedSize) > 1024 ** 3 || ++count > 100000) throw Error('Archive too large')
        await mkdir(dirname(file), {recursive:true})
        const stream = await promisify(zip.openReadStream.bind(zip))(item)
        await pipeline(stream, createWriteStream(file, {flags:'wx'}))
        if (original && await digest(file) !== await digest(join(original, name))) throw Error('Archive mismatch: ' + name)
        zip.readEntry()
      }
      zip.on('entry', item => { extract(item).catch(reject) })
      zip.readEntry()
    })
  } finally { zip.close() }
  if (pending?.size) throw Error('Archive missing entries')
  return { count, bytes, compressed: (await stat(filename)).size, sha256: await digest(filename) }
}
