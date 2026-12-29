import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { browserFor, checkNodeProxy, guard, inside, stage, startApp } from './soak/isolation.mjs'
import { durationMinutes, plan, summarize } from './soak/metrics.mjs'
import { memoryCurve, sampleResources, sampleTimeline } from './soak/resources.mjs'
import { exercise, groupsFor, reader, verifyRestart } from './soak/workload.mjs'
import { digest } from './archive.mjs'

const studio = fileURLToPath(new URL('../../', import.meta.url))
const runtime = join(studio, '.runtime', 'p7', 'soak')
const execute = promisify(execFile)
const usage = 'node tools/release/soak.mjs --root <知墨绝对路径> [--minutes 120] [--out <报告目录>]\n' +
  '开发短测：node tools/release/soak.mjs --dev --minutes <0–120，不含端点> [--out <报告目录>]\n' +
  '设置 ZHIMO_WEB_LIBRARY 为含 legacy.json 的十书样本目录。两种模式均复制样本，并使用合成会话。\n' +
  '请使用全新解压的候选目录。--out 可指定空报告目录，默认新建独立报告目录。'

const protectedPath = path => path?.toLowerCase().split(sep).includes('.local')

async function resolvedDestination(path) {
  try { return await realpath(path) } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    return join(await resolvedDestination(dirname(path)), basename(path))
  }
}

export function options(args, library) {
  const { values } = parseArgs({ args, options: {
    root: { type: 'string' }, minutes: { type: 'string' }, out: { type: 'string' },
    dev: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return { help: true }
  if (values.dev ? values.root !== undefined : !values.root || !isAbsolute(values.root)) {
    throw Error('请指定候选目录的绝对路径 --root，或单独使用 --dev。')
  }
  const minutes = Number(values.minutes ?? durationMinutes)
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > durationMinutes || (values.dev && minutes === durationMinutes)) {
    throw Error('分钟数必须大于 0，且最多为 120；开发库仅支持短测。')
  }
  if (!library) throw Error('请设置 ZHIMO_WEB_LIBRARY，指向含 legacy.json 的十书样本目录。')
  const legacy = resolve(library, 'legacy.json')
  if ([legacy, values.root && resolve(values.root), values.out && resolve(values.out)].some(protectedPath)) {
    throw Error('长测路径不得位于 .local 中。')
  }
  return { minutes, candidate: values.root, out: values.out && resolve(values.out), legacy }
}

function errorText(error) {
  return String(error?.message ?? error).split('\n').slice(0, 6).join('\n')
}

export async function runSoak({ candidate, legacy, minutes, out }, signal) {
  if (process.platform !== 'win32') throw Error('长测启动器和资源采样需要 Windows。')
  if (!(await lstat(legacy)).isFile()) throw Error('legacy.json 必须是可复制的普通文件。')
  if (!candidate && minutes >= durationMinutes) throw Error('开发库仅支持短测。')
  legacy = await realpath(legacy)
  if (out) out = await resolvedDestination(out)
  if (candidate) candidate = await realpath(candidate)
  if ([legacy, candidate, out].some(protectedPath)) throw Error('长测路径不得位于 .local 中。')
  if (candidate && out && (candidate === out || inside(candidate, out))) throw Error('报告目录须在候选目录之外。')
  const fullRun = !!candidate && minutes === durationMinutes
  const { targets, totalMs, actions } = plan(minutes)
  const reports = out || join(runtime, 'reports')
  await mkdir(reports, { recursive: true })
  if (out && (await readdir(out)).length) throw Error('指定的报告目录须为空。')
  const report = out || await mkdtemp(join(reports, 'zhimo-soak-'))
  const startedAt = new Date().toISOString()
  await writeFile(join(report, 'result.json'), JSON.stringify({ status: 'running', startedAt }) + '\n', { flag: 'wx' })
  await mkdir(runtime, { recursive: true })
  const scratchBase = await realpath(runtime)
  const scratch = await mkdtemp(join(scratchBase, 'run-'))
  const issues = [], samples = [], events = [], networkEvents = [], browserProxyBlocks = [], logs = []
  const append = (file, row) => appendFile(join(report, file), JSON.stringify(row) + '\n')
  const observe = event => networkEvents.push({ time: new Date().toISOString(), ...event })
  const log = line => { if (logs.length === 40) logs.shift(); logs.push(line.trim()) }
  const info = { startedAt, requestedMinutes: minutes, mode: candidate ? 'portable' : 'development', fullRun,
    searchMeasurement: '十书全文面板的已预热检索，可见命中；改写采纳和撤销测本机 API。',
    memoryMeasurement: 'Windows 进程工作集。汇总 Node 和 Chromium 进程树，各用 15–30 与 105–120 分钟的窗口中位数比较。',
    networkMeasurement: '阻断并记录页面请求和 WebSocket，收集 CSP 违规。为 Node 与浏览器分别提供拒绝代理，每 30 秒采样进程直接 TCP。浏览器独立代理日志也会记录其后台请求。直接短连接和其他协议没有系统级封锁或完整审计。',
  }
  let network, browserNetwork, browser, app, page, elapsedMs = 0, persistence, phase = 'stage'
  try {
    signal.throwIfAborted()
    const target = await stage({ candidate, studio, scratch, legacy })
    if (fullRun) info.portableInventorySha256 = await digest(join(target.program, 'licenses', 'FILE-INVENTORY.json'))
    phase = 'network-probe'
    network = await guard(scratch, observe)
    info.proxyProbe = await checkNodeProxy(target.node, network, networkEvents)
    phase = 'startup'
    browserNetwork = await guard(join(scratch, 'browser'), event => {
      browserProxyBlocks.push({ time: new Date().toISOString(), ...event })
    })
    browser = await browserFor(browserNetwork, observe)
    info.browserVersion = browser.version
    info.browserChannel = browser.channel
    info.browserFallback = browser.browserFallback
    app = await startApp(target, network.env, log)
    info.appVersion = app.health.appVersion
    info.startupMs = app.startupMs
    const groups = await groupsFor(app)
    phase = 'seed-history'
    const { stdout } = await execute(target.node, [fileURLToPath(new URL('./soak/seed-history.mjs', import.meta.url)),
      target.program, target.data, groups.sample.id], { cwd: scratch, env: network.env, windowsHide: true, timeout: 15000 })
    const thread = stdout.trim()
    assert.match(thread, /^[\da-f-]{36}$/i)
    phase = 'warmup'
    page = await reader(browser, app, event => issues.push(event))
    const workload = await exercise(page, app, groups, thread)
    phase = 'timeline'
    const t0 = performance.now()
    const elapsed = () => performance.now() - t0
    const stopTimeline = new AbortController()
    const timelineSignal = AbortSignal.any([signal, stopTimeline.signal])
    const sampling = sampleTimeline(totalMs, elapsed, timelineSignal, async scheduled => {
      const row = await sampleResources(app, browser.pid, elapsed, scheduled)
      samples.push(row)
      for (const socket of row.externalTcp) observe({ kind: 'direct-tcp', role: socket.role, destination: socket.remote })
      await append('resources.jsonl', row)
      if (!row.node || !row.browser) throw Error('Windows 资源采样没有找到隔离的 Node 或浏览器进程。')
      if ((await app.api('health')).bootId !== app.health.bootId) throw Error('长测期间服务进程意外重启。')
      if (scheduled % (5 * 60_000) === 0) console.log(`资源采样 ${scheduled / 60_000} 分钟`)
    }).catch(error => {
      if (!timelineSignal.aborted) stopTimeline.abort(error)
    })
    try {
      for (const item of actions) {
        if (item.atMs > elapsed()) await delay(item.atMs - elapsed(), undefined, { signal: timelineSignal })
        timelineSignal.throwIfAborted()
        if (!app.alive()) throw Error('长测期间应用意外退出。')
        phase = item.name
        const started = elapsed()
        const latency = await workload.acts[item.name](item.index)
        const row = { operation: item.name, index: item.index, scheduledMs: item.atMs, elapsedMs: started,
          durationMs: elapsed() - started, latency }
        events.push(row)
        await append('operations.jsonl', row)
      }
      phase = 'timeline'
      if (totalMs > elapsed()) await delay(Math.ceil(totalMs - elapsed()), undefined, { signal: timelineSignal })
      await sampling
      timelineSignal.throwIfAborted()
    } catch (error) {
      throw timelineSignal.aborted ? timelineSignal.reason : error
    } finally {
      stopTimeline.abort()
      await sampling
      elapsedMs = elapsed()
    }
    phase = 'checkpoint'
    signal.throwIfAborted()
    const checkpoint = await workload.checkpoint()
    const firstBoot = app.health.bootId
    await page.context().close()
    page = undefined
    await app.stop()
    app = undefined
    phase = 'restart'
    signal.throwIfAborted()
    app = await startApp(target, network.env, log)
    assert.notEqual(app.health.bootId, firstBoot)
    info.restartMs = app.startupMs
    page = await reader(browser, app, event => issues.push(event))
    persistence = await verifyRestart(app, page, checkpoint)
  } catch (error) {
    issues.push({ kind: 'run-error', phase, message: errorText(error) })
  } finally {
    let cleanupFailed = false
    for (const [name, clean] of [['page', () => page?.context().close()], ['app', () => app?.stop()],
      ['browser', () => browser?.close()], ['browser-proxy', () => browserNetwork?.close()], ['node-proxy', () => network?.close()]]) {
      try { await clean() } catch (error) {
        cleanupFailed = true
        issues.push({ kind: 'cleanup-error', phase: name, message: errorText(error) })
      }
    }
    if (!cleanupFailed) {
      try {
        const path = await realpath(scratch)
        assert.ok(inside(scratchBase, path), '拒绝清理测试根目录以外的路径。')
        await rm(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
      } catch (error) { issues.push({ kind: 'cleanup-error', phase: 'scratch', message: errorText(error) }) }
    }
    if (cleanupFailed) info.retainedScratch = scratch
  }
  if (networkEvents.length) issues.push({ kind: 'network-attempts', count: networkEvents.length })
  const summary = summarize({ fullRun, targets, events, samples, issues, elapsedMs, persistence: !!persistence, totalMs })
  const result = { ...info, ...summary, elapsedMs, persistence: persistence ?? null, resourceSamples: samples.length,
    networkEvents, browserProxyBlocks, issues, ...(issues.length && logs.length ? { serverLogTail: logs } : {}) }
  if (samples.length) await writeFile(join(report, 'memory.svg'), memoryCurve(samples, totalMs))
  await writeFile(join(report, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  return { report, result }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const interruption = new AbortController()
  const abort = () => interruption.abort(Error('长测被中断。'))
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    const chosen = options(process.argv.slice(2), process.env.ZHIMO_WEB_LIBRARY)
    if (chosen.help) console.log(usage)
    else {
      const { report, result } = await runSoak(chosen, interruption.signal)
      const state = { passed: '两小时候选包长测通过', 'short-run': '短测通过', failed: '运行存在失败项' }
      console.log(`${state[result.status]}。报告 ${join(report, 'result.json')}`)
      for (const issue of result.issues) console.error(issue.phase ?? issue.kind, issue.message ?? issue.count ?? '')
      if (result.status === 'failed') process.exitCode = 1
    }
  } catch (error) {
    console.error(errorText(error))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}
