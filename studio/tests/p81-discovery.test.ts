import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { findCodex } from '../server/agent/codex/discovery.js'

const officialLine = '"%~dp0node.exe" "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*'

function shim(body = officialLine) {
  return `@echo off\r\n${body}\r\n`
}

async function withRoot(t: TestContext, run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'zhimo-p81-discovery-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await run(root)
}

async function place(file: string, content = '') {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

function vendor(directory: string, arch: 'x64' | 'arm64', nested: boolean) {
  const packageArch = arch === 'x64' ? 'win32-x64' : 'win32-arm64'
  const target = arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc'
  const modules = nested
    ? join(directory, 'node_modules', '@openai', 'codex', 'node_modules')
    : join(directory, 'node_modules')
  return join(modules, '@openai', `codex-${packageArch}`, 'vendor', target, 'bin', 'codex.exe')
}

test('显式 codex.exe 返回真实路径', async t => {
  await withRoot(t, async root => {
    const exe = join(root, 'Codex.EXE')
    await place(exe)
    await mkdir(join(root, 'missing'))
    const redirected = `${root}\\missing\\..\\Codex.EXE`
    assert.equal(await findCodex(redirected, join(root, 'decoy'), 'ia32'), await realpath(exe))
  })
})

test('显式路径无效时不回退到 PATH', async t => {
  await withRoot(t, async root => {
    const bin = join(root, 'bin')
    const native = join(bin, 'codex.exe')
    await place(native)
    await place(join(bin, 'codex.cmd'), shim())
    await place(join(bin, 'codex.bat'))
    const missing = join(root, 'missing', 'codex.exe')
    const directory = join(root, 'dir-named-exe')
    await mkdir(join(directory, 'codex.exe'), { recursive: true })
    assert.equal(await findCodex(missing, bin, 'x64'), undefined)
    assert.equal(await findCodex('', bin, 'x64'), undefined)
    assert.equal(await findCodex('codex.exe', bin, 'x64'), undefined)
    assert.equal(await findCodex(join(bin, 'codex.cmd'), bin, 'x64'), undefined)
    assert.equal(await findCodex(join(bin, 'codex.bat'), '', 'x64'), undefined)
    assert.equal(await findCodex(directory + '\\codex.exe', bin, 'arm64'), undefined)
  })
})

test('PATH 上的原生程序优先于同目录官方 shim', async t => {
  await withRoot(t, async root => {
    const bin = join(root, 'Program Files', 'Codex')
    const native = join(bin, 'codex.exe')
    await place(native)
    await place(join(bin, 'codex.cmd'), shim('node_modules/@openai/codex/bin/codex.js'))
    await place(vendor(bin, 'x64', true), 'nested')
    const ignored = join(root, 'relative')
    const found = await findCodex(undefined, `relative;${ignored};"${bin}"`, 'x64')
    assert.equal(found, await realpath(native))
  })
})

test('官方 shim 依次识别两种 npm vendor 路径', async t => {
  await withRoot(t, async root => {
    const nestedBin = join(root, 'nested')
    const flatBin = join(root, 'flat')
    const nestedExe = vendor(nestedBin, 'arm64', true)
    const flatExe = vendor(flatBin, 'arm64', false)
    const x64Exe = vendor(flatBin, 'x64', true)
    await place(join(nestedBin, 'codex.cmd'), shim(officialLine.replaceAll('\\', '/')))
    await place(nestedExe, 'nested')
    await place(vendor(nestedBin, 'arm64', false), 'flat-copy')
    await place(join(flatBin, 'codex.cmd'), shim())
    await place(flatExe, 'flat')
    await place(x64Exe, 'x64-nested')
    assert.equal(await findCodex(undefined, nestedBin, 'arm64'), await realpath(nestedExe))
    assert.equal(await findCodex(undefined, flatBin, 'arm64'), await realpath(flatExe))
    assert.equal(await findCodex(undefined, `${flatBin};${nestedBin}`, 'x64'), await realpath(x64Exe))
  })
})

test('非官方 shim 和不受支持的架构不会被接受', async t => {
  await withRoot(t, async root => {
    const bin = join(root, 'bin')
    const marker = join(root, 'ran.txt')
    const native = join(bin, 'codex.exe')
    await place(native)
    await place(join(bin, 'codex.cmd'), `@echo off\r\necho executed>"${marker}"\r\n`)
    await place(vendor(bin, 'x64', true))
    await place(vendor(bin, 'x64', false))
    assert.equal(await findCodex(undefined, bin, 'x64'), await realpath(native))
    await rm(native)
    assert.equal(await findCodex(undefined, bin, 'x64'), undefined)
    assert.equal(await findCodex(undefined, bin, 'ia32'), undefined)
    await assert.rejects(readFile(marker, 'utf8'))
  })
})

test('前一项没有可用程序时继续搜索后续 PATH', async t => {
  await withRoot(t, async root => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    await place(join(first, 'codex.cmd'), shim())
    await place(vendor(first, 'arm64', true))
    const native = join(second, 'codex.exe')
    await place(native)
    assert.equal(await findCodex(undefined, `"${first}";"${second}"`, 'x64'), await realpath(native))
    assert.equal(await findCodex(undefined, '', 'x64'), undefined)
    assert.equal(await findCodex(undefined, ';;;', 'arm64'), undefined)
  })
})
