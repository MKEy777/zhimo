import { open, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { allowedSource } from './source.mjs'
import { checkedDirectory, fileHash, pathId, portableName, relativePath, sha256, walk } from './compliance/tree.mjs'
import { gitleaksScan, gitleaksVersion, releaseCache } from './compliance/gitleaks.mjs'

const inventoryPath = {
  source: 'SOURCE.json',
  portable: '程序/licenses/FILE-INVENTORY.json',
  qmd: 'licenses/FILE-INVENTORY.json',
}
const common = ['THIRD-PARTY-NOTICES.txt', 'SBOM.cdx.json']
const required = {
  source: ['LICENSE', 'package.json', 'package-lock.json', 'server/main.ts'],
  portable: [...common, '知墨.exe', 'LICENSE', '版本信息.json', '使用说明.html', '隐私说明.html',
    '扩展/安装说明.txt', '程序/package.json', '程序/manifest.json', '程序/qmd-trust.json', '程序/runtime/LICENSE',
    '程序/runtime/node.exe', '程序/dist/index.html', '程序/build/server/main.js'],
  qmd: [...common, 'entry.mjs', 'sqlite.mjs', 'llama-offline.mjs', 'manifest.json', 'README.md'],
}
const sourceDirectories = /^(?:(?:web|shared|server|tests|skills|launcher)(?:\/.*)?|public|tools(?:\/(?:codex|library|release)(?:\/.*)?)?|extensions(?:\/qmd(?:\/.*)?)?|docs(?:\/(?:licenses|release)(?:\/.*)?)?)$/
const privateNames = /(?:^|\/)(?:\.(?:local|runtime|git|env(?:\.[^/]*)?|aws|ssh|npmrc|gitleaks(?:\.toml|ignore))|资料|credentials\.(?:json|ini|txt)|secrets\.(?:json|ini|txt)|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|config\.local\.[^/]+|thumbs\.db|desktop\.ini)(?:\/|$)/i
const privateExtensions = /\.(?:sqlite[\w.-]*|db(?:-(?:wal|shm|journal))?|bak|zmbak|zmbackup|pem|p12|pfx|ppk|key|log|gguf|epub|mobi|pdf|docx?|xlsx?)$/i
const licenseFile = /^(?:[\w@.+-]+\/)*(?:[\w@.+-]+\.(?:txt|json|md)|(?:[\w.-]+-)?(?:unlicense|licen[cs]e|copying|copyright|notice|third[-_ ]party[-_ ]notices?)(?:[_.-][\w.+-]+)?)$/i
const vendorName = /^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)+[^\\]+$/
const vendorDir = /^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*(?:node_modules(?:\/@[\w.-]+)?|node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/[^\\]+)?)$/
const assetName = /^assets\/[\w.-]+\.(?:m?js|css|woff2?|ttf|otf|png|svg|webp|wasm)$/
const bundledSource = 'liberation-fonts-1.07.4-1-src.tar.xz'
const bundledSourceHash = '96938a0437a73e215898e0475a0c00ea9e251547f7e69cd76012163bb16c7375'
const licenseArchive = '程序/licenses/assets/' + bundledSource

export function releasePathAllowed(kind, name, directory) {
  if (!portableName(name) || privateNames.test(name) || privateExtensions.test(name) ||
      (!directory && /(?:^|\/)(?:credentials|secrets)$/i.test(name))) return false
  if (kind === 'source') return directory ? sourceDirectories.test(name) : name === 'SOURCE.json' || allowedSource(name)
  if (!directory && required[kind].includes(name)) return true
  if (kind === 'portable' && !directory && name === '更新记录.md') return true
  const program = kind === 'portable' ? '程序/' : ''
  if (kind === 'portable' && directory && ['程序', '扩展', '程序/runtime', '程序/dist', '程序/dist/assets'].includes(name)) return true
  if (!name.startsWith(program)) return false
  const path = name.slice(program.length)
  if ((directory ? vendorDir : vendorName).test(path)) return true
  if (path === 'licenses' || path.startsWith('licenses/')) {
    if (name === licenseArchive) return !directory
    return directory || licenseFile.test(path.slice('licenses/'.length))
  }
  if (kind === 'qmd') return false
  if (/^(?:build|skills)(?:\/.*)?$/.test(path)) {
    return directory || /^(?:build\/.+\.js|skills\/.+\.md)$/.test(path)
  }
  if (path.startsWith('dist/')) {
    const asset = path.slice('dist/'.length)
    return !directory && (assetName.test(asset) || ['seal.svg', 'ocr-test.png'].includes(asset))
  }
  return false
}

class AuditError extends Error {
  constructor(kind, findings) {
    super('Release privacy audit rejected ' + kind + '\n' + findings.map(({ rule, fileId, line }) =>
      [rule, fileId, line].filter(Boolean).join(' ')).join('\n'))
    this.name = 'ReleaseAuditError'
    this.stack = this.name + ': ' + this.message
    this.findings = findings
  }
}

const pathPattern = /(?:\b[a-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'<>]{1,90}[\\/]+|(?:^|[\s"'=;(])\/(?:home|Users)\/[^/\s"'<>]{1,90}\/|(?:^|[\s"'=;(])\/root\/(?:\.(?:ssh|config|aws)|[^/\s"'<>]+\/))/i
const credentialPatterns = [
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/],
  ['credential-prefix', /\b(?:sk-(?:(?:proj|svcacct|ant-api03|or-v1)-)?[\w-]{20,}|(?:gh[pousr]_|github_pat_|xox[baprs]-|AIza)[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/],
  ['authorization-header', /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?\s*bearer\s+[\w./+~-]{16,}={0,2}/i],
  ['credential-url', /\b(?:https?|postgres(?:ql)?|mongodb(?:\+srv)?|mysql|redis):\/\/[^\s:/@]+:[^\s/@]+@/i],
  ['pi-restricted-oauth', /\bPI_GOOGLE_AI_ULTRA_CLIEN[T]\b/],
  ['p7-test-injection', /\b(?:ZHIMO_P7_AUDIT_(?:TE[S]T|INJEC[T])|ZHIMO_RELEASE_SECRET_TES[T])\b/],
]
const knownArchive = path => /\.(?:zip|tgz|gz|xz|bz2|7z|rar|bundle|tar)$/i.test(path)
const binarySignatures = [
  [Buffer.from('SQLite format 3\0'), 'database-payload'],
  [Buffer.from('ZMBAK001'), 'backup-payload'],
  [Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'archive-payload'],
  [Buffer.from([0x1f, 0x8b]), 'archive-payload'],
  [Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), 'archive-payload'],
  [Buffer.from('GGUF'), 'model-payload'],
  [Buffer.from('%PDF-'), 'document-payload'],
]
const expectedBinary = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pfb|bcmap|icc|wasm|node|exe|dll|lib|dat|so)$/i
const digestLine = /^\s*"(?:[^"\\]|\\.)+": "[a-f0-9]{64}",?\s*$/
const hashIndexes = new Set(Object.values(inventoryPath).concat('程序/qmd-trust.json'))

// Third-party or synthetic false positives are approved by exact file bytes, rule and line.
const reviewed = JSON.parse(await readFile(new URL('./compliance/reviewed-findings.json', import.meta.url), 'utf8'))
const reviewedRanges = JSON.parse(await readFile(new URL('./compliance/reviewed-ranges.json', import.meta.url), 'utf8'))

function digestRows(text, kind) {
  const value = JSON.parse(text)
  // Generated inventories use known key names and canonical formatting.
  if (text.trimEnd() !== JSON.stringify(value, null, 2) || !value.files ||
      typeof value.files !== 'object' || Array.isArray(value.files)) return new Map()
  const lines = text.split('\n')
  const first = lines.indexOf('  "files": {') + 1
  if (first < 1) return new Map()
  const rows = new Map()
  Object.entries(value.files).forEach(([path, hex], index) => {
    const line = first + index
    if (releasePathAllowed(kind, path, false) && typeof hex === 'string' && sha256.test(hex) && digestLine.test(lines[line])) {
      rows.set(line + 1, lines[line])
    }
  })
  return rows
}

function inspectText(bytes, path, add) {
  const enc = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
    bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  const text = new TextDecoder(enc).decode(bytes)
  const binary = enc === 'utf-8' && bytes.includes(0)
  if (binary && !expectedBinary.test(path)) add('unexpected-binary', path)
  if (binary) return
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (pathPattern.test(line.replaceAll('\\\\', '\\'))) add('personal-path', path, index + 1)
    for (const [rule, pattern] of credentialPatterns) {
      if (rule === 'pi-restricted-oauth' && !/^程序\/.+\.[cm]?js$/.test(path)) continue
      if (pattern.test(line)) add(rule, path, index + 1)
    }
  }
}

export async function auditTree({ target, kind }) {
  if (!Object.hasOwn(inventoryPath, kind) || !(await checkedDirectory(target))) {
    throw Error('Release audit requires a real staging directory and known package kind')
  }
  const cache = releaseCache()
  if (resolve(target) === cache || relativePath(target, cache)) {
    throw Error('Release audit cache must be outside the staged tree')
  }
  const findings = []
  const candidates = []
  const names = new Set()
  const add = (rule, path, line) => findings.push({ rule, fileId: pathId(path), ...(line && { line }) })
  const reject = () => { if (findings.length) throw new AuditError(kind, findings) }
  try {
    for await (const [path, entry] of walk(target)) {
      const key = path.toUpperCase()
      if (names.has(key)) add('windows-path-collision', path)
      names.add(key)
      if (!entry.isFile() && !entry.isDirectory()) add('non-regular-entry', path)
      if (!releasePathAllowed(kind, path, entry.isDirectory())) add('outside-allowlist', path)
      if (knownArchive(path) && (kind !== 'portable' || path !== licenseArchive)) add('unexpected-archive', path)
      reject()
      if (entry.isFile()) candidates.push(path)
    }
    for (const path of [...required[kind], inventoryPath[kind]]) {
      if (!candidates.includes(path)) add('missing-required-file', path)
    }
    reject()
    const inventory = JSON.parse(await readFile(join(target, inventoryPath[kind]), 'utf8'))
    const expected = inventory.files
    if (!expected || typeof expected !== 'object' || Array.isArray(expected) ||
        !/^[a-f0-9]{40}$/.test(inventory.commit) || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(inventory.version) ||
        (kind !== 'source' && (inventory.schema !== 1 || inventory.kind !== kind))) {
      add('invalid-inventory', inventoryPath[kind])
      reject()
    }
    const scanned = new Map()
    const deferred = []
    const addContent = (rule, path, line) => deferred.push({ rule, path, line })
    for (const path of candidates) {
      const full = join(target, path)
      const digest = await fileHash(full)
      scanned.set(path, digest)
      if (path !== inventoryPath[kind] && (!Object.hasOwn(expected, path) || !sha256.test(expected[path]) || digest !== expected[path])) {
        add('inventory-file-mismatch', path)
      }
      if (path === licenseArchive) {
        if (digest !== bundledSourceHash) add('pinned-source-mismatch', path)
        continue
      }
      const handle = await open(full)
      try {
        const sample = Buffer.alloc(32)
        await handle.read(sample, 0, sample.length, 0)
        for (const [signature, rule] of binarySignatures) {
          if (sample.subarray(0, signature.length).equals(signature)) add(rule, path)
        }
        // Known vendor binaries are provenance-checked by the exported inventory.
        if (!expectedBinary.test(path)) inspectText(await handle.readFile(), path, addContent)
      } finally {
        await handle.close()
      }
    }
    for (const path of Object.keys(expected)) {
      if (path === inventoryPath[kind] || !scanned.has(path)) add('inventory-extra-entry', path)
    }
    reject()
    const approved = (rule, path, line) => reviewed.some(item =>
      item.rule === rule && item.path === path && item.sha256 === scanned.get(path) && item.lines.includes(line))
    for (const { rule, path, line } of deferred) {
      if (!approved(rule, path, line)) add(rule, path, line)
    }
    const hashLines = new Map()
    const rangeLines = new Map()
    for (const { File, StartLine: line, EndLine: end, StartColumn: from, EndColumn: to, RuleID } of await gitleaksScan(target)) {
      const path = typeof File === 'string' && relativePath(target, resolve(target, File))
      if (!scanned.has(path) || !Number.isSafeInteger(line) || line < 1 || !/^[\w-]+$/.test(RuleID)) {
        throw Error('Invalid Gitleaks report entry')
      }
      if (RuleID === 'generic-api-key' && end === line && hashIndexes.has(path)) {
        if (!hashLines.has(path)) {
          const text = await readFile(join(target, path), 'utf8')
          hashLines.set(path, digestRows(text, path === '程序/qmd-trust.json' ? 'qmd' : kind))
        }
        if (hashLines.get(path).has(line)) continue
      }
      const rule = 'gitleaks/' + RuleID
      const range = reviewedRanges.find(item => item.rule === rule && item.path === path)
      if (range && end === line && Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 3 && to >= from) {
        if (!rangeLines.has(path)) rangeLines.set(path, (await readFile(join(target, path), 'utf8')).split(/\r?\n/))
        const bytes = Buffer.from(rangeLines.get(path)[line - 1] ?? '')
        // Gitleaks 8.30.1 starts one byte into the filename and ends at the
        // comma. Reconstruct the full quoted entry and verify its actual asset.
        const entry = bytes.subarray(from - 3, to).toString('utf8')
        if (range.matches.some(({ file, sha256 }) =>
          entry === `"${file}":"${sha256}",` &&
          scanned.get(`程序/node_modules/@earendil-works/pi-ai/dist/providers/data/${file}`) === sha256
        )) continue
      }
      if (!approved(rule, path, line)) add(rule, path, line)
    }
    reject()
    return { kind, files: candidates.length, gitleaks: gitleaksVersion }
  } catch (error) {
    if (error instanceof AuditError) throw error
    // Filesystem errors and scanner stderr may contain local paths or source fragments.
    const rule = /^Pinned release asset|^Could not extract|^No pinned Gitleaks|^Gitleaks scan|^Invalid Gitleaks|^Incomplete Gitleaks/.test(error.message)
      ? 'scanner-unavailable-or-invalid-report' : 'audit-input-unreadable'
    add(rule, inventoryPath[kind])
    reject()
  }
}
