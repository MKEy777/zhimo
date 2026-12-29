import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const studio = fileURLToPath(new URL('../', import.meta.url))
const onWindows = process.platform === 'win32' && process.arch === 'x64'
const run = promisify(execFile)
const library = 'lib-recovery-f36acef6-65af-4d8f-a781-c1eedd1c29ab'
const digest = 'a'.repeat(64)
let work: string
let harness: string

const probe = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using Zhimo.Launcher;

internal static class Probe
{
    private static void Check(bool value)
    {
        if (!value) throw new Exception("Policy assertion failed");
    }

    private static ServiceHealth Health(params string[] flags)
    {
        var body = new Dictionary<string, object>();
        foreach (var flag in flags) body.Add(flag, true);
        return new ServiceHealth("verified-boot", "root:original", body);
    }

    private static void Policy()
    {
        var idle = Health();
        Check(!idle.PauseOnQuit && idle.QuitPrompt == null && idle.QuitBlocked == null);
        var processing = Health("busy", "processing");
        Check(processing.PauseOnQuit && processing.QuitPrompt == null);
        var work = Health("busy", "research", "agent", "processing");
        Check(work.PauseOnQuit && work.QuitPrompt.Contains("保存研究进度") &&
            work.QuitPrompt.Contains("中止本轮") && work.QuitPrompt.Contains("检查点"));
        Check(Health("busy", "agent").QuitPrompt.Contains("中止本轮"));
        Check(Health("busy", "research").QuitPrompt.Contains("保存研究进度"));
        Check(Health("busy", "maintenance", "research").QuitBlocked.Contains("维护"));
        Check(Health("busy", "writing", "agent").QuitBlocked.Contains("上传"));
        Check(Health("busy").QuitPrompt != null);
        Check(idle.SameWork(Health()) && !idle.SameWork(processing));
        Check(!idle.SameWork(new ServiceHealth("replacement-boot", "root:original", new Dictionary<string, object>())));
        Check(idle.MatchesLibrary("original") && !idle.MatchesLibrary("orig") && !idle.MatchesLibrary("root:original"));
        Check(LauncherProblem.Startup("database").CanRecover && LauncherProblem.Startup("recovery").CanRecover);
        Check(!LauncherProblem.Startup("future").CanRecover && !LauncherProblem.Startup("space").CanRecover);
        Console.WriteLine("ok");
    }

    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        var mode = args[0];
        if (mode == "policy") { Policy(); return 0; }
        var root = args[1];
        using (var timer = new CancellationTokenSource())
        using (var service = new StudioService(root, Path.Combine(root, "资料")))
        {
            if (mode == "timeout") timer.CancelAfter(1000);
            try
            {
                using (var session = service.Recover(args[2], timer.Token))
                {
                    if (mode == "cancel")
                    {
                        session.Cancel();
                        Console.WriteLine("cancelled");
                    }
                    else
                    {
                        Console.WriteLine(session.Preview.Summary);
                        Console.WriteLine(session.Restore(true));
                    }
                }
            }
            catch (LauncherProblem error)
            {
                Console.WriteLine(timer.IsCancellationRequested ? "aborted" : error.Message);
            }
            catch (Exception)
            {
                if (!timer.IsCancellationRequested) throw;
                Console.WriteLine("aborted");
            }
        }
        return 0;
    }
}
`

const pipeWorker = String.raw`
const { createConnection } = require('node:net')
const { appendFileSync, readFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const name = process.env.ZHIMO_RECOVERY_PIPE
if (!/^zhimo-recovery-[a-f0-9]{32}$/.test(name)) process.exit(9)
const mode = readFileSync('mode', 'utf8')
const pipe = createConnection('\\\\.\\pipe\\' + name)
const input = createInterface({ input: pipe })
const send = frame => pipe.write(JSON.stringify(frame) + '\n')
input.on('line', line => {
  const frame = JSON.parse(line)
  appendFileSync('received.jsonl', JSON.stringify({
    frame, root: process.env.ZHIMO_PORTABLE_ROOT, cwd: process.cwd(), argc: process.argv.length,
    leaked: ['ZHIMO_DATA_DIR', 'NODE_OPTIONS', 'NODE_PATH'].filter(key => key in process.env),
  }) + '\n')
  if (frame.file) {
    if (mode === 'timeout') return
    if (mode === 'raw-error') {
      send({ type: 'error', message: 'PRIVATE_PATH 原文 abc' })
      return pipe.end()
    }
    send({
      type: 'preview', archiveSha256: '__DIGEST__', createdAt: '2026-12-29T10:12:00.000Z',
      groups: 2, annotations: 3, threads: 5, unlocatable: 7, unapplied: 11, invalidPositions: 13,
      paused: 17, hasBrowserSettings: mode !== 'no-settings',
    })
  } else {
    send(frame.action === 'cancel' ? { type: 'cancelled' } : { type: 'restored', libraryId: '__LIBRARY__' })
    pipe.end()
  }
})
`.replace('__DIGEST__', digest).replace('__LIBRARY__', library)

before(async () => {
  if (!onWindows) return
  const sandbox = join(studio, '.runtime', 'p7', 'launcher')
  await mkdir(sandbox, { recursive: true })
  work = await mkdtemp(join(sandbox, '恢复管道测试-'))
  harness = join(work, 'probe.exe')
  const source = join(work, 'Probe.cs')
  await writeFile(source, probe)
  const launcher = join(studio, 'launcher')
  const files = (await readdir(launcher)).filter(name => name.endsWith('.cs')).map(name => join(launcher, name))
  const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  await run(csc, ['/nologo', '/platform:x64', '/codepage:65001', '/main:Probe', '/reference:System.Windows.Forms.dll',
    '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', '/out:' + harness, source, ...files],
  { windowsHide: true })
})

after(async () => {
  if (work) await rm(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

async function simulate(mode: string) {
  const root = join(work, '合成案例 ' + mode)
  const program = join(root, '程序')
  const data = join(root, '资料')
  const backup = join(root, '合成备份.zmbak')
  const original = join(data, 'studio.sqlite3')
  await Promise.all([mkdir(join(program, 'runtime'), { recursive: true }), mkdir(data, { recursive: true }),
    mkdir(join(program, 'build', 'server', 'backup'), { recursive: true })])
  await Promise.all([
    copyFile(process.execPath, join(program, 'runtime', 'node.exe')),
    writeFile(join(program, 'package.json'), '{"type":"commonjs"}'),
    writeFile(join(program, 'build', 'server', 'backup', 'recovery.js'), pipeWorker),
    writeFile(join(program, 'mode'), mode),
    writeFile(backup, 'synthetic'),
    writeFile(original, 'damaged original sentinel'),
  ])
  const { stdout } = await run(harness, [mode, root, backup], {
    timeout: 12000, windowsHide: true,
    env: { ...process.env, ZHIMO_DATA_DIR: 'synthetic', NODE_OPTIONS: '--not-a-real-option', NODE_PATH: 'synthetic' },
  })
  const received = await readFile(join(program, 'received.jsonl'), 'utf8').catch(() => '')
  assert.ok(received, stdout)
  const records = received.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(await readFile(original, 'utf8'), 'damaged original sentinel')
  assert.deepEqual(records[0], { frame: { file: backup }, root, cwd: program, argc: 2, leaked: [] })
  return { stdout, decisions: records.slice(1).map(record => record.frame) }
}

test('托盘退出决策覆盖空闲、研究、Agent、检查点和写入或维护', { skip: !onWindows }, async () => {
  const { stdout } = await run(harness, ['policy'], { windowsHide: true })
  assert.equal(stdout.trim(), 'ok')
})

test('真实 Windows 管道预览、确认、阅读偏好选项和取消', { skip: !onWindows, timeout: 30000 }, async () => {
  const restored = await simulate('restore')
  assert.deepEqual(restored.decisions, [{ action: 'restore', archiveSha256: digest, settings: true }])
  assert.match(restored.stdout, /备份时间.*[\s\S]*书组 2，笔记 3，会话 5/)
  assert.match(restored.stdout, /无法定位的笔记 7，未应用的改写 11[\s\S]*无效阅读位置 13，恢复为暂停的任务 17/)
  assert.match(restored.stdout, /原库会保留。模型密钥需重新配置。/)
  assert.ok(restored.stdout.includes(library))
  assert.deepEqual((await simulate('no-settings')).decisions, [{ action: 'restore', archiveSha256: digest, settings: false }])
  const cancelled = await simulate('cancel')
  assert.deepEqual(cancelled.decisions, [{ action: 'cancel' }])
  assert.equal(cancelled.stdout.trim(), 'cancelled')
})

test('恢复管道等待期间可取消，Node 错误文案经脱敏后显示', { skip: !onWindows, timeout: 30000 }, async () => {
  const aborted = await simulate('timeout')
  assert.equal(aborted.stdout.trim(), 'aborted')
  assert.deepEqual(aborted.decisions, [])
  const failed = await simulate('raw-error')
  assert.match(failed.stdout, /原库已保留/)
  assert.doesNotMatch(failed.stdout, /PRIVATE_PATH|原文 abc/)
  assert.deepEqual(failed.decisions, [])
})
