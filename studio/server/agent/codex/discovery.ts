import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'

const platforms: Record<string, readonly [string, string]> = {
  x64: ['win32-x64', 'x86_64-pc-windows-msvc'],
  arm64: ['win32-arm64', 'aarch64-pc-windows-msvc'],
}

const officialShim = /node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js/i

async function isFile(path: string) {
  return (await stat(path).catch(() => undefined))?.isFile() === true
}

// Resolve the native executable without executing npm shims or launching a shell.
export async function findCodex(explicit?: string, searchPath = process.env.Path ?? process.env.PATH ?? '', arch: string = process.arch): Promise<string | undefined> {
  if (explicit !== undefined) {
    if (!isAbsolute(explicit) || basename(explicit).toLowerCase() !== 'codex.exe' || !await isFile(explicit)) return undefined
    return realpath(explicit)
  }
  const platform = Object.hasOwn(platforms, arch) && platforms[arch]
  if (!platform) return undefined
  const [packageArch, target] = platform
  for (const entry of searchPath.split(';')) {
    const directory = entry.replace(/^"|"$/g, '')
    if (!isAbsolute(directory)) continue
    const native = join(directory, 'codex.exe')
    if (await isFile(native)) return realpath(native)
    const shim = join(directory, 'codex.cmd')
    if (!await isFile(shim)) continue
    const content = await readFile(shim, 'utf8').catch(() => '')
    if (!officialShim.test(content)) continue
    const root = join(directory, 'node_modules')
    const packageName = `@openai/codex-${packageArch}`
    for (const modules of [join(root, '@openai/codex/node_modules'), root]) {
      const vendor = join(modules, packageName, 'vendor', target, 'bin', 'codex.exe')
      if (await isFile(vendor)) return realpath(vendor)
    }
  }
  return undefined
}
