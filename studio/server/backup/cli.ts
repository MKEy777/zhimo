import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractAndVerifyArchive } from './archive.js'
import { readSwitchState, rollbackPendingSwitch, stageRollback } from './bootstrap.js'
import { verifyAndPrepareRestoredDir } from './verify.js'

function parseArgs(argv: string[]) {
  const positional: string[] = []
  let defaultDir = resolve('.local')
  let toOriginal = false
  let reason = ''

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--default-dir' && argv[i + 1]) {
      defaultDir = resolve(argv[++i])
    } else if (arg === '--original') {
      toOriginal = true
    } else if (arg === '--reason' && argv[i + 1]) {
      reason = argv[++i]
    } else {
      positional.push(arg)
    }
  }
  return { command: positional[0] || 'status', target: positional[1], defaultDir, toOriginal, reason }
}

export async function runBackupCli(argv: string[]): Promise<{ code: number; output: string }> {
  const { command, target, defaultDir, toOriginal, reason } = parseArgs(argv)

  if (command === 'status') {
    const state = readSwitchState(defaultDir)
    if (!state) {
      return { code: 0, output: JSON.stringify({ status: 'default', activeDir: defaultDir }, null, 2) }
    }
    return { code: 0, output: JSON.stringify(state, null, 2) }
  }

  if (command === 'rollback') {
    const state = readSwitchState(defaultDir)
    const next = state?.status === 'pending' && reason
      ? rollbackPendingSwitch(defaultDir, reason)
      : stageRollback(defaultDir, { toOriginal })
    return {
      code: 0,
      output: JSON.stringify({ ok: true, activeDir: next?.activeDir ?? defaultDir, status: next?.status ?? 'stable' }, null, 2),
    }
  }

  if (command === 'verify') {
    if (!target) {
      return { code: 2, output: '用法：verify <备份文件路径.zmbak>' }
    }
    const temp = mkdtempSync(join(tmpdir(), 'zhimo-verify-'))
    try {
      const extracted = await extractAndVerifyArchive(resolve(target), { targetDir: temp })
      const checked = await verifyAndPrepareRestoredDir(temp)
      return {
        code: 0,
        output: JSON.stringify({
          verified: true,
          archiveSha256: extracted.archiveSha256,
          archiveSize: extracted.archiveSize,
          manifest: extracted.manifest,
          warnings: checked.warnings,
          pausedOnRestore: checked.pausedOnRestore,
          unlocatableAnnotations: checked.unlocatableAnnotations.length,
        }, null, 2),
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  return {
    code: 2,
    output: '支持命令：status [--default-dir <dir>] | rollback [--default-dir <dir>] [--original] | verify <archive.zmbak>',
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBackupCli(process.argv.slice(2)).then(({ code, output }) => {
    if (code === 0) console.log(output)
    else console.error(output)
    process.exit(code)
  }).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
