import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const { writeInventory } = await import(new URL('../tools/release/inventory.mjs', import.meta.url).href)
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const version = '1.0.0-rc.2'
const commit = 'b'.repeat(40)
const worktree = true
const indexNames = {
  source: 'SOURCE.json',
  portable: '程序/licenses/FILE-INVENTORY.json',
  qmd: 'licenses/FILE-INVENTORY.json',
}
type Kind = keyof typeof indexNames
type Component = { name: string; version: string; 'bom-ref': string; properties: { name: string; value: string }[] }
type Row = {
  path: string
  bytes: number
  purpose: string
  sha256: string
  source: { type: string; path: string; input?: string; refs?: string[]; evidence?: string; referencedBy?: string }
}

async function fixture(t: TestContext, kind: Kind, contents: Record<string, string>, components: Component[] = []) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'zm-inventory-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const target = join(dir, '归档')
  const output = join(dir, '交付')
  await mkdir(output)
  const entries = { ...contents }
  if (kind === 'portable') entries['程序/manifest.json'] = JSON.stringify({ version, commit, worktree })
  if (kind !== 'source') {
    entries['SBOM.cdx.json'] = JSON.stringify({
      bomFormat: 'CycloneDX',
      metadata: { component: {
        name: 'zhimo-studio-' + kind, version, properties: [{ name: 'zhimo:source-commit', value: commit }],
      } },
      components,
    })
  }
  const digests = Object.fromEntries(Object.entries(entries).map(([path, text]) => [path, sha(text)]))
  entries[indexNames[kind]] = JSON.stringify({ schema: 1, kind, version, commit, worktree, files: digests })
  for (const [path, text] of Object.entries(entries)) {
    const file = join(target, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  const stats = {
    count: Object.keys(entries).length,
    bytes: Object.values(entries).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    compressed: 31,
    sha256: sha('archive fixture'),
  }
  const args = { target, output, kind, version, commit, worktree, stats }
  async function run() {
    const result = await writeInventory(args)
    const manifest = await readFile(join(output, result.filename), 'utf8')
    const parsed = JSON.parse(manifest)
    const rows = new Map<string, Row>(parsed.files.map((row: Row) => [row.path, row]))
    assert.equal(result.filename, kind + '-inventory.json')
    assert.equal(result.count, rows.size)
    assert.equal(result.sha256, sha(manifest))
    assert.deepEqual(parsed.archive, stats)
    assert.deepEqual([...rows.keys()], Object.keys(entries).sort())
    for (const row of rows.values()) {
      assert.equal(row.bytes, Buffer.byteLength(entries[row.path]))
      assert.equal(row.sha256, sha(entries[row.path]))
      assert.ok(row.purpose)
      assert.equal(await readFile(join(target, row.path), 'utf8'), entries[row.path])
    }
    assert.ok(!manifest.includes('archive fixture') && !manifest.includes('zm-inventory-test-'))
    return rows
  }
  return { args, output, target, run }
}

function npm(name: string, version: string, path: string, notice?: string): Component {
  return { name, version, 'bom-ref': 'pkg:npm/' + name + '@' + version, properties: [
    { name: 'zhimo:installed-path', value: path },
    ...(notice ? [{ name: 'zhimo:notice', value: notice }] : []),
  ] }
}

test('源码清单包含导出索引，报告真实字节及摘要，保持输入和已有交付清单', async t => {
  const f = await fixture(t, 'source', { 'server/main.ts': 'export {}', 'docs/release/使用说明.html': '知墨' })
  const rows = await f.run()
  assert.deepEqual(rows.get('server/main.ts')?.source, { type: 'repository', path: 'server/main.ts' })
  assert.deepEqual(rows.get('SOURCE.json')?.source, { type: 'generated', path: 'tools/release/source.mjs' })
  const file = join(f.output, 'source-inventory.json')
  const before = await readFile(file, 'utf8')
  await assert.rejects(writeInventory(f.args), /cannot create new delivery inventory/)
  assert.equal(await readFile(file, 'utf8'), before)
})

test('便携包追溯 Vite 分块、精确的编译输入和 SBOM 字体', async t => {
  const font = '程序/dist/assets/KaTeX_Main-Regular-ABCdef01.woff2'
  const chunk = '程序/dist/assets/index-ABCdef01.js'
  const leaf = '程序/dist/assets/notes-987abcDE.js'
  const f = await fixture(t, 'portable', {
    '程序/dist/index.html': '<script type="module" src="/assets/index-ABCdef01.js"></script>',
    [chunk]: 'import("./notes-987abcDE.js")',
    [leaf]: 'const font = "KaTeX_Main-Regular-ABCdef01.woff2"',
    [font]: 'synthetic font',
    '程序/build/server/sample.js': 'export {}',
  }, [{
    name: 'katex-fonts', version: '0.19.4', 'bom-ref': 'pkg:generic/katex-fonts@0.19.4',
    properties: [{ name: 'zhimo:asset', value: font.slice('程序/'.length) }],
  }])
  const rows = await f.run()
  assert.equal(rows.get(leaf)?.source.referencedBy, chunk)
  assert.equal(rows.get('程序/build/server/sample.js')?.source.input, 'server/sample.ts')
  assert.equal(rows.get('程序/build/server/sample.js')?.source.path, 'tsconfig.server.json')
  assert.deepEqual(rows.get(font)?.source.refs, ['pkg:generic/katex-fonts@0.19.4'])
})

test('QMD 清单按准确安装位置区分嵌套版本和许可来源', async t => {
  const outer = 'node_modules/sample-dependency'
  const inner = outer + '/node_modules/sample-dependency'
  const notice = 'npm/sample-dependency@2.0.0/LICENSE'
  const f = await fixture(t, 'qmd', {
    [outer + '/package.json']: '{"name":"sample-dependency","version":"1.0.0"}',
    [outer + '/index.js']: 'export const version = 1',
    [inner + '/package.json']: '{"name":"sample-dependency","version":"2.0.0"}',
    [inner + '/index.js']: 'export const version = 2',
    ['licenses/' + notice]: 'Fixture license',
    'sqlite.mjs': 'export {}',
  }, [npm('sample-dependency', '1.0.0', outer), npm('sample-dependency', '2.0.0', inner, notice)])
  const rows = await f.run()
  assert.deepEqual(rows.get(outer + '/index.js')?.source.refs, ['pkg:npm/sample-dependency@1.0.0'])
  assert.deepEqual(rows.get(inner + '/index.js')?.source.refs, ['pkg:npm/sample-dependency@2.0.0'])
  assert.deepEqual(rows.get('licenses/' + notice)?.source.refs, ['pkg:npm/sample-dependency@2.0.0'])
  assert.equal(rows.get('sqlite.mjs')?.source.path, 'extensions/qmd/sqlite.mjs')
})

test('交付前拦截无归属的安装文件和没有入口引用的浏览器分块', async t => {
  const qmd = await fixture(t, 'qmd', { 'node_modules/unknown/index.js': 'export {}' })
  await assert.rejects(writeInventory(qmd.args), /unattributed installed package/)
  assert.deepEqual(await readdir(qmd.output), [])
  const portable = await fixture(t, 'portable', {
    '程序/dist/index.html': '<main></main>',
    '程序/dist/assets/orphan-ABCdef01.js': 'export {}',
  })
  await assert.rejects(writeInventory(portable.args), /unattributed file/)
  await assert.rejects(writeInventory({ ...portable.args, worktree: false }), /portable release identity mismatch/)
  assert.deepEqual(await readdir(portable.output), [])
})

test('校验归档统计及内置摘要，且拒绝将清单写回输入目录', async t => {
  const f = await fixture(t, 'source', { 'server/main.ts': 'export {}' })
  await assert.rejects(writeInventory({ ...f.args, output: f.target }), /invalid input or output directory/)
  await assert.rejects(writeInventory({ ...f.args, stats: { ...f.args.stats, bytes: f.args.stats.bytes + 1 } }),
    /archive byte count mismatch/)
  await writeFile(join(f.target, 'server/main.ts'), 'export []')
  await assert.rejects(writeInventory(f.args), /archive file digest mismatch/)
  assert.deepEqual(await readdir(f.output), [])
})

test('隐藏不允许的路径和不合格的 SBOM 属性，不生成清单', async t => {
  const path = 'docs/release/credentials.json'
  const source = await fixture(t, 'source', { [path]: '{}' })
  await assert.rejects(writeInventory(source.args), (error: Error) => {
    assert.match(error.message, /unexpected archive entry/)
    assert.ok(!error.message.includes(path) && !error.message.includes(source.target))
    return true
  })
  const qmd = await fixture(t, 'qmd', { 'entry.mjs': 'export {}' }, [{
    name: 'sample-dependency', version: '1.0.0', 'bom-ref': 'pkg:npm/sample-dependency@1.0.0',
    properties: [{ name: 'zhimo:notice', value: '/synthetic-local/evidence.txt' }],
  }])
  await assert.rejects(writeInventory(qmd.args), (error: Error) => {
    assert.match(error.message, /invalid SBOM relative path/)
    assert.ok(!error.message.includes('synthetic-local'))
    return true
  })
  assert.deepEqual(await readdir(source.output), [])
  assert.deepEqual(await readdir(qmd.output), [])
})
