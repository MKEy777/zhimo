import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { access, copyFile, cp, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const studio = fileURLToPath(new URL('../', import.meta.url))
const sandbox = join(studio, '.runtime', 'p7', 'launcher')
const onWindows = process.platform === 'win32' && process.arch === 'x64'
const children = new Map<ChildProcess, Promise<number | null>>()
const env = {
  ...process.env,
  ZHIMO_DATA_DIR: join(sandbox, '不可读取 测试目录'),
  ZHIMO_PORT: '1',
  ZHIMO_INSTANCE_ID: 'foreign-instance',
  ZHIMO_PORTABLE_ROOT: join(sandbox, '错误根目录'),
  NODE_OPTIONS: '--not-a-real-option',
  NODE_PATH: join(sandbox, '不可读取 模块目录'),
}

const entry = `
const { createServer } = require('node:http')
const { randomUUID } = require('node:crypto')
const { appendFileSync, existsSync, readFileSync } = require('node:fs')
const { spawn } = require('node:child_process')
const { join } = require('node:path')
const root = process.env.ZHIMO_PORTABLE_ROOT
const data = join(root, '资料')
const where = name => join(process.cwd(), name)
const flag = name => existsSync(where(name))
const log = (file, event) => appendFileSync(where(file), JSON.stringify(event) + '\\n')
const instanceId = process.env.ZHIMO_INSTANCE_ID
const bootId = randomUUID()
const port = Number(process.env.ZHIMO_PORT)
const dangerousSettings = ['ZHIMO_DATA_DIR', 'NODE_OPTIONS', 'NODE_PATH'].filter(name => name in process.env)
log('boots.jsonl', { root, cwd: process.cwd(), instanceId, bootId, port, pid: process.pid, dangerousSettings })
console.log('PRIVATE_KEY_CREDENTIAL_PATH_CONTENT')
console.error('PRIVATE_KEY_CREDENTIAL_PATH_CONTENT')
if (flag('pending-failure') && JSON.parse(readFileSync(join(data, '.zhimo-library-state.json'), 'utf8')).status === 'pending') process.exit(3)
if (flag('wrong-id')) setTimeout(() => process.exit(4), 800)

const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')
  if (req.url === '/api/health') {
    return res.end(JSON.stringify({
      app: 'zhimo-studio', version: 1, appVersion: '1.0.0-fixture',
      instanceId: flag('wrong-id') ? 'foreign-instance' : instanceId, bootId, busy: true,
    }))
  }
  if (req.method === 'POST' && req.url === '/api/quit') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    log('quits.jsonl', { body, client: req.headers['x-zhimo'], instance: req.headers['x-zhimo-instance'], bootId })
    if (req.headers['x-zhimo'] !== 'studio' || req.headers['x-zhimo-instance'] !== instanceId || body.pause !== true || flag('reject-stop')) {
      res.statusCode = 409
      return res.end('{}')
    }
    res.once('finish', () => server.close(() => process.exit(0)))
    return res.end('{"ok":true}')
  }
  if (req.method === 'POST' && req.url === '/fixture/respawn') {
    res.once('finish', () => server.close(() => {
      const child = spawn(process.execPath, [process.argv[1], '--respawn'], {
        cwd: process.cwd(), env: process.env, detached: true, windowsHide: true, stdio: 'ignore',
      })
      child.unref()
      process.exit(0)
    }))
    return res.end('{}')
  }
  if (req.method === 'POST' && req.url === '/fixture/crash') {
    res.once('finish', () => process.exit(49))
    return res.end('{}')
  }
  res.statusCode = 404
  res.end('{}')
})
setTimeout(() => server.listen(port, '127.0.0.1'), process.argv.includes('--respawn') ? 800 : 0)
`

const rollback = `
const { appendFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const argv = process.argv.slice(2)
const data = argv[argv.indexOf('--default-dir') + 1]
appendFileSync('rollbacks.jsonl', JSON.stringify(argv) + '\\n')
process.stdout.write('PRIVATE_KEY_CREDENTIAL_PATH_CONTENT')
writeFileSync(join(data, '.zhimo-library-state.json'), JSON.stringify({ status: 'rolled_back' }))
`

let work: string
let executable: string
let node: string

before(async () => {
  if (!onWindows) return
  await mkdir(sandbox, { recursive: true })
  work = await mkdtemp(join(sandbox, '入口测试-'))
  executable = join(work, '编译 安装', '知墨.exe')
  await run(process.execPath, [join(studio, 'tools', 'release', 'launcher.mjs'), executable])
  node = join(work, 'fixture-node.exe')
  await copyFile(process.execPath, node)
})

after(async () => {
  if (!work) return
  for (const child of children.keys()) if (child.exitCode === null && !child.signalCode) child.kill()
  await Promise.all(children.values())
  await rm(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

type Fixture = { root: string, program: string, data: string, exe: string, marker: string }
type Instance = { port: number, instanceId: string, pid: number }
type Health = { app: string, version: number, instanceId: string, bootId: string, busy: boolean }
type Boot = { root: string, pid: number, cwd: string, port: number, instanceId: string, bootId: string, dangerousSettings: string[] }

async function fixture(name: string, hasRuntime = true): Promise<Fixture> {
  const root = join(work, name)
  const program = join(root, '程序')
  const data = join(root, '资料')
  const exe = join(root, '知墨.exe')
  const marker = join(data, '.zhimo-instance.json')
  await Promise.all([mkdir(join(program, 'runtime'), { recursive: true }), mkdir(join(program, 'dist'), { recursive: true }),
    mkdir(join(program, 'build', 'server', 'backup'), { recursive: true })])
  await Promise.all([
    copyFile(executable, exe),
    writeFile(join(program, 'package.json'), JSON.stringify({ version: '1.0.0-fixture' })),
    writeFile(join(program, 'dist', 'index.html'), '<title>启动器测试</title>'),
    writeFile(join(program, 'build', 'server', 'main.js'), entry),
    writeFile(join(program, 'build', 'server', 'backup', 'cli.js'), rollback),
  ])
  if (hasRuntime) await link(node, join(program, 'runtime', 'node.exe'))
  return { root, program, data, exe, marker }
}

function launch(exe: string, ...args: string[]) {
  const child = spawn(exe, args, { cwd: work, env, windowsHide: true, stdio: 'ignore' })
  children.set(child, once(child, 'exit').then(([code]) => code as number | null))
  return child
}

async function run(command: string, args: string[]) {
  const child = spawn(command, args, { cwd: studio, stdio: 'inherit', windowsHide: true })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
}

async function exits(child: ChildProcess, code: number | null, signal?: AbortSignal) {
  const deadline = Date.now() + 10000
  try {
    while (child.exitCode === null && !child.signalCode && Date.now() < deadline) {
      await delay(40, undefined, { signal })
    }
    assert.equal(await Promise.race([children.get(child), delay(50, 'still running', { ref: false })]), code)
  } finally {
    if (child.exitCode !== null || child.signalCode) children.delete(child)
  }
}

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await read()
    if (result !== undefined) return result
    await delay(50)
  }
  throw new Error(label)
}

function endpoint(port: number, pathname: string) { return `http://127.0.0.1:${port}${pathname}` }

async function health(port: number) {
  try {
    const response = await fetch(endpoint(port, '/api/health'), { signal: AbortSignal.timeout(300) })
    if (response.ok) return await response.json() as Health
  } catch {}
}

async function instance(fixture: Fixture, owner?: ChildProcess) {
  const state = await until(async () => {
    try {
      const candidate = JSON.parse(await readFile(fixture.marker, 'utf8')) as Instance
      if (!owner || candidate.pid === owner.pid) return candidate
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }, '启动器未写入运行标记')
  const probe = await until(async () => {
    const ready = await health(state.port)
    if (ready?.instanceId === state.instanceId) return ready
  }, '实例未通过健康检查')
  return { state, probe }
}

async function rows<T>(path: string) {
  return (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as T)
}

async function stop(fixture: Fixture, primary: ChildProcess, signal: AbortSignal) {
  await exits(launch(fixture.exe, '--stop'), 0, signal)
  await exits(primary, 0, signal)
  await assert.rejects(access(fixture.marker), { code: 'ENOENT' })
}

async function fixtureRequest(port: number, command: string) {
  const result = await fetch(endpoint(port, '/fixture/' + command), { method: 'POST' })
  assert.equal(result.ok, true)
  await result.text()
}

function alive(pid: number) {
  try { return process.kill(pid, 0) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

test('发布工具从印章生成带资源的 Windows x64 图形程序', { skip: !onWindows }, async () => {
  const pe = await readFile(executable)
  const header = pe.readUInt32LE(0x3c)
  assert.equal(pe.toString('binary', header, header + 4), 'PE\0\0')
  assert.equal(pe.readUInt16LE(header + 4), 0x8664)
  assert.equal(pe.readUInt16LE(header + 24 + 68), 2)
  assert.ok(pe.includes(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), '嵌入了印章的 PNG 图标资源')
})

test('同目录并发复用，目录别名复用，中文空格路径的子进程环境与退出契约', { skip: !onWindows, timeout: 20000 }, async t => {
  const portable = await fixture('知墨 套件甲')
  const first = launch(portable.exe, '--no-browser')
  const second = launch(portable.exe, '--no-browser')
  const { state, probe } = await instance(portable)
  assert.equal(probe.app, 'zhimo-studio')
  assert.equal(probe.version, 1)
  assert.match(state.instanceId, /^[a-f0-9-]{36}$/)
  assert.ok([first.pid, second.pid].includes(state.pid))
  const owner = first.pid === state.pid ? first : second
  const duplicate = owner === first ? second : first
  await exits(duplicate, 0, t.signal)

  const alias = join(work, '目录别名')
  await symlink(portable.root, alias, 'junction')
  await exits(launch(join(alias, '知墨.exe'), '--no-browser'), 0, t.signal)
  const [boot, ...extra] = await rows<Boot>(join(portable.program, 'boots.jsonl'))
  assert.equal(extra.length, 0)
  assert.equal(boot.root, portable.root)
  assert.equal(boot.cwd, portable.program)
  assert.equal(boot.port, state.port)
  assert.deepEqual(boot.dangerousSettings, [])
  assert.equal(boot.instanceId, state.instanceId)
  await stop(portable, owner, t.signal)
  assert.deepEqual(await rows(join(portable.program, 'quits.jsonl')), [{
    body: { pause: true }, client: 'studio', instance: state.instanceId, bootId: probe.bootId,
  }])
  assert.doesNotMatch(await readFile(join(portable.data, 'launcher.log'), 'utf8'), /PRIVATE_KEY|不可读取|知墨 套件甲/)
  await assert.rejects(access(join(portable.data, 'server.err.log')), { code: 'ENOENT' })
})

test('默认端口碰撞、双目录隔离及复制来的过期运行标记', { skip: !onWindows, timeout: 25000 }, async t => {
  let foreignRequests = 0
  const foreign = createServer((_request, response) => {
    foreignRequests++
    response.end(JSON.stringify({ app: 'zhimo-studio', version: 1 }))
  })
  const occupied = once(foreign, 'listening')
  foreign.listen(18769, '127.0.0.1')
  await occupied.catch(error => { if (error.code !== 'EADDRINUSE') throw error })
  t.after(() => { foreign.close() })

  const a = await fixture('目录 甲')
  const b = await fixture('目录 乙')
  const left = launch(a.exe, '--no-browser')
  const first = await instance(a)
  await mkdir(b.data, { recursive: true })
  await copyFile(a.marker, b.marker)
  await exits(launch(b.exe, '--stop'), 0, t.signal)
  await assert.rejects(access(b.marker), { code: 'ENOENT' })
  assert.equal((await health(first.state.port))?.bootId, first.probe.bootId)
  await copyFile(a.marker, b.marker)
  const right = launch(b.exe, '--no-browser')
  const second = await instance(b, right)
  assert.notEqual(first.state.port, 18769)
  assert.notEqual(second.state.port, 18769)
  assert.notEqual(first.state.port, second.state.port)
  assert.notEqual(first.state.instanceId, second.state.instanceId)
  await stop(b, right, t.signal)
  assert.equal((await health(first.state.port))?.bootId, first.probe.bootId)
  await stop(a, left, t.signal)
  assert.equal(foreignRequests, 0)
})

test('切库换进程复用端口与实例，拒绝退出时保留服务，回退按 CLI 契约执行', { skip: !onWindows, timeout: 25000 }, async t => {
  const portable = await fixture('切库重启')
  const primary = launch(portable.exe, '--no-browser')
  const { state, probe } = await instance(portable)
  await fixtureRequest(state.port, 'respawn')
  const replacement = await until(async () => {
    const current = await health(state.port)
    if (current?.instanceId === state.instanceId && current.bootId !== probe.bootId) return current
  }, '未发现接替服务')
  await exits(launch(portable.exe, '--no-browser'), 0, t.signal)
  assert.equal((await instance(portable)).state.pid, state.pid)
  assert.match(await readFile(join(portable.data, 'launcher.log'), 'utf8'), /service-restarted/)
  const rejectStop = join(portable.program, 'reject-stop')
  await writeFile(rejectStop, '')
  await exits(launch(portable.exe, '--stop'), 1, t.signal)
  assert.equal((await health(state.port))?.bootId, replacement.bootId)
  await assert.rejects(access(join(portable.program, 'rollbacks.jsonl')), { code: 'ENOENT' })
  await rm(rejectStop)
  await exits(launch(portable.exe, '--rollback', '--no-browser'), 0, t.signal)
  await exits(primary, 0, t.signal)
  await assert.rejects(access(portable.marker), { code: 'ENOENT' })
  assert.deepEqual(await rows(join(portable.program, 'rollbacks.jsonl')), [['rollback', '--default-dir', portable.data, '--original']])
  await exits(launch(portable.exe, '--rollback', '--no-browser'), 0, t.signal)
})

test('切库服务交接期间请求退出，等待后继进程完成保存', { skip: !onWindows, timeout: 20000 }, async t => {
  const portable = await fixture('切库期间退出')
  const primary = launch(portable.exe, '--no-browser')
  const { state, probe } = await instance(portable)
  await fixtureRequest(state.port, 'respawn')
  await until(async () => !await health(state.port) ? true : undefined, '未进入重启间隔')
  await stop(portable, primary, t.signal)
  const [quit, ...extra] = await rows<{ bootId: string, body: { pause: boolean }, instance: string }>(join(portable.program, 'quits.jsonl'))
  assert.equal(extra.length, 0)
  assert.equal(quit.instance, state.instanceId)
  assert.equal(quit.body.pause, true)
  assert.notEqual(quit.bootId, probe.bootId)
})

test('冷启动 Pending 回退后重试，缺组件和伪装实例返回失败', { skip: !onWindows, timeout: 25000 }, async t => {
  const pending = await fixture('冷启动回退')
  await mkdir(pending.data, { recursive: true })
  await writeFile(join(pending.data, '.zhimo-library-state.json'), JSON.stringify({ status: 'pending' }))
  await writeFile(join(pending.program, 'pending-failure'), '')
  const primary = launch(pending.exe, '--no-browser')
  await instance(pending)
  const [args] = await rows<string[]>(join(pending.program, 'rollbacks.jsonl'))
  assert.deepEqual(args.slice(0, 4), ['rollback', '--default-dir', pending.data, '--reason'])
  assert.match(args[4], /自动回退/)
  assert.equal((await rows(join(pending.program, 'boots.jsonl'))).length, 2)
  await stop(pending, primary, t.signal)

  const missing = await fixture('缺运行组件', false)
  await exits(launch(missing.exe, '--no-browser'), 1, t.signal)
  await assert.rejects(access(missing.marker), { code: 'ENOENT' })
  assert.match(await readFile(join(missing.data, 'launcher.log'), 'utf8'), /components-missing/)

  const mismatch = await fixture('实例错误')
  await writeFile(join(mismatch.program, 'wrong-id'), '')
  await exits(launch(mismatch.exe, '--no-browser'), 1, t.signal)
  await assert.rejects(access(mismatch.marker), { code: 'ENOENT' })
  await assert.rejects(access(join(mismatch.program, 'quits.jsonl')), { code: 'ENOENT' })
})

test('异常退出清理切库后继进程，原目录和迁移副本均可重新启动', { skip: !onWindows, timeout: 25000 }, async t => {
  const portable = await fixture('待迁移套件')
  const primary = launch(portable.exe, '--no-browser')
  const started = await instance(portable)
  await fixtureRequest(started.state.port, 'respawn')
  const boot = await until(async () => {
    const current = await health(started.state.port)
    if (current?.instanceId !== started.state.instanceId || current.bootId === started.probe.bootId) return
    return (await rows<Boot>(join(portable.program, 'boots.jsonl'))).find(row => row.bootId === current.bootId)
  }, '未发现切库后的子进程')
  primary.kill()
  await exits(primary, null, t.signal)
  await until(async () => !alive(boot.pid) ? true : undefined, '启动器异常退出后仍有后继进程')
  assert.deepEqual(JSON.parse(await readFile(portable.marker, 'utf8')), started.state)
  const moved = join(work, '已移动 套件')
  await cp(portable.root, moved, { recursive: true })
  const reopened = launch(portable.exe, '--no-browser')
  const reopenedState = await instance(portable, reopened)
  assert.notEqual(reopenedState.state.instanceId, started.state.instanceId)
  await stop(portable, reopened, t.signal)

  const movedFixture = {
    root: moved, data: join(moved, '资料'), program: join(moved, '程序'),
    exe: join(moved, '知墨.exe'), marker: join(moved, '资料', '.zhimo-instance.json'),
  }
  const next = launch(movedFixture.exe, '--no-browser')
  const movedState = await instance(movedFixture, next)
  assert.notEqual(movedState.state.instanceId, started.state.instanceId)
  const [latest] = (await rows<Boot>(join(movedFixture.program, 'boots.jsonl'))).slice(-1)
  assert.equal(latest.root, moved)
  await fixtureRequest(movedState.state.port, 'crash')
  await exits(next, 1, t.signal)
  await assert.rejects(access(movedFixture.marker), { code: 'ENOENT' })
  assert.match(await readFile(join(movedFixture.data, 'launcher.log'), 'utf8'), /service-ended/)
})
