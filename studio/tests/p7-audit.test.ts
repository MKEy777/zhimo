import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

type Finding = { rule: string, fileId: string, line?: number }
const { auditTree } = await import(new URL('../tools/release/audit.mjs', import.meta.url).href)
const worker = fileURLToPath(new URL('../.runtime/p7/audit-tests/', import.meta.url))
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const manifest = { version: '1.0.0-rc.1', commit: 'a'.repeat(40) }

async function sourceFixture(t: TestContext) {
  await mkdir(worker, { recursive: true })
  const target = await mkdtemp(join(worker, 'source-'))
  t.after(() => rm(target, { recursive: true, force: true }))
  const files: Record<string, string> = Object.create(null)
  async function write(path: string, content: string | Buffer) {
    const full = join(target, path)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content)
    files[path] = sha256(content)
  }
  async function seal() {
    await writeFile(join(target, 'SOURCE.json'), JSON.stringify({ ...manifest, files }, null, 2) + '\n')
  }
  for (const path of ['LICENSE', 'package.json', 'package-lock.json', 'server/main.ts']) {
    const content = path.endsWith('.json') ? '{}' : path === 'LICENSE' ? 'MIT License' : 'export {}'
    await write(path, content + '\n')
  }
  await seal()
  return { target, write, seal, audit: () => auditTree({ target, kind: 'source' }) }
}

function finding(path: string, rule: string, forbidden: string[] = [], line?: number) {
  return (error: Error & { findings?: Finding[] }) => {
    const fileId = sha256(path).slice(0, 20)
    assert.ok(error.findings?.some(item => item.rule === rule && item.fileId === fileId &&
      (typeof line !== 'number' || item.line === line)), error.message)
    for (const text of [path, ...forbidden]) {
      assert.ok(!error.message.includes(text))
      assert.ok(!error.stack?.includes(text))
    }
    return true
  }
}

test('源码发行审计允许干净包并核对完整的文件清单', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, async t => {
  const f = await sourceFixture(t)
  assert.deepEqual(await f.audit(), { kind: 'source', files: 5, gitleaks: '8.30.1' })
  await f.write('server/main.ts', 'export const changed = 1\n')
  await assert.rejects(f.audit(), finding('server/main.ts', 'inventory-file-mismatch'))
})

test('白名单拒绝伪装 SQLite、用户目录和链接', async t => {
  const f = await sourceFixture(t)
  await f.write('server/audit-probe.ts', Buffer.concat([Buffer.from('SQLite format 3'), Buffer.alloc(64)]))
  await f.seal()
  await assert.rejects(f.audit(), finding('server/audit-probe.ts', 'database-payload'))
  await rm(join(f.target, 'server/audit-probe.ts'))
  const path = 'server/资料'
  const other = await sourceFixture(t)
  await symlink(join(other.target, 'server'), join(f.target, path), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(f.audit(), finding(path, 'non-regular-entry'))
})

test('即使重算文件摘要，个人路径、密钥与注入标志仍阻断发行', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async t => {
  const f = await sourceFixture(t)
  const name = 'server/synthetic-probe.ts'
  const path = ['C:', 'Users', 'Synthetic-Release-User', 'private.txt'].join('\\')
  const key = ['sk', 'proj', 'Qz3'.repeat(16)].join('-')
  const marker = 'ZHIMO_P7_' + 'AUDIT_INJECT'
  await f.write(name, [path, key, marker].map(value => 'export default ' + JSON.stringify(value)).join('\n'))
  await f.seal()
  await assert.rejects(f.audit(), error => {
    for (const [index, rule] of ['personal-path', 'credential-prefix', 'p7-test-injection'].entries()) {
      finding(name, rule, [path, key, marker], index + 1)(error as Error)
    }
    return true
  })
})

test('Gitleaks 无视输入包的行内跳过标记，报告不显示发现的值', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async t => {
  const f = await sourceFixture(t)
  const name = 'server/synthetic-scan.ts'
  const token = 'dop_v1_' + 'a23f90b4'.repeat(8)
  await f.write(name, 'export const token = ' + JSON.stringify(token) + ' // gitleaks:allow\n')
  await f.seal()
  await assert.rejects(f.audit(), finding(name, 'gitleaks/digitalocean-pat', [token], 1))
  assert.ok((await readFile(join(f.target, name), 'utf8')).includes(token))
})

test('清单中的任意十六进制凭据与实际文件摘要有不同的审核结果', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async t => {
  const f = await sourceFixture(t)
  const file = join(f.target, 'SOURCE.json')
  const metadata = JSON.parse(await readFile(file, 'utf8'))
  const token = sha256('Synthetic audit regression value')
  await writeFile(file, JSON.stringify({ ...metadata, api_key: token }, null, 2) + '\n')
  await assert.rejects(f.audit(), finding('SOURCE.json', 'gitleaks/generic-api-key', [token]))
})

test('缓存归档散列不符时停止扫描，诊断不显示缓存的绝对路径', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async t => {
  const f = await sourceFixture(t)
  const cache = await mkdtemp(join(worker, 'invalid-cache-'))
  const original = process.env.ZHIMO_RELEASE_CACHE
  process.env.ZHIMO_RELEASE_CACHE = cache
  t.after(async () => {
    if (original === undefined) delete process.env.ZHIMO_RELEASE_CACHE
    else process.env.ZHIMO_RELEASE_CACHE = original
    await rm(cache, { recursive: true, force: true })
  })
  await writeFile(join(cache, 'gitleaks_8.30.1_windows_x64.zip'), 'unverified fixture')
  await assert.rejects(f.audit(), finding('SOURCE.json', 'scanner-unavailable-or-invalid-report', [cache]))
})
