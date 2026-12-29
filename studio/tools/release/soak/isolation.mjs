import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium } from '@playwright/test'

const execute = promisify(execFile)
const host = '127.0.0.1'
const inherited = /^(?:SystemRoot|windir|ProgramData|COMSPEC|SystemDrive|ProgramFiles(?:\(x86\))?|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i

export function inside(parent, child) {
  const path = relative(parent, child)
  return !!path && path !== '..' && !path.startsWith('..\\') && !path.startsWith('../') && !isAbsolute(path)
}

async function copyTree(source, target) {
  await cp(source, target, { recursive: true, force: false, errorOnExist: true,
    async filter(path) {
      if ((await lstat(path)).isSymbolicLink()) throw Error('隔离副本拒绝符号链接或目录接合点。')
      return true
    } })
}

export async function stage({ candidate, studio, scratch, legacy }) {
  const development = !candidate
  const root = join(scratch, '知墨 长测')
  const data = join(root, '资料')
  const program = development ? studio : join(root, '程序')
  if (candidate) {
    const source = await realpath(candidate)
    if (inside(source, root)) throw Error('测试目录必须在候选目录之外。')
    const existing = await lstat(join(source, '资料')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing && (!existing.isDirectory() || (await readdir(join(source, '资料'))).length)) {
      throw Error('请使用全新解压的候选包，资料目录须为空。')
    }
    await mkdir(root)
    for (const name of ['知墨.exe', '程序', '扩展']) await copyTree(join(source, name), join(root, name))
  }
  await mkdir(data, { recursive: true })
  await cp(legacy, join(data, 'legacy.json'), { force: false, errorOnExist: true })
  return { root, data, program, development, node: development ? process.execPath : join(program, 'runtime', 'node.exe') }
}

function originOf(value, fallback = '') {
  try { return new URL(value).origin } catch { return fallback }
}

export async function guard(scratch, observe) {
  const profile = join(scratch, 'profile')
  const appData = join(profile, 'AppData', 'Roaming')
  const local = join(profile, 'AppData', 'Local')
  const temp = join(scratch, 'temp')
  await Promise.all([appData, local, temp].map(path => mkdir(path, { recursive: true })))
  const deny = (kind, value) => observe({ kind, destination: originOf(value, 'unknown') })
  const proxy = createServer((request, response) => {
    deny('proxy-http', request.url)
    response.writeHead(403).end()
  })
  proxy.on('connect', (request, socket) => {
    deny('proxy-connect', 'https://' + request.url)
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  proxy.on('upgrade', (request, socket) => {
    deny('proxy-upgrade', request.url)
    socket.destroy()
  })
  proxy.listen(0, host)
  await once(proxy, 'listening')
  const url = `http://${host}:${proxy.address().port}`
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key))),
    PATH: join(process.env.SystemRoot, 'System32'), APPDATA: appData, LOCALAPPDATA: local,
    HOME: profile, USERPROFILE: profile, TEMP: temp, TMP: temp,
    NODE_USE_ENV_PROXY: '1', HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: host,
  }
  return { url, env, close: () => new Promise((resolve, reject) => {
    proxy.close(error => error ? reject(error) : resolve())
    proxy.closeAllConnections()
  }) }
}

// This probe stays on 127/8 even if a candidate's Node ignores the environment proxy.
export async function checkNodeProxy(node, network, observed) {
  const start = observed.length
  await execute(node, ['--input-type=module', '-e', `
    import { get as getHttp } from 'node:http';
    import { get as getHttps } from 'node:https';
    const request = (get, url) => new Promise(resolve => get(url, {signal: AbortSignal.timeout(3000)}, res => {
      res.resume(); res.on('end', resolve);
    }).on('error', resolve));
    await Promise.all([
      fetch('http://127.0.0.2:34121/', {signal: AbortSignal.timeout(3000)}).catch(() => {}),
      fetch('https://127.0.0.2:34122/', {signal: AbortSignal.timeout(3000)}).catch(() => {}),
      request(getHttp, 'http://127.0.0.2:34123/'), request(getHttps, 'https://127.0.0.2:34124/'),
    ]);`], { env: network.env, windowsHide: true, timeout: 6000 })
  const probe = observed.slice(start)
  if (![34121, 34122, 34123, 34124].every(port => probe.some(row => row.destination.endsWith('127.0.0.2:' + port)))) {
    throw Error('候选 Node 未通过 HTTP 与 HTTPS 本机拒绝代理探针。')
  }
  observed.splice(start)
  return probe
}

export async function browserFor(network, observe) {
  const options = { host, headless: true, env: network.env, proxy: { server: network.url, bypass: host }, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability',
    '--disable-quic', '--disable-sync', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] }
  let server
  let channel = 'chromium'
  const browserFallback = []
  // Playwright also creates files in the controller's temp directory before spawning Chromium.
  const previousTemp = process.env.TEMP
  const previousTmp = process.env.TMP
  process.env.TEMP = process.env.TMP = network.env.TEMP
  try {
    for (const choice of ['chromium', 'chrome', 'msedge']) {
      try {
        server = await chromium.launchServer(choice === 'chromium' ? options : { ...options, channel: choice })
        channel = choice
        break
      } catch (error) {
        browserFallback.push(`${choice}: ${error.message.split('\n')[0]}`)
      }
    }
    if (!server) throw Error(browserFallback.join('\n'))
  } finally {
    if (previousTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = previousTemp
    if (previousTmp === undefined) delete process.env.TMP
    else process.env.TMP = previousTmp
  }
  try {
    const browser = await chromium.connect(server.wsEndpoint())
    return { pid: server.process().pid, version: browser.version(), channel, browserFallback, close: () => server.close(),
      async page(origin) {
        const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' })
        context.setDefaultTimeout(9000)
        await context.route('**/*', route => {
          const url = new URL(route.request().url())
          if (url.origin === origin || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
          observe({ kind: 'browser-request', destination: url.origin })
          return route.abort('blockedbyclient')
        })
        await context.routeWebSocket('**/*', route => {
          const url = new URL(route.url())
          if (url.protocol === 'ws:' && 'http://' + url.host === origin) return route.connectToServer()
          observe({ kind: 'browser-websocket', destination: url.origin })
          return route.close({ code: 1008 })
        })
        await context.exposeBinding('soakCspViolation', (_source, value) => {
          const destination = originOf(value)
          if (destination && destination !== origin && destination !== 'null') observe({ kind: 'browser-csp', destination })
        })
        await context.addInitScript(() => {
          document.addEventListener('securitypolicyviolation', event => { void window.soakCspViolation(event.blockedURI) })
        })
        return context.newPage()
      } }
  } catch (error) {
    await server.close()
    throw error
  }
}

function processHandle(child) {
  const exited = new Promise(resolve => {
    child.once('error', error => resolve({ error }))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, exited, alive: () => !!child.pid && child.exitCode === null && child.signalCode === null }
}

async function timedExit(handle, ms) {
  const timer = new AbortController()
  try {
    return await Promise.race([handle.exited, delay(ms, null, { signal: timer.signal })])
  } finally { timer.abort() }
}

async function killTree(handle) {
  if (!handle.alive()) return
  try {
    await execute(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(handle.child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 8000 })
  } catch (error) { if (handle.alive()) throw error }
  if (!(await timedExit(handle, 5000))) throw Error('隔离应用进程树未退出。')
}

export async function waitFor(read, ms = 12_000) {
  const end = performance.now() + ms
  do {
    const value = await read()
    if (value) return value
    await delay(100)
  } while (performance.now() < end)
  throw Error('等待超时：' + read.name)
}

async function freePort() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

export async function startApp(target, env, onLog) {
  const { root, node, program, data, development } = target
  const launcher = args => processHandle(spawn(join(root, '知墨.exe'), args, {
    cwd: root, env, windowsHide: true, stdio: 'ignore',
  }))
  const marker = join(data, '.zhimo-instance.json')
  let identity = development ? { port: await freePort(), instanceId: randomUUID() } : undefined
  const handle = development ? processHandle(spawn(node, [join(program, 'build', 'server', 'main.js')], {
    cwd: program, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, ZHIMO_DATA_DIR: data, ZHIMO_PORT: String(identity.port), ZHIMO_INSTANCE_ID: identity.instanceId },
  })) : launcher(['--no-browser'])
  handle.child.stdout?.on('data', chunk => onLog(chunk.toString()))
  handle.child.stderr?.on('data', chunk => onLog(chunk.toString()))
  let origin
  const started = performance.now()
  try {
    const health = await waitFor(async function instanceHealth() {
      if (!handle.alive()) throw Error('应用启动失败：' + JSON.stringify(await handle.exited))
      if (!development) {
        try { identity = JSON.parse(await readFile(marker, 'utf8')) } catch (error) {
          if (error.code === 'ENOENT' || error instanceof SyntaxError) return
          throw error
        }
        if (identity.pid !== handle.child.pid) throw Error('运行标记的 PID 与隔离启动器不符。')
      }
      if (!Number.isInteger(identity.port) || identity.port < 1 || identity.port > 65535 || typeof identity.instanceId !== 'string') {
        throw Error('实例标记的端口或身份无效。')
      }
      origin = `http://${host}:${identity.port}`
      try {
        const response = await fetch(origin + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1200) })
        const body = response.ok && await response.json()
        if (body.app === 'zhimo-studio' && body.version === 1 && body.instanceId === identity.instanceId && body.bootId) return body
      } catch { /* Start-up has not reached the health endpoint yet. */ }
    }, 45_000)
    async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
      const response = await fetch(origin + '/api/' + path, { method, redirect: 'error',
        signal: AbortSignal.timeout(15_000), body: JSON.stringify(body),
        headers: { 'X-Zhimo': 'studio', 'X-Zhimo-Instance': identity.instanceId, 'Content-Type': 'application/json' },
      })
      if (!response.ok) throw Error(`${method} ${path}: HTTP ${response.status}`)
      return response.json()
    }
    return { api, origin, health, development, pid: handle.child.pid, startupMs: performance.now() - started,
      alive: handle.alive,
      async stop() {
        if (!handle.alive()) throw Error('应用已意外退出。')
        let stopper
        try {
          if (development) await api('quit', { pause: true })
          else stopper = launcher(['--no-browser', '--stop'])
          const ended = await timedExit(handle, 85_000)
          if (ended?.code !== 0) throw Error('应用未能正常退出：' + JSON.stringify(ended))
          if (stopper && (await timedExit(stopper, 3000))?.code !== 0) throw Error('启动器停止命令没有成功退出。')
          if (!development) await waitFor(async function markerRemoved() {
            try { await lstat(marker); return false } catch (error) {
              if (error.code === 'ENOENT') return true
              throw error
            }
          }, 5000)
        } finally {
          await killTree(handle)
          if (stopper) await killTree(stopper)
        }
      } }
  } catch (error) {
    await killTree(handle)
    throw error
  }
}
