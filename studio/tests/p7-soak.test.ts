import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// These JavaScript entry points are also used with plain Node on a release checkout.
const metrics = await import(new URL('../tools/release/soak/metrics.mjs', import.meta.url).href)
const isolation = await import(new URL('../tools/release/soak/isolation.mjs', import.meta.url).href)
const resources = await import(new URL('../tools/release/soak/resources.mjs', import.meta.url).href)
const { options } = await import(new URL('../tools/release/soak.mjs', import.meta.url).href)
const studio = fileURLToPath(new URL('../', import.meta.url))

test('正式计划均匀覆盖两个对照窗口并保留规定的操作计数', () => {
  const { actions, targets, totalMs } = metrics.plan(120)
  assert.equal(totalMs, 7_200_000)
  assert.deepEqual(targets, {
    scroll: 600, contents: 60, term: 100, source: 100, graph: 60, search: 80,
    highlight: 40, note: 30, switchGroup: 20, reopenWorkbench: 20, rewrite: 20,
  })
  for (const [name, count] of Object.entries(targets)) {
    const all = actions.filter((row: { name: string }) => row.name === name)
    assert.equal(all.length, count)
    const inWindow = (from: number, until: number) => all.filter((row: { atMs: number }) =>
      row.atMs >= from * 60_000 && row.atMs <= until * 60_000)
    assert.ok(inWindow(15, 30).length >= 2)
    assert.ok(inWindow(105, 120).length >= 2)
  }
  assert.equal(metrics.percentile(Array.from({ length: 20 }, (_, index) => index + 1), .95), 19)
  assert.equal(metrics.percentile([], .95), null)
})

test('短测结果不能充当长测，超过预算、采样缺失与重启失败均可区分', () => {
  const sample = (scheduledMs: number, nodeMiB = 240) => ({
    scheduledMs, elapsedMs: scheduledMs + 100,
    node: { workingSetBytes: nodeMiB * 2 ** 20 }, browser: { workingSetBytes: 500 * 2 ** 20 },
  })
  const time = 7_200_000
  const short = { fullRun: false, elapsedMs: 33_000, totalMs: 33_000, persistence: true, issues: [],
    targets: { term: 1 }, events: [{ elapsedMs: 800, operation: 'term', latency: { term: 100 } }],
    samples: [sample(0), sample(30_000)] }
  assert.equal(metrics.summarize(short).status, 'short-run')
  assert.equal(metrics.summarize({ ...short, samples: [sample(0)] }).status, 'failed')
  assert.equal(metrics.summarize({ ...short, persistence: false }).status, 'failed')
  const names = ['term', 'source', 'search', 'selection', 'note', 'apply', 'undo', 'saved']
  const full = { ...short, fullRun: true, totalMs: time, elapsedMs: time + 615,
    samples: Array.from({ length: 241 }, (_, index) => sample(index * 30_000)),
    events: [15, 105].map((t, index) => ({ elapsedMs: t * 60_000, operation: 'term',
      latency: Object.fromEntries(names.map(name => [name, name === 'term' && index ? 150 : 80])) })),
  }
  const slowed = metrics.summarize(full)
  assert.equal(slowed.latency.term.early.p95Ms, 80)
  assert.equal(slowed.latency.term.late.p95Ms, 150)
  assert.equal(slowed.status, 'failed')
  assert.equal(slowed.checks.find((row: { name: string }) => row.name === 'latency.term.degradation').passed, false)
  full.events[1].latency.term = 100
  assert.equal(metrics.summarize(full).status, 'passed')
  full.samples = full.samples.map(row => row.scheduledMs >= 105 * 60_000 ? sample(row.scheduledMs, 400) : row)
  assert.equal(metrics.summarize(full).memory.node.growthMiB, 160)
  assert.equal(metrics.summarize(full).status, 'failed')
})

test('拒绝相对候选目录、有资料的包与 .local 路径', async () => {
  assert.throws(() => options(['--root', '知墨'], studio), /绝对路径/)
  assert.throws(() => options(['--dev', '--minutes', '120'], studio), /短测/)
  assert.throws(() => options(['--dev', '--minutes', '1'], join(studio, '.local')), /\.local/)
  const base = join(studio, '.runtime', 'p7', 'soak')
  await mkdir(base, { recursive: true })
  const temp = await mkdtemp(join(await realpath(base), 'test-dirty-'))
  try {
    const candidate = join(temp, 'candidate')
    const data = join(candidate, '资料')
    const scratch = join(temp, 'scratch')
    await mkdir(data, { recursive: true })
    await mkdir(scratch)
    await writeFile(join(data, 'existing.json'), '{}')
    await assert.rejects(isolation.stage({ candidate, studio, scratch, legacy: '' }), /全新解压/)
    assert.deepEqual(await readdir(scratch), [])
    assert.deepEqual(await readdir(data), ['existing.json'])
  } finally {
    const path = await realpath(temp)
    assert.ok(isolation.inside(await realpath(base), path))
    await rm(path, { recursive: true, force: true })
  }
})

test('拒绝代理拦截四种 Node HTTP(S) 请求并过滤本地 TCP', { skip: process.platform !== 'win32' }, async () => {
  const base = join(studio, '.runtime', 'p7', 'soak')
  await mkdir(base, { recursive: true })
  const temp = await mkdtemp(join(await realpath(base), 'test-proxy-'))
  const events: { kind: string; destination: string }[] = []
  const guard = await isolation.guard(temp, (event: typeof events[number]) => events.push(event))
  try {
    const probes = await isolation.checkNodeProxy(process.execPath, guard, events)
    assert.equal(new Set(probes.map((row: typeof events[number]) => row.destination)).size, 4)
    assert.deepEqual(events, [])
    assert.equal(resources.externalTcp('127.0.0.1:8080'), false)
    assert.equal(resources.externalTcp('[::ffff:127.0.0.1]:3128'), false)
    assert.equal(resources.externalTcp('[::]:0'), false)
    assert.equal(resources.externalTcp('[2001:db8::1]:443'), true)
    assert.equal(resources.externalTcp('192.0.2.1:443'), true)
  } finally {
    await guard.close()
    const path = await realpath(temp)
    assert.ok(isolation.inside(await realpath(base), path))
    await rm(path, { recursive: true, force: true })
  }
})

test('工作集曲线使用实际采样时间，采样缺口不插值', () => {
  const curve = resources.memoryCurve([0, 30_000, 90_000].map(scheduledMs => ({ scheduledMs,
    elapsedMs: scheduledMs + 10, node: { workingSetBytes: 128 * 2 ** 20 }, browser: { workingSetBytes: 256 * 2 ** 20 },
  })), 120_000)
  assert.match(curve, /<path d="M70\.07,[\d.]+ L270\.07,[\d.]+ M670\.07,[\d.]+"/)
  assert.match(curve, /Node 与 Chromium 的工作集曲线/)
})

test('浏览器允许应用端口并阻止其它回环端口的页面访问', { skip: process.platform !== 'win32' }, async () => {
  const base = join(studio, '.runtime', 'p7', 'soak')
  await mkdir(base, { recursive: true })
  const temp = await mkdtemp(join(await realpath(base), 'test-browser-'))
  const app = createServer((_req, res) => res.end('allowed')).listen(0, '127.0.0.1')
  let deniedHits = 0
  const other = createServer((_req, res) => { deniedHits++; res.end('unexpected') }).listen(0, '127.0.0.1')
  const listening = Promise.all([once(app, 'listening'), once(other, 'listening')])
  const observed: { kind: string; destination: string }[] = []
  const network = await isolation.guard(temp, () => undefined)
  let browser
  try {
    await listening
    const addresses = [app.address(), other.address()]
    const [origin, denied] = addresses.map(address => {
      assert.ok(address && typeof address !== 'string')
      return 'http://127.0.0.1:' + address.port
    })
    browser = await isolation.browserFor(network, (event: typeof observed[number]) => observed.push(event))
    const page = await browser.page(origin)
    assert.equal((await page.goto(origin)).status(), 200)
    await assert.rejects(page.goto(denied), /ERR_BLOCKED_BY_CLIENT/)
    assert.equal(deniedHits, 0)
    assert.ok(observed.some(event => event.kind === 'browser-request' && event.destination === denied))
  } finally {
    await browser?.close()
    await network.close()
    app.closeAllConnections()
    other.closeAllConnections()
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => other.close(resolve))])
    const path = await realpath(temp)
    assert.ok(isolation.inside(await realpath(base), path))
    await rm(path, { recursive: true, force: true })
  }
})
