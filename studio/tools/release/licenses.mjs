import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import parseSpdx from 'spdx-expression-parse'
import { checkedDirectory, fileHash, portableName, relativePath, walk } from './compliance/tree.mjs'
import { pinnedDownload, releaseCache } from './compliance/gitleaks.mjs'
import { addReviewedAssets, missingNotices, normalizeLicense } from './compliance/licenses-data.mjs'
import { releasePathAllowed } from './audit.mjs'

const studio = fileURLToPath(new URL('../../', import.meta.url))
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
const noticeName = /^(?:unlicense(?:[.-].*)?|licen[cs]es?(?:[_.-].*)?|copy(?:ing|right)(?:[_.-].*)?|notice(?:[_.-].*)?|third[-_ ]party[-_ ](?:notices?|licen[cs]es?)(?:[_.-].*)?)$/i
const licenseRoot = {
  portable: '程序/licenses',
  qmd: 'licenses',
}
const npmRef = (name, version) => 'pkg:npm/' + name.split('/').map(encodeURIComponent).join('/') + '@' + encodeURIComponent(version)
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)*$/i
const namePattern = /^(?:@[\w.-]+\/)?[\w.-]+$/
const locationPattern = /^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/

async function licenseFiles(directory, prefix = '') {
  const copies = []
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    if (!noticeName.test(entry.name) && prefix === '') continue
    const path = prefix + entry.name
    if (!portableName(path) || !entry.isFile() && !entry.isDirectory()) throw Error('Unexpected dependency license entry')
    if (entry.isDirectory()) copies.push(...await licenseFiles(directory, path + '/'))
    else copies.push(path)
  }
  return copies.sort()
}

function packageLocation(path, program, sourceRoot) {
  const installed = relativePath(program, path)
  const bundled = installed ? null : relativePath(sourceRoot, path)
  const location = installed || bundled
  if (!location || !locationPattern.test(location)) throw Error('Dependency directory is outside the installed and bundled inventories')
  return { location, installed: !!installed }
}

function expression(value) {
  parseSpdx(value)
  return [{ expression: value }]
}

function repositoryUrl(value) {
  if (typeof value !== 'string') value = value?.url
  if (typeof value !== 'string') return null
  const url = value.replace(/^git\+/, '').replace(/^git:\/\//, 'https://')
    .replace(/^github:/, 'https://github.com/')
  return /^https:\/\/[\w.-]+\/[\w./@-]+$/.test(url) ? url : null
}

function lockHashes(pinned) {
  const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(pinned.integrity ?? '')
  return match ? [{ alg: 'SHA-512', content: Buffer.from(match[1], 'base64').toString('hex') }] : undefined
}

export async function writeLicenses({ target, kind, version, commit, packages, sourceRoot = studio }) {
  if (!Object.hasOwn(licenseRoot, kind) || !versionPattern.test(version) || !/^[a-f0-9]{40}$/.test(commit) ||
      !Array.isArray(packages) || !packages.length || !(await checkedDirectory(target)) || !(await checkedDirectory(sourceRoot))) {
    throw Error('Invalid release license inventory arguments')
  }
  const program = kind === 'portable' ? join(target, '程序') : target
  const dir = join(target, licenseRoot[kind])
  for await (const [path, entry] of walk(target)) {
    if (!releasePathAllowed(kind, path, entry.isDirectory()) || !entry.isDirectory() && !entry.isFile()) {
      throw Error('Review staged package structure before writing licenses')
    }
  }
  const lock = (await json(join(sourceRoot, 'package-lock.json'))).packages
  const application = await json(join(sourceRoot, 'package.json'))
  if (application.license !== 'MIT' || application.version !== version) throw Error('Unexpected Studio version or license')
  const review = []
  const entries = new Map()
  const components = new Map()
  const dependencies = new Map()
  const copies = new Map()

  async function add({ name, version, license, type = 'library', ref, purl, source, url, hashes, files = [], properties = [], extra = {} }) {
    let licenses
    try { licenses = expression(license) } catch { throw Error('Unsupported SPDX expression for ' + name + '@' + version) }
    const previous = components.get(ref)
    if (previous && previous.licenses[0].expression !== license) throw Error('Conflicting licenses for ' + name + '@' + version)
    const externalReferences = []
    if (source) externalReferences.push({ type: 'vcs', url: source })
    if (url) externalReferences.push({ type: 'distribution', url })
    const component = previous ?? {
      type, name, version, 'bom-ref': ref, ...(purl && { purl }), licenses,
      ...(hashes && { hashes }), ...(externalReferences.length && { externalReferences }), ...extra,
    }
    if (!component.properties) component.properties = []
    component.properties.push(...properties)
    for (const [relative, file] of files) {
      const existing = copies.get(relative)
      if (existing && existing !== file && await fileHash(existing) !== await fileHash(file)) {
        throw Error('Conflicting license evidence for ' + name + '@' + version)
      }
      copies.set(relative, file)
      if (!component.properties.some(item => item.name === 'zhimo:notice' && item.value === relative)) {
        component.properties.push({ name: 'zhimo:notice', value: relative })
      }
    }
    components.set(ref, component)
    if (!dependencies.has(ref)) dependencies.set(ref, new Set())
    return ref
  }

  for (const path of [...new Set(packages)].sort()) {
    if (!(await checkedDirectory(path))) throw Error('Invalid dependency directory')
    const { location, installed } = packageLocation(path, program, sourceRoot)
    if (!installed && kind !== 'portable') throw Error('Unexpected browser dependency in QMD')
    const pkg = await json(join(path, 'package.json'))
    const { name, version } = pkg
    if (!namePattern.test(name) || !versionPattern.test(version)) throw Error('Invalid dependency name or version')
    const pinned = lock?.[location]
    if (!pinned || pinned.version !== version || name !== (pinned.name ?? location.split('node_modules/').at(-1))) {
      throw Error('Exported dependency differs from the lockfile: ' + name + '@' + version)
    }
    const key = name + '@' + version
    const ref = npmRef(name, version)
    const license = normalizeLicense(key, pkg.license, review)
    const prefix = 'npm/' + key + '/'
    let files = (await licenseFiles(path)).map(file => [prefix + file, join(path, file)])
    if (!files.length) {
      const fallback = missingNotices[key]
      if (!fallback) throw Error('Missing license evidence: ' + key)
      files = fallback.map(file => [prefix + basename(file), join(sourceRoot, 'docs/licenses', file)])
      review.push(key + ' 缺少随 npm 包发布的许可文件，已采用匹配版本的上游许可文本。')
    }
    if (name === 'khroma' && !/Fabio Spampinato[\s\S]*Permission is hereby granted/.test(await readFile(files[0][1], 'utf8'))) {
      throw Error('khroma license differs from reviewed upstream text')
    }
    await add({ name, version, license, ref, purl: ref, source: repositoryUrl(pkg.repository),
      url: /^https:\/\/registry\.npmjs\.org\/[\w@./%-]+$/.test(pinned.resolved) ? pinned.resolved : null,
      hashes: lockHashes(pinned), files,
      properties: [{ name: installed ? 'zhimo:installed-path' : 'zhimo:bundled-package', value: location }],
    })
    entries.set((installed ? 'installed:' : 'bundle:') + location, { ref, pkg, path, location, installed })
  }

  // Keep the exact Node resolution topology, including nested duplicate versions.
  for (const { ref, pkg, location, installed } of entries.values()) {
    const names = new Set(Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }))
    for (const name of names) {
      let parent = location
      while (true) {
        const child = (parent ? parent + '/' : '') + 'node_modules/' + name
        const entry = entries.get((installed ? 'installed:' : 'bundle:') + child)
        if (entry && entry.ref !== ref) {
          dependencies.get(ref).add(entry.ref)
          break
        }
        if (!parent) break
        parent = parent.slice(0, Math.max(0, parent.lastIndexOf('/node_modules/')))
      }
    }
  }

  const doc = file => join(sourceRoot, 'docs/licenses', file)
  const archive = async (name, url, hash) => {
    const cache = releaseCache()
    await mkdir(cache, { recursive: true })
    return pinnedDownload(url, join(cache, name), hash)
  }
  await addReviewedAssets({ kind, entries: [...entries.values()], add, program, doc, archive, review, dependencies })

  // Resolve all evidence before writing release outputs.
  for (const path of copies.values()) {
    if (!(await lstat(path)).isFile() || !(await lstat(path)).size) throw Error('Missing or empty release license evidence')
  }
  if (!(await readFile(join(sourceRoot, 'LICENSE'), 'utf8')).startsWith('MIT License')) throw Error('Studio MIT text missing')
  copies.set('ZHIMO-LICENSE.txt', join(sourceRoot, 'LICENSE'))
  await mkdir(dir, { recursive: true })
  for (const [path, file] of copies) {
    const destination = join(dir, path)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(file, destination)
  }
  const sorted = [...components.values()].sort((a, b) => a['bom-ref'] < b['bom-ref'] ? -1 : 1)
  for (const item of sorted) if (!item.properties.length) delete item.properties
  const rootRef = 'pkg:generic/zhimo-studio-' + kind + '@' + version
  const bom = {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: { component: {
      type: 'application', name: 'zhimo-studio-' + kind, version, 'bom-ref': rootRef, purl: rootRef,
      licenses: [{ license: { id: 'MIT' } }], properties: [{ name: 'zhimo:source-commit', value: commit }],
    } },
    components: sorted,
    dependencies: [{ ref: rootRef, dependsOn: sorted.map(item => item['bom-ref']) },
      ...sorted.map(item => ({ ref: item['bom-ref'], dependsOn: [...dependencies.get(item['bom-ref'])].sort() }))],
  }
  await writeJson(join(target, 'SBOM.cdx.json'), bom)
  const notices = [
    '知墨第三方许可清单', '发行包 ' + kind + ' ' + version, '源码提交 ' + commit,
    '知墨本项目采用 MIT。许可正文与来源记录位于 ' + licenseRoot[kind] + '/。',
    '', '已复核事项', ...new Set(review), '', '随包组件与许可',
    ...sorted.flatMap(item => [
      item.name + ' ' + item.version + '  [' + item.licenses[0].expression + ']',
      ...(item.externalReferences ?? []).map(source => '  ' + source.type + ' ' + source.url),
      ...(item.properties ?? []).filter(property => property.name === 'zhimo:notice')
        .map(property => '  ' + licenseRoot[kind] + '/' + property.value),
    ]),
  ]
  await writeFile(join(target, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n') + '\n', 'utf8')
  const files = Object.create(null)
  const index = licenseRoot[kind] + '/FILE-INVENTORY.json'
  for await (const [path, item] of walk(target)) {
    if (!releasePathAllowed(kind, path, item.isDirectory()) || !item.isDirectory() && !item.isFile()) {
      throw Error('Non-portable release entry')
    }
    if (item.isFile() && path !== index) files[path] = await fileHash(join(target, path))
  }
  await writeJson(join(target, index), { schema: 1, kind, version, commit, files })
  return { components: sorted.length, files: Object.keys(files).length }
}
