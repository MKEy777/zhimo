import Arborist from '@npmcli/arborist'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

// Direct server imports only. Vite bundles browser packages separately.
const roots = [
  '@earendil-works/pi-agent-core', '@earendil-works/pi-ai', '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-schema', '@fastify/static', '@modelcontextprotocol/server', '@napi-rs/canvas', 'chardet', 'fastify',
  'foliate-js', 'jsdom', 'jsonrepair', 'katex', 'mermaid', 'opencc-js', 'parse5', 'pdf-lib',
  'pdfjs-dist', 'prosemirror-transform', 'remark', 'remark-gfm', 'yauzl', 'yazl', 'zod',
]

export async function serverPackages(source, target) {
  const tree = await new Arborist({ path: source }).loadActual()
  const selected = new Map()
  function visit(edge) {
    if (!edge?.to || !edge.valid) {
      if (edge?.optional && !edge.to) return
      throw Error('Missing server dependency: ' + edge?.name)
    }
    const node = edge.to
    if (selected.has(node.location)) return
    if (!node.location.startsWith('node_modules/') || node.isLink ||
      /^(?:@tobilu\/qmd|@node-llama-cpp\/|node-llama-cpp|better-sqlite3)/.test(node.name))
      throw Error('Unexpected dependency: ' + node.location)
    selected.set(node.location, node)
    for (const child of node.edgesOut.values()) if (!child.dev) visit(child)
  }
  for (const name of roots) visit(tree.edgesOut.get(name))
  for (const node of selected.values()) {
    const output = join(target, node.location)
    function copy(directory, rel = '') {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const name = item.name
        const path = rel + name
        if (name === 'node_modules' || (name.startsWith('.') && name !== '.manifest.json') ||
          /^(?:demo|test|tests|__tests__|examples?|benchmarks?|coverage|fixtures|docs?|__fixtures__)$/.test(name) && item.isDirectory() && !rel ||
          /\.(?:map|tsx?|cts|mts|tgz|zip|log|pem|key|crt)$/i.test(name) ||
          /\.(?:test|spec)\.[cm]?js$/.test(name)) continue
        if (node.name === 'pdfjs-dist' && !/^(?:legacy(?:\/build(?:\/pdf(?:\.worker)?\.mjs)?|$)|cmaps|standard_fonts|wasm|iccs|package.json|LICENSE)(?:\/|$)/.test(path)) continue
        if (node.name === 'mermaid' && /^(?:dist\/mermaid(?:\.min)?\.js|dist\/mermaid\.esm\.min\.mjs|dist\/chunks\/mermaid\.esm\.min)/.test(path)) continue
        if (node.name === 'opencc-js' && /^(?:dist\/umd|dist\/esm\/cn2t)/.test(path)) continue
        if (node.name === 'katex' && /^(src|contrib)(\/|$)/.test(path)) continue
        if (node.name === '@earendil-works/pi-coding-agent' && path === 'dist/bundle') continue
        if (node.name === '@earendil-works/pi-tui' && /^native\/(darwin|linux|win32\/prebuilds\/win32-arm64)(\/|$)/.test(path)) continue
        const file = join(directory, name)
        if (item.isDirectory()) copy(file, path + '/')
        else {
          if (!item.isFile()) throw Error('Non-regular file in ' + node.location)
          const dest = join(output, path)
          mkdirSync(dirname(dest), { recursive: true })
          copyFileSync(file, dest)
        }
      }
    }
    copy(node.path)
    if (node.name === '@earendil-works/pi-coding-agent') removePiDesktopRegistration(output, node.version)
  }
  for (const path of ['pdfjs-dist/legacy/build/pdf.mjs', 'pdfjs-dist/legacy/build/pdf.worker.mjs',
    'pdfjs-dist/standard_fonts', 'pdfjs-dist/cmaps', 'pdfjs-dist/iccs', 'pdfjs-dist/wasm',
    '@napi-rs/canvas-win32-x64-msvc', 'opencc-js', 'mermaid']) {
    if (!existsSync(join(target, 'node_modules', path))) throw Error('Missing resource: ' + path)
  }
  return [...selected.keys()].sort().map(path => join(target, path))
}

// Pi's desktop OAuth registration belongs to Pi only. Zhimo uses its own
// user-supplied compatible endpoint. Edit the staged SDK copy, never npm's tree.
function removePiDesktopRegistration(dir, version) {
  if (version !== '1.12.0') throw Error('Review the new Pi SDK before distributing')
  const marker = '// Zhimo Studio: omitted Pi-only Google AI Ultra desktop OAuth registration.\n'
  for (const name of ['client-identity.js','model-runtime.js']) {
    const file = join(dir,'dist','core',name)
    const original = readFileSync(file,'utf8')
    const edited = original
      .replace(/\/\*\*[^]*?\*\/\s*export const PI_GOOGLE_AI_ULTRA_CLIENT = \{[^}]+\};\s*/, '')
      .replace(/^import \{ PI_GOOGLE_AI_ULTRA_CLIENT \} from "\.\/client-identity\.js";\r?\n/m, '')
      .replace(/^ +builtinProviderCatalog\.googleAiUltraProvider\(PI_GOOGLE_AI_ULTRA_CLIENT\),\r?\n/m, '')
    if (original === edited || edited.includes('PI_GOOGLE_AI_ULTRA_CLIENT')) throw Error('Unexpected Pi SDK layout')
    writeFileSync(file,marker + edited)
  }
}

export function browserPackages(source, inventory) {
  const inventoryPaths = JSON.parse(readFileSync(inventory, 'utf8'))
  // CSS assets can be emitted without a JavaScript module in the final chunk.
  if (!inventoryPaths.includes('node_modules/katex')) inventoryPaths.push('node_modules/katex')
  return inventoryPaths.map(path => {
    if (!/^node_modules\/[\w@./-]+$/.test(path) || path.includes('..') ||
      !existsSync(join(source, path, 'package.json'))) throw Error('Invalid bundled package ' + path)
    return join(source, path)
  })
}
