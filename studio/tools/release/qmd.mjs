import Arborist from '@npmcli/arborist'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const studioRoot = fileURLToPath(new URL('../../', import.meta.url))
const extensionSource = fileURLToPath(new URL('../../extensions/qmd/', import.meta.url))
const platform = 'win32'
const arch = 'x64'

function platformCompatible(field, value) {
  if (!field?.length) return true
  if (field.includes('!' + value)) return false
  const allowed = field.filter(item => !item.startsWith('!'))
  return !allowed.length || allowed.includes(value) || allowed.includes('any')
}

export async function qmdPackageLocations(sourceRoot = studioRoot) {
  const tree = await new Arborist({ path: sourceRoot }).loadVirtual()
  const root = tree.edgesOut.get('@tobilu/qmd')?.to
  if (!root) throw new Error('Missing @tobilu/qmd in the Studio lockfile')
  const selected = new Map()
  const next = [root]
  while (next.length) {
    const node = next.pop()
    if (selected.has(node.location)) continue
    if (node.isLink || !node.location.startsWith('node_modules/')) {
      throw new Error('Unpackaged QMD dependency: ' + node.name)
    }
    selected.set(node.location, node)
    for (const edge of node.edgesOut.values()) {
      if (edge.dev) continue
      // The extension substitutes node:sqlite for this one edge via a scoped Node hook.
      if (node === root && edge.name === 'better-sqlite3') continue
      const dependency = edge.to
      if (!dependency) {
        if (!edge.optional) throw new Error('Unresolved QMD dependency: ' + edge.name)
        continue
      }
      const { os, cpu } = dependency.package
      const cpuBinary = edge.name.startsWith('@node-llama-cpp/')
      if (!platformCompatible(os, platform) || !platformCompatible(cpu, arch) ||
          (cpuBinary && edge.name !== '@node-llama-cpp/win-x64')) {
        if (!edge.optional) throw new Error('Incompatible QMD dependency: ' + edge.name)
        continue
      }
      next.push(dependency)
    }
  }
  return selected
}

async function copyPackage(sourceRoot, target, node) {
  const source = join(sourceRoot, node.location)
  if (!(await lstat(source)).isDirectory()) throw new Error('Invalid npm dependency: ' + node.location)
  const installed = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  if (installed.version !== node.version || installed.name !== node.package.name) {
    throw new Error('Installed package differs from lockfile: ' + node.location)
  }

  async function copyTree(from, to) {
    await mkdir(to, { recursive: true })
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || /\.map$/i.test(entry.name) ||
          (entry.isDirectory() && /^(?:tests?|__tests__|__fixtures__|fixtures|coverage)$/i.test(entry.name)) ||
          (basename(from) === 'prebuilds' && entry.isDirectory() && entry.name !== 'win32-x64') ||
          /\.(?:spec|test)\.[cm]?[jt]s$/i.test(entry.name)) continue
      // node-llama-cpp needs the packaged CPU binary and metadata, not a local build or source tarball.
      if (node.name === 'node-llama-cpp' && (
        from === source && entry.name === 'build' ||
        basename(from) === 'llama' && entry.name === 'gitRelease.bundle' ||
        basename(from) === 'llama' && ['llama.cpp', 'localBuilds'].includes(entry.name)
      )) continue
      const fromPath = join(from, entry.name)
      const toPath = join(to, entry.name)
      if (entry.isDirectory()) await copyTree(fromPath, toPath)
      else if (entry.isFile()) await copyFile(fromPath, toPath)
      else throw new Error('Invalid dependency entry: ' + fromPath)
    }
  }
  await copyTree(source, join(target, node.location))
}

async function hashFiles(root) {
  const files = Object.create(null)
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const relative = prefix + entry.name
      if (entry.isDirectory()) await walk(path, relative + '/')
      else if (entry.isFile()) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path)) hash.update(chunk)
        files[relative] = hash.digest('hex')
      } else {
        throw new Error('Invalid QMD extension file: ' + path)
      }
    }
  }
  await walk(root, '')
  return files
}

/** Stage the QMD closure from a clean npm ci tree, keeping Node's nested dependency resolution. */
export async function stageQmd({ target, trustPath, version, sourceRoot = studioRoot }) {
  if (!isAbsolute(target) || !isAbsolute(trustPath) || !isAbsolute(sourceRoot) ||
      typeof version !== 'string' || !version.trim()) {
    throw new Error('QMD staging requires absolute paths and the Studio version')
  }
  if (!(await lstat(target)).isDirectory() || (await readdir(target)).length) {
    throw new Error('QMD staging target must be an empty directory')
  }
  const packages = await qmdPackageLocations(sourceRoot)
  const qmd = packages.get('node_modules/@tobilu/qmd')
  if (qmd.version !== '2.9.0') throw new Error('QMD version requires a new SQLite compatibility check')
  // Verify the locked prebuilt native payloads before writing staged files.
  for (const required of [
    'node_modules/sqlite-vec-windows-x64/vec0.dll',
    'node_modules/@node-llama-cpp/win-x64/bins/win-x64/llama-addon.node',
  ]) {
    if (!(await lstat(join(sourceRoot, required)).catch(() => null))?.isFile()) {
      throw new Error('Missing Windows x64 QMD native file: ' + required)
    }
  }
  for (const node of packages.values()) await copyPackage(sourceRoot, target, node)
  for (const filename of ['entry.mjs', 'sqlite.mjs', 'llama-offline.mjs', 'README.md']) {
    await copyFile(join(extensionSource, filename), join(target, filename))
  }
  const manifest = { schema: 1, appVersion: version, version: qmd.version, platform, arch }
  await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  const files = await hashFiles(target)
  const temporaryTrust = join(dirname(trustPath), basename(trustPath) + '.' + randomUUID())
  await writeFile(temporaryTrust, JSON.stringify({ ...manifest, files }, null, 2) + '\n', { flag: 'wx' })
  await rename(temporaryTrust, trustPath)
}
