import { createHash } from 'node:crypto'
import { lstat, open, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { releasePathAllowed } from './audit.mjs'
import { checkedDirectory, fileHash, pathId, portableName, relativePath, sha256, walk } from './compliance/tree.mjs'

const indexes = {
  source: 'SOURCE.json',
  portable: '程序/licenses/FILE-INVENTORY.json',
  qmd: 'licenses/FILE-INVENTORY.json',
}
const licenseScript = 'tools/release/licenses.mjs'
const stageScript = 'tools/release/stage.mjs'
const sbomPath = 'SBOM.cdx.json'
const npmLocation = /^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/
const npmFile = /^((?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+)\/(.+)$/
const componentRef = /^pkg:(?:npm|generic)\/[\w.%@/-]+@[a-z0-9.%+-]+$/i
const bundleEntry = 'dist/index.html'
const chunk = /^dist\/assets\/[\w.-]+-[\w-]{8}\.(?:m?js|css)$/
const assetToken = /[\w.-]+\.(?:m?js|css|woff2?|ttf|otf|png|svg|webp|wasm)\b/g

function review(reason, path) {
  throw Error('Release inventory requires review (' + reason + ')' + (path ? ' file ' + pathId(path) : ''))
}

const repository = path => ({ type: 'repository', path })
const generated = (path, evidence) => ({ type: 'generated', path, ...(evidence && { evidence }) })
const component = (refs, path) => ({ type: 'component', refs: [...refs].sort(), path, evidence: sbomPath })
const record = (source, purpose) => ({ source, purpose })
const validVersion = version => typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)*$/i.test(version)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function json(target, paths, name) {
  if (!paths.has(name)) review('missing metadata', name)
  try { return JSON.parse(await readFile(join(target, name), 'utf8')) }
  catch { review('invalid metadata', name) }
}

function sourcePurpose(path) {
  const [area] = path.split('/')
  return {
    server: '服务端源码',
    web: '浏览器界面源码及样式',
    shared: '前后端共用协议与逻辑',
    launcher: 'Windows 便携启动器源码',
    skills: '内置技能及参考资料',
    tests: '自动化回归',
    tools: '开发、验收与发行工具',
    extensions: '可选检索扩展源码',
    docs: '产品、发行及许可证文档',
    public: '内置静态资源',
    LICENSE: '项目许可证',
    'package-lock.json': '锁定 npm 依赖',
    'package.json': '构建入口及依赖声明',
    'index.html': '前端构建入口',
    'launch.ps1': '从源码启动',
  }[area] ?? (path.endsWith('.md') ? '项目文档' : '项目配置')
}

const portableFiles = new Map([
  ['LICENSE', record(repository('LICENSE'), '项目许可证')],
  ['使用说明.html', record(repository('docs/release/使用说明.html'), '用户使用说明')],
  ['隐私说明.html', record(repository('docs/release/隐私说明.html'), '用户隐私说明')],
  ['更新记录.md', record(repository('CHANGELOG.md'), '版本更新记录')],
  ['扩展/安装说明.txt', record(generated(stageScript), '可选 QMD 扩展安装说明')],
  ['知墨.exe', record(generated('tools/release/launcher.mjs', '程序/manifest.json'), 'Windows x64 便携启动器')],
  ['版本信息.json', record(generated(stageScript), '发行版本、源码提交及组件摘要')],
  ['程序/manifest.json', record(generated(stageScript), '运行时版本及锁文件、启动器摘要')],
  ['程序/qmd-trust.json', record(generated('tools/release/qmd.mjs', '程序/manifest.json'), '可选 QMD 扩展的版本和完整性校验')],
  ['程序/package.json', record(repository('package.json'), '包版本、Node 模块配置和依赖声明')],
  ['程序/dist/index.html', record({ ...generated('vite.config.ts'), input: 'index.html' }, '浏览器应用入口')],
  ['程序/dist/ocr-test.png', record(repository('public/ocr-test.png'), 'OCR 本机测试图片')],
  ['程序/dist/seal.svg', record(repository('public/seal.svg'), '知墨应用标识')],
  ['程序/build/server/startup.js', record(generated('tools/release/startup.mjs', sbomPath), '服务端启动依赖的合并模块')],
])

const qmdFiles = new Map([
  ['entry.mjs', 'QMD 检索扩展入口'],
  ['sqlite.mjs', '适配随包 Node.js 的 SQLite 接口'],
  ['llama-offline.mjs', '约束本地 CPU 模型加载'],
  ['README.md', 'QMD 扩展说明'],
])

function dependencyPurpose(path) {
  if (/^pdfjs-dist\/(?:legacy\/build\/)?pdf\.worker\.mjs$/.test(path)) return 'PDF 解析工作线程'
  if (/^pdfjs-dist\/cmaps\/.+\.bcmap$/.test(path)) return 'PDF 字符映射'
  if (/^pdfjs-dist\/iccs\/.+\.icc$/.test(path)) return 'PDF 色彩配置'
  if (/^pdfjs-dist\/wasm\/.+\.wasm$/.test(path)) return 'PDF 解码 WebAssembly'
  if (/\.(?:ttf|otf|woff2?|pfb)$/i.test(path)) return '随包字体'
  if (/\.(?:node|dll|exe|lib)$/i.test(path)) return 'Windows x64 原生组件'
  if (/(?:^|\/)(?:unlicense|licen[cs]e|copying|copyright|(?:third[-_ ]party[-_ ])?notices?)(?:[_.-]|$)/i.test(path))
    return '依赖许可证或声明'
  if (/\.(?:md|txt|rst)$/i.test(path)) return '依赖文档或文本资源'
  if (/\.[cm]?js$/i.test(path)) return '依赖运行模块'
  return '依赖运行所需的元数据或资源'
}

// Follow references from the generated HTML instead of accepting arbitrary files with chunk-like names.
async function bundlePaths(target, paths) {
  const prefix = '程序/dist/assets/'
  const reached = new Map()
  const pending = [bundleEntry]
  for (const from of pending) {
    if (!paths.has('程序/' + from)) review('missing Vite output', '程序/' + from)
    let text
    try { text = await readFile(join(target, '程序', from), 'utf8') }
    catch { review('unreadable Vite output', '程序/' + from) }
    for (const [name] of text.matchAll(assetToken)) {
      const to = 'dist/assets/' + name
      if (to === from || reached.has(to) || !paths.has(prefix + name)) continue
      reached.set(to, '程序/' + from)
      if (chunk.test(to)) pending.push(to)
    }
  }
  return reached
}

async function componentPaths({ target, paths, kind, version, commit }) {
  const bom = await json(target, paths, sbomPath)
  const app = bom?.metadata?.component
  if (bom?.bomFormat !== 'CycloneDX' || app?.name !== 'zhimo-studio-' + kind || app?.version !== version ||
      !Array.isArray(app.properties) || !app.properties.some(p => p?.name === 'zhimo:source-commit' && p.value === commit) ||
      !Array.isArray(bom.components)) review('SBOM release identity mismatch', sbomPath)
  const prefix = kind === 'portable' ? '程序/' : ''
  const assets = new Map(), installed = new Map(), notices = new Map()
  const seen = new Set()
  const assign = (map, path, ref) => {
    if (!map.has(path)) map.set(path, new Set())
    map.get(path).add(ref)
  }
  for (const item of bom.components) {
    const ref = item?.['bom-ref']
    if (typeof ref !== 'string' || !componentRef.test(ref) || seen.has(ref) ||
        (item.properties !== undefined && !Array.isArray(item.properties))) review('invalid SBOM component', sbomPath)
    seen.add(ref)
    for (const prop of item.properties ?? []) {
      const { name, value } = prop ?? {}
      if (!['zhimo:installed-path', 'zhimo:asset', 'zhimo:notice', 'zhimo:bundled-package'].includes(name)) continue
      if (typeof value !== 'string' || !portableName(value)) review('invalid SBOM relative path', sbomPath)
      if (name === 'zhimo:bundled-package') {
        if (kind !== 'portable' || !npmLocation.test(value)) review('invalid browser dependency', sbomPath)
      } else if (name === 'zhimo:installed-path' && npmLocation.test(value)) {
        if (!ref.startsWith('pkg:npm/') || installed.has(value)) review('ambiguous installed package', sbomPath)
        const pkg = await json(target, paths, prefix + value + '/package.json')
        if (pkg?.name !== item.name || pkg?.version !== item.version) review('package and SBOM identity mismatch', prefix + value)
        installed.set(value, ref)
      } else {
        if (name === 'zhimo:installed-path' &&
            (kind !== 'portable' || value !== 'runtime/node.exe' || !ref.startsWith('pkg:generic/nodejs@'))) {
          review('unattributed installed asset', sbomPath)
        }
        if (name === 'zhimo:asset' && !npmFile.test(value) && !value.startsWith('dist/assets/')) {
          review('unattributed SBOM asset', sbomPath)
        }
        const path = prefix + (name === 'zhimo:notice' ? 'licenses/' : '') + value
        if (!paths.has(path)) review('SBOM references a missing file', path)
        if (name === 'zhimo:notice') assign(notices, path, ref)
        else assign(assets, path, ref)
      }
    }
  }
  return { assets, installed, notices }
}

function attribution(path, kind, owners, browser) {
  if (path === indexes[kind]) {
    return record(generated(kind === 'source' ? 'tools/release/source.mjs' : licenseScript), '归档内文件摘要清单')
  }
  if (kind === 'source') return record(repository(path), sourcePurpose(path))
  if (path === sbomPath || path === 'THIRD-PARTY-NOTICES.txt') {
    return record(generated(licenseScript), path === sbomPath ? 'CycloneDX 组件及上游来源清单' : '第三方许可与来源说明')
  }
  const prefix = kind === 'portable' ? '程序/' : ''
  if (path === prefix + 'licenses/ZHIMO-LICENSE.txt') return record(repository('LICENSE'), '项目许可证')
  if (owners.notices.has(path)) {
    const source = component(owners.notices.get(path), path)
    if (path.endsWith('/liberation-fonts-1.07.4-1-src.tar.xz')) {
      return record({ ...source, evidence: prefix + 'licenses/assets/liberation-source.txt' }, 'Liberation Sans 对应源码归档')
    }
    return record(source, '组件许可证、声明或上游来源凭据')
  }
  const relative = path.slice(prefix.length)
  if (owners.assets.has(path)) {
    const refs = owners.assets.get(path)
    const source = component(refs, relative)
    const dependency = npmFile.exec(relative)
    if (dependency) {
      const ref = owners.installed.get(dependency[1])
      if (!ref) review('unattributed installed package', path)
      source.refs = [...new Set([...source.refs, ref])].sort()
    }
    return record(source, relative === 'runtime/node.exe' ? 'Windows x64 Node.js 运行时'
      : dependencyPurpose(dependency ? dependency[1].split('node_modules/').at(-1) + '/' + dependency[2] : relative))
  }
  const dependency = npmFile.exec(relative)
  if (dependency) {
    const ref = owners.installed.get(dependency[1])
    if (!ref) review('unattributed installed package', path)
    return record(component([ref], dependency[2]), dependencyPurpose(dependency[1].split('node_modules/').at(-1) + '/' + dependency[2]))
  }
  if (kind === 'qmd') {
    if (qmdFiles.has(path)) return record(repository('extensions/qmd/' + path), qmdFiles.get(path))
    if (path === 'manifest.json') return record(generated('tools/release/qmd.mjs'), 'QMD 版本及运行平台声明')
  } else {
    if (portableFiles.has(path)) return portableFiles.get(path)
    if (path === '程序/runtime/LICENSE' && owners.assets.has('程序/runtime/node.exe')) {
      return record(component(owners.assets.get('程序/runtime/node.exe'), 'LICENSE'), '随包 Node.js 许可证')
    }
    if (relative.startsWith('skills/') && releasePathAllowed('source', relative, false)) {
      return record(repository(relative), '内置技能及参考资料')
    }
    if (/^build\/(?:server|shared)\/.+\.js$/.test(relative)) {
      const input = relative.slice('build/'.length, -3) + '.ts'
      if (releasePathAllowed('source', input, false)) {
        return record({ ...generated('tsconfig.server.json'), input },
          input === 'server/sample.ts' ? '公版试读卷及配套示例' : '编译后的服务端或共享模块')
      }
    }
    if (chunk.test(relative) && browser.has(relative)) {
      return record({ ...generated('vite.config.ts', sbomPath), referencedBy: browser.get(relative) },
        relative.endsWith('.css') ? '浏览器界面样式分块' : '浏览器运行代码分块')
    }
  }
  review('unattributed file', path)
}

export async function writeInventory({ target, kind, output, version, commit, worktree, stats }) {
  if (!Object.hasOwn(indexes, kind) || !validVersion(version) || typeof commit !== 'string' ||
      !/^[a-f0-9]{40}$/.test(commit) || typeof worktree !== 'boolean' ||
      !['count', 'bytes', 'compressed'].every(field => Number.isSafeInteger(stats?.[field]) && stats[field] > 0) ||
      typeof stats.sha256 !== 'string' || !sha256.test(stats.sha256) ||
      typeof target !== 'string' || !target || typeof output !== 'string' || !output) review('invalid arguments')
  target = resolve(target)
  output = resolve(output)
  if (!(await checkedDirectory(target)) || !(await checkedDirectory(output)) ||
      target.toLowerCase() === output.toLowerCase() || relativePath(target.toLowerCase(), output.toLowerCase())) {
    review('invalid input or output directory')
  }
  const paths = new Set()
  const names = new Set()
  try {
    for await (const [path, entry] of walk(target)) {
      const key = path.toUpperCase()
      if (names.has(key) || (!entry.isFile() && !entry.isDirectory()) ||
          !releasePathAllowed(kind, path, entry.isDirectory())) review('unexpected archive entry', path)
      names.add(key)
      if (entry.isFile()) paths.add(path)
    }
  } catch (error) {
    if (error.code) review('archive tree unreadable')
    throw error
  }
  const index = await json(target, paths, indexes[kind])
  if (index?.version !== version || index?.commit !== commit || !isObject(index.files) ||
      (kind === 'source' ? index.worktree !== worktree : index.schema !== 1 || index.kind !== kind)) {
    review('archive file index identity mismatch', indexes[kind])
  }
  for (const path of Object.keys(index.files)) {
    if (!paths.has(path) || path === indexes[kind]) review('archive file index has extra entry', path)
  }
  if (paths.size !== stats.count) review('archive file count mismatch')
  if (kind === 'portable') {
    const path = '程序/manifest.json'
    const program = await json(target, paths, path)
    if (program?.version !== version || program?.commit !== commit || program?.worktree !== worktree) {
      review('portable release identity mismatch', path)
    }
  }
  const owners = kind === 'source' ? null : await componentPaths({ target, paths, kind, version, commit })
  const browser = kind === 'portable' ? await bundlePaths(target, paths) : null
  const files = []
  let total = 0
  for (const path of [...paths].sort()) {
    const origin = attribution(path, kind, owners, browser)
    let bytes, hash
    try {
      const disk = join(target, path)
      const meta = await lstat(disk)
      if (!meta.isFile()) review('non-regular file', path)
      bytes = meta.size
      hash = await fileHash(disk)
    } catch (error) {
      if (error.code) review('archive file unreadable', path)
      throw error
    }
    if (path !== indexes[kind] && (!Object.hasOwn(index.files, path) || index.files[path] !== hash)) {
      review('archive file digest mismatch', path)
    }
    total += bytes
    files.push({ path, source: origin.source, bytes, purpose: origin.purpose, sha256: hash })
  }
  if (total !== stats.bytes) review('archive byte count mismatch')
  const { count, bytes, compressed, sha256: archiveSha } = stats
  const manifest = { schema: 1, kind, version, commit, worktree, archive: { count, bytes, compressed, sha256: archiveSha }, files }
  const content = JSON.stringify(manifest, null, 2) + '\n'
  const filename = kind + '-inventory.json'
  const destination = join(output, filename)
  const handle = await open(destination, 'wx').catch(() => review('cannot create new delivery inventory'))
  try {
    await handle.writeFile(content)
    await handle.close()
  } catch {
    await handle.close().catch(() => {})
    await unlink(destination).catch(() => {})
    review('cannot write delivery inventory')
  }
  return { filename, sha256: createHash('sha256').update(content).digest('hex'), count }
}
