import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileHash } from './tree.mjs'

const run = promisify(execFile)
export const gitleaksVersion = '8.30.1'
const windows = process.platform === 'win32'
const defaultCache = fileURLToPath(new URL('../../../.runtime/p7/cache/', import.meta.url))
const pinned = {
  'win32-x64': ['windows_x64.zip', 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e', '17157e2ee8b76fc8b1d8bee607a250e34b8a8023c8bc81822d4b5ee4d78fcb7c'],
}

export function releaseCache() {
  return resolve(process.env.ZHIMO_RELEASE_CACHE || defaultCache)
}

export async function pinnedDownload(url, path, hash) {
  if (!(await lstat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)))) {
    const temporary = await mkdtemp(join(resolve(path, '..'), 'download-'))
    try {
      const partial = join(temporary, 'asset')
      await run(windows ? 'curl.exe' : 'curl', [
        '--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
        '--proto-redir', '=https', '--max-time', '120', '--retry', '2', '--output', partial, url,
      ]).catch(() => { throw Error('Pinned release asset unavailable') })
      await verify(partial, hash)
      try {
        await rename(partial, path)
      } catch {
        // Another release process may already have installed the verified archive.
        await verify(path, hash)
      }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  await verify(path, hash)
  return path
}

async function verify(path, expected) {
  if (!(await lstat(path)).isFile() || await fileHash(path) !== expected) {
    throw Error('Pinned release asset checksum mismatch')
  }
}

export async function gitleaksScan(target) {
  const platform = pinned[process.platform + '-' + process.arch]
  if (!platform) throw Error('No pinned Gitleaks build for this release host')
  const [asset, archiveHash, binaryHash] = platform
  const version = gitleaksVersion
  const name = 'gitleaks_' + version + '_' + asset
  const cache = releaseCache()
  await mkdir(cache, { recursive: true })
  const archive = await pinnedDownload(
    'https://github.com/gitleaks/gitleaks/releases/download/v' + version + '/' + name,
    join(cache, name), archiveHash,
  )
  const session = await mkdtemp(join(cache, 'gitleaks-'))
  try {
    const exe = windows ? 'gitleaks.exe' : 'gitleaks'
    await run(windows ? 'tar.exe' : 'tar', ['-xf', archive, '-C', session, exe])
      .catch(() => { throw Error('Could not extract verified Gitleaks') })
    const command = join(session, exe)
    await verify(command, binaryHash)
    if (!windows) await chmod(command, 0o700)
    const config = join(session, 'config.toml')
    const ignore = join(session, '.gitleaksignore')
    await writeFile(config, '[extend]\nuseDefault = true\n')
    await writeFile(ignore, '')
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GITLEAKS/i.test(key)))
    const result = await run(command, [
      'dir', '--config', config, '--gitleaks-ignore-path', ignore, '--ignore-gitleaks-allow',
      '--redact=100', '--no-banner', '--log-level', 'error', '--max-target-megabytes', '0',
      '--timeout', '180', '--exit-code', '23', '--report-format', 'json', '--report-path', '-', '--', '.',
    ], { cwd: target, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 190_000 })
      .then(result => ({ ...result, found: false }))
      .catch(error => {
        if (error.code !== 23) throw Error('Gitleaks scan did not complete')
        return { stdout: error.stdout, stderr: error.stderr, found: true }
      })
    let findings
    try { findings = JSON.parse(result.stdout || '[]') } catch { throw Error('Invalid Gitleaks report') }
    if (result.stderr.trim() || !Array.isArray(findings) || result.found !== (findings.length > 0)) {
      throw Error('Incomplete Gitleaks report')
    }
    return findings.map(({ File, StartLine, EndLine, StartColumn, EndColumn, RuleID }) => ({
      File, StartLine, EndLine, StartColumn, EndColumn, RuleID,
    }))
  } finally {
    // Windows may hold the executable briefly after exit. Only retry cleanup
    // inside this scan's private directory. The scanner result stays unchanged.
    await rm(session, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}
