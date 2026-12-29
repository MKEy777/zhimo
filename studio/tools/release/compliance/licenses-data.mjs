import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileHash, walk } from './tree.mjs'

const pi = ['agent-core', 'ai', 'codemode', 'coding-agent', 'telemetry', 'tui']
export const missingNotices = {
  ...Object.fromEntries(pi.map(name => ['@earendil-works/pi-' + name + '@1.12.0', ['upstream/pi-1.12.0.txt']])),
  '@aws-sdk/credential-provider-http@3.973.2': ['upstream/aws-sdk-3.973.2.txt'],
  '@aws-sdk/credential-provider-login@3.973.2': ['upstream/aws-sdk-3.973.2.txt'],
  '@aws-sdk/nested-clients@3.998.10': ['upstream/aws-sdk-3.998.10.txt'],
  '@napi-rs/canvas-win32-x64-msvc@1.2.1': ['upstream/canvas-1.2.1.txt'],
  'abstract-logging@2.0.1': ['upstream/abstract-logging-2.0.1.txt'],
  'data-uri-to-buffer@4.0.1': ['upstream/data-uri-to-buffer-4.0.1.txt'],
  'proxy-agent-negotiate@1.1.0': ['upstream/proxy-agent-negotiate-1.1.0.txt'],
  'saxes@6.0.0': ['upstream/saxes-6.0.0.txt'],
  'sqlite-vec@0.1.9': ['upstream/sqlite-vec-0.1.9-mit.txt', 'upstream/sqlite-vec-0.1.9-apache.txt'],
  'sqlite-vec-windows-x64@0.1.9': ['upstream/sqlite-vec-0.1.9-mit.txt', 'upstream/sqlite-vec-0.1.9-apache.txt'],
}

export function normalizeLicense(key, declared, review) {
  if (key === 'khroma@2.1.0' && !declared) {
    review.push(key + ' 的 npm 元数据缺少 license 字段。归档中的 license 文件确认 MIT。')
    return 'MIT'
  }
  if (['sqlite-vec@0.1.9', 'sqlite-vec-windows-x64@0.1.9'].includes(key) && declared === 'MIT OR Apache') {
    review.push(key + ' 将非标准 Apache 声明规范为 Apache-2.0，保留 MIT 选项。')
    return 'MIT OR Apache-2.0'
  }
  if (key === 'elkjs@0.12.2' && declared === 'EPL-2.0 OR GPL-3.0-or-later') {
    review.push(key + ' 本包选择 EPL-2.0，源码坐标见对应组件。')
    return 'EPL-2.0'
  }
  if (key === 'dompurify@3.5.2' && declared === '(MPL-2.0 OR Apache-2.0)') return 'Apache-2.0'
  const npmIds = new Set(['0BSD', 'Apache-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC',
    'MIT', 'MIT-0', 'Unlicense', 'Zlib', 'AND', 'OR'])
  if (typeof declared !== 'string' || declared.replace(/[()]/g, '').trim().split(/\s+/).some(term => !npmIds.has(term))) {
    throw Error('License requires review: ' + key)
  }
  return declared
}

const origin = {
  odr: 'https://github.com/langchain-ai/open_deep_research/tree/1b7d2e80db9faa586165c60e09096dbbfd483a64',
  elkjs: 'https://github.com/kieler/elkjs/tree/4ef2a1def157aab8a5ba6ae0807f888c982f8f7d',
  elk: 'https://github.com/eclipse-elk/elk/tree/cd287dc28adc79628ebaaee93d4e47b9e54f4622',
  pdfjs: 'https://github.com/mozilla/pdf.js/tree/v6.5.438/external/',
  katex: 'https://github.com/KaTeX/katex-fonts/tree/56e79c93c88c9054b017cc92e496b383e0bf82d7',
  skia: 'https://github.com/google/skia/tree/37e919d8669ebe4a8912dcef03db14b9b55f70c7',
  liberation: 'https://gcc.gnu.org/pub/cygwin-archive/20221123/noarch/release/liberation-fonts/liberation-fonts-1.07.4-1-src.tar.xz',
}
const liberationArchive = 'liberation-fonts-1.07.4-1-src.tar.xz'
const liberationSha = '96938a0437a73e215898e0475a0c00ea9e251547f7e69cd76012163bb16c7375'

export async function addReviewedAssets({ kind, entries, add, program, doc, archive, review, dependencies }) {
  const find = name => entries.find(entry => entry.pkg.name === name && entry.installed)
  const requirePackage = (name, version) => {
    const entry = find(name)
    if (entry?.pkg.version !== version) throw Error('Native or embedded license review required for ' + name + '@' + version)
    return entry
  }
  const file = (name, path) => ['assets/' + name, path]
  const asset = async (name, version, license, source, files, extra = {}) => {
    const ref = 'pkg:generic/' + name + '@' + version
    await add({ name, version, license, source, ref, purl: ref, files, ...extra })
    return ref
  }
  const link = (entry, ref) => dependencies.get(entry.ref).add(ref)
  if (kind === 'qmd') {
    requirePackage('@tobilu/qmd', '2.9.0')
    const binary = requirePackage('@node-llama-cpp/win-x64', '3.22.3')
    const meta = JSON.parse(await readFile(join(binary.path, 'bins/win-x64/_nlcBuildMetadata.json'), 'utf8'))
    if (meta.buildOptions.gpu !== false || meta.buildOptions.llamaCpp.release !== 'v0.9.0' ||
      meta.buildOptions.llamaCpp.repo !== 'ggml-org/llama.cpp') throw Error('QMD CPU binary provenance changed')
    link(binary, await asset('llama.cpp-ggml', '0.9.0', 'MIT',
      'https://github.com/ggml-org/llama.cpp/tree/cd959bae99ff4bed22bef2604f45241c09bbb8c8',
      [file('llama.cpp-0.9.0.txt', doc('upstream/llama.cpp-0.9.0.txt'))]))
    review.push('QMD 只包含 Windows x64 CPU 组件。语义模型由用户另行提供。运行时使用基础包中的 Node.js 和 SQLite。')
    return
  }

  const runtime = await fileHash(join(program, 'runtime/node.exe'))
  if (runtime !== 'ba93f9a70bd86fce3ebbb39ec758501458453467aa92a34a0a3602d1e3fc2b9c' ||
      await fileHash(join(program, 'runtime/LICENSE')) !== 'ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9') {
    throw Error('Node.js 24.22.0 runtime or license evidence changed')
  }
  const runtimeText = file('nodejs-24.22.0.txt', join(program, 'runtime/LICENSE'))
  const builtinText = file('node-builtins.txt', doc('node-builtins.txt'))
  const node = await asset('nodejs', '24.22.0', 'MIT', 'https://github.com/nodejs/node/tree/v24.22.0',
    [file('nodejs-24.22.0.txt', join(program, 'runtime/LICENSE'))], { type: 'platform',
      properties: [{ name: 'zhimo:installed-path', value: 'runtime/node.exe' }],
      hashes: [{ alg: 'SHA-256', content: runtime }] })
  dependencies.get(node).add(await asset('icu-data', '78.3', 'Unicode-3.0',
    'https://github.com/nodejs/node/tree/v24.22.0/deps/icu-small', [runtimeText, builtinText], { type: 'data' }))
  dependencies.get(node).add(await asset('sqlite', '3.53.4', 'LicenseRef-Public-Domain',
    'https://github.com/nodejs/node/tree/v24.22.0/deps/sqlite', [builtinText]))
  await asset('open-deep-research', '1b7d2e80db9faa586165c60e09096dbbfd483a64', 'MIT', origin.odr,
    [file('open-deep-research.txt', doc('open-deep-research.txt'))])
  review.push('Node.js 运行时的 ICU/Unicode 字典和公有领域 SQLite 已分项。公版试读来源和授权说明见 sample-sources.txt。')
  await asset('zhimo-sample-texts', '1', 'LicenseRef-Public-Domain', null,
    [file('sample-sources.txt', doc('../试读卷来源.md'))], { type: 'data' })

  const elk = requirePackage('elkjs', '0.12.2')
  const elkLicense = file('elkjs-0.12.2.txt', join(elk.path, 'LICENSE.md'))
  const elkSources = file('elk-corresponding-source.txt', doc('elk-corresponding-source.txt'))
  const elkRef = await asset('eclipse-elk', '0.12.2', 'EPL-2.0', origin.elk, [elkLicense, elkSources])
  link(elk, elkRef)
  await add({ name: elk.pkg.name, version: elk.pkg.version, license: 'EPL-2.0', ref: elk.ref,
    source: origin.elkjs, files: [elkSources] })

  const opencc = requirePackage('opencc-js', '1.4.2')
  link(opencc, await asset('opencc-data', '1.4.2', 'Apache-2.0',
    'https://github.com/nk2028/opencc-data/tree/4bcdc1064a298884d673dee8bbe91b2508cac6f5',
    [file('opencc-dictionaries.txt', join(opencc.path, 'THIRD_PARTY_LICENSES.md'))], { type: 'data' }))

  const pdf = requirePackage('pdfjs-dist', '6.5.438')
  async function pdfAsset(name, license, directory, notices, type = 'library', version = pdf.pkg.version, files = [], properties = []) {
    const pdfFiles = notices.map(notice => file(name + '-' + notice + '.txt', join(pdf.path, directory, notice)))
    const ref = await asset(name, version, license, origin.pdfjs + directory, [...pdfFiles, ...files], { type, properties })
    link(pdf, ref)
  }
  const fontPaths = {}
  for (const name of await readdir(join(pdf.path, 'standard_fonts'))) {
    if (/^Foxit[A-Za-z]+\.pfb$/.test(name)) (fontPaths.foxit ??= []).push(name)
    else if (/^LiberationSans-(?:Bold|BoldItalic|Italic|Regular)\.ttf$/.test(name)) (fontPaths.liberation ??= []).push(name)
    else if (!name.startsWith('LICENSE_')) throw Error('Unreviewed PDF standard font')
  }
  if (fontPaths.liberation?.length !== 4 || fontPaths.foxit?.length !== 10) throw Error('PDF standard font inventory changed')
  const pdfFontProperties = fonts => fonts.sort().map(font => ({
    name: 'zhimo:asset', value: pdf.location + '/standard_fonts/' + font,
  }))
  await pdfAsset('pdfium-foxit-fonts', 'BSD-3-Clause', 'standard_fonts', ['LICENSE_FOXIT'], 'data',
    pdf.pkg.version, [], pdfFontProperties(fontPaths.foxit))
  const liberationSource = await archive(liberationArchive, origin.liberation, liberationSha)
  await pdfAsset('liberation-sans', 'LicenseRef-GPL-2.0-only-Liberation-font-exception', 'standard_fonts',
    ['LICENSE_LIBERATION'], 'data', '1.07.4',
    [file(liberationArchive, liberationSource), file('liberation-source.txt', doc('liberation-source.txt'))],
    pdfFontProperties(fontPaths.liberation))
  await pdfAsset('adobe-cmaps', 'BSD-3-Clause', 'cmaps', ['LICENSE'], 'data')
  await pdfAsset('compact-icc-profile', 'CC0-1.0', 'iccs', ['LICENSE'], 'data')
  await pdfAsset('pdfium-jbig2', 'BSD-3-Clause AND Apache-2.0', 'wasm', ['LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2'])
  await pdfAsset('openjpeg', 'BSD-2-Clause', 'wasm', ['LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG'])
  await pdfAsset('qcms', 'MIT', 'wasm', ['LICENSE_QCMS', 'LICENSE_PDFJS_QCMS'])
  await pdfAsset('quickjs', 'MIT', 'wasm', ['LICENSE_QUICKJS', 'LICENSE_PDFJS_QUICKJS'])
  review.push('PDF.js 附带 Liberation Sans 1.07.4 字体及 GPLv2 字体例外授权，对应源包随附于 licenses/assets。Foxit、Adobe CMap、ICC 和 WASM 分别列项。')

  const fontHash = new Map()
  const katexFonts = new Map()
  for (const katex of entries.filter(entry => entry.pkg.name === 'katex')) {
    const props = katexFonts.get(katex.ref) ?? []
    katexFonts.set(katex.ref, props)
    const fonts = await readdir(join(katex.path, 'dist/fonts'))
    for (const name of fonts.sort()) {
      if (!/^KaTeX_[\w-]+\.(?:woff2?|ttf)$/.test(name)) throw Error('Unreviewed KaTeX font')
      const hash = await fileHash(join(katex.path, 'dist/fonts', name))
      fontHash.set(hash, { name, props })
      if (katex.installed) props.push({ name: 'zhimo:asset', value: katex.location + '/dist/fonts/' + name })
    }
  }
  for await (const [path, entry] of walk(program)) {
    if (!entry.isFile() || !/\.(?:woff2?|ttf|otf|pfb|ttc|eot)$/i.test(path)) continue
    if (path.startsWith(pdf.location + '/standard_fonts/')) continue
    const known = fontHash.get(await fileHash(join(program, path)))
    if (!known) throw Error('Unreviewed bundled font: ' + path)
    if (path.startsWith('dist/')) known.props.push({ name: 'zhimo:asset', value: path })
  }
  for (const [ref, properties] of katexFonts) {
    const katex = entries.find(entry => entry.ref === ref)
    link(katex, await asset('katex-fonts', katex.pkg.version, 'OFL-1.1', origin.katex,
      [file('katex-fonts-OFL.txt', doc('katex-fonts-OFL.txt'))], { type: 'data', properties }))
  }
  review.push('KaTeX 程序采用 MIT，KaTeX 字体采用 OFL 1.1。Vite 输出的字体按字节匹配锁定的 npm 字体。')

  const canvas = requirePackage('@napi-rs/canvas-win32-x64-msvc', '1.2.1')
  requirePackage('@napi-rs/canvas', '1.2.1')
  const sbom = join(canvas.path, 'sbom.cdx.json')
  const native = JSON.parse(await readFile(sbom, 'utf8'))
  if (native.bomFormat !== 'CycloneDX' || native.metadata.component.version !== canvas.pkg.version ||
      native.metadata.component.name !== canvas.pkg.name ||
      await fileHash(sbom) !== '61b13237923d63a5f754e50dbd751419cad5e26f6a2bca3505926996e040af21') {
    throw Error('Canvas native SBOM requires new review')
  }
  const skia = await asset('skia', '37e919d8669ebe4a8912dcef03db14b9b55f70c7', 'BSD-3-Clause', origin.skia, [
    file('skia-license.txt', doc('upstream/skia.txt')),
    file('canvas-native-notices.txt', doc('canvas-native-notices.txt')),
    file('canvas-native-SBOM.cdx.json', sbom),
  ], { properties: [{ name: 'zhimo:asset', value: canvas.location + '/skia.win32-x64-msvc.node' },
    { name: 'zhimo:asset', value: canvas.location + '/icudtl.dat' }] })
  link(canvas, skia)
  review.push('Canvas 1.2.1 的 Windows 原生物料保留上游 CycloneDX 和 Skia 许可。Rust 和 C/C++ 组件见其嵌套物料。')
}
