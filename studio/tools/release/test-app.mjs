import { spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { once } from 'node:events'
import { existsSync } from 'node:fs'

export function arg(flag) {
  const i = process.argv.indexOf('--' + flag)
  return i < 0 ? undefined : process.argv[i+1]
}
export function cleanRoot() {
  if (!arg('root')) throw Error('Pass --root <unpacked 知墨 directory>')
  const root = resolve(arg('root'))
  if (existsSync(join(root,'资料')) || !existsSync(join(root,'知墨.exe'))) throw Error('Use a pristine candidate, without any user data')
  return root
}
export async function sandbox(root, name) {
  const work = await mkdtemp(join(tmpdir(),'zm-'))
  const copy = join(work, name)
  await cp(root, copy, {recursive:true, force:false, errorOnExist:true})
  return copy
}
export async function until(read, timeout = 30000, interval = 100) {
  const limit = performance.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(interval)
  } while (performance.now() < limit)
  throw Error('Timed out waiting for ' + read.name)
}
export function launcher(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|windir|LOCALAPPDATA|APPDATA|USERPROFILE|USERDOMAIN|USERNAME|TEMP|TMP|ProgramData|COMSPEC|SystemDrive|HOMEDRIVE|HOMEPATH|ProgramFiles(?:\(x86\))?)$/i.test(key)))
  env.PATH = join(process.env.SystemRoot,'System32')
  return spawn(join(root,'知墨.exe'), ['--no-browser', ...args], {cwd:root,env,windowsHide:true,stdio:'ignore'})
}
export async function start(root) {
  const t = performance.now()
  const child = launcher(root)
  const file = join(root,'资料','.zhimo-instance.json')
  let identity, origin
  try {
    const health = await until(async function ready() {
      if (child.exitCode !== null) throw Error('Launcher failed with code ' + child.exitCode)
      try {
        identity = JSON.parse(await readFile(file,'utf8'))
        if (identity.pid !== child.pid) return
        origin = 'http://127.0.0.1:' + identity.port
        const data = await (await fetch(origin+'/api/health', {signal:AbortSignal.timeout(1000)})).json()
        if (data.instanceId === identity.instanceId && data.app === 'zhimo-studio') return data
      } catch {}
    }, 45000)
    const ms = Math.round(performance.now() - t)
    const headers = {'X-Zhimo':'studio', 'X-Zhimo-Instance':identity.instanceId}
    const request = (path, init={}) => fetch(origin + '/api/' + path, {
      signal:AbortSignal.timeout(30000), ...init, headers:{...headers, ...init.headers}})
    async function api(...params) {
      const response = await request(...params)
      if (!response.ok) throw Error(params[0] + ' HTTP ' + response.status)
      return response.json()
    }
    return { child, root, origin, health, api, request, headers, ms, t,
      async stop() {
        if (child.exitCode !== null) return
        const exit = once(child,'exit', {signal:AbortSignal.timeout(65000)})
        launcher(root,'--stop')
        await exit
        await until(async function stopped(){return !(await stat(file).catch(()=>null))},5000)
      } }
  } catch (err) {
    if (child.exitCode === null) launcher(root,'--stop')
    throw err
  }
}
