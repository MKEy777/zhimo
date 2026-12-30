import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'
import { projectPath } from '../server/agent/project-routes.js'
import { previousTableReceipt } from '../server/agent/reading-receipt.js'
import { classifyAndValidateArchivePath } from '../server/backup/archive.js'
import { createCleanSnapshot } from '../server/backup/snapshot.js'
import { verifyAndPrepareRestoredDir } from '../server/backup/verify.js'
import { Store } from '../server/commission/store.js'
import { registerReader } from '../server/reader.js'
import { initRuntime } from '../server/runtime/state.js'
import { storeArtifact } from '../server/workbench/artifacts.js'
import { registerWorkbench } from '../server/workbench/index.js'
import type { ProjectView } from '../shared/agent-provider.js'
import { library, memory, oldThread, selection } from './p88-fixture.js'

test('归档往返保留回执、研究用量、查证原句和项目偏好，排除写锁与连接信息', async t => {
  const f = await library(t)
  const { db, store, shelf, reading, request, workspace } = f
  const release = store.lock(shelf)
  const interrupted = randomUUID()
  store.start(shelf, interrupted, '继续核对')
  store.interrupted(shelf, interrupted)
  store.saveDraft(shelf, '草稿 Bearer SECRET-HEADER-001')
  db.exec(`UPDATE agent_project_operation SET result=json_set(result,
    '$.headers.Authorization','Bearer SECRET-HEADER-002','$.baseUrl','https://private.invalid',
    '$.apiKey','SECRET-KEY-003')`)
  const tasks = new Store(db)
  initRuntime(tasks)
  const job = tasks.create('比较两书', '如何学习？', 'deep', randomUUID(), [])
  db.prepare('INSERT INTO research_codex_turn VALUES (?,?,?,?,?,?,?,?,?)')
    .run(job.id, job.work.taskId, 'unit', 'request', 'req-hash', 'thread-hash', 'turn-hash', 1, 123)
  const { archive, target, saved, stage } = await f.restore()
  release()
  const path = 'codex-memory/' + workspace.id + '.md'
  assert.deepEqual([...archive.extractedFiles.keys()].sort(), [path, 'data/studio.sqlite3'])
  assert.equal(archive.manifest.stats.threads, 2)
  assert.equal(archive.manifest.stats.turns, 1)
  assert.equal(await readFile(archive.extractedFiles.get(path)!, 'utf8'), memory)
  const bytes = await readFile(join(stage, 'studio.sqlite3'))
  assert.doesNotMatch(bytes.toString(), /agent_project_writer|SECRET-|private\.invalid|research_reply|PROJECT-FILES-EXCLUDED/)
  assert.equal(target.prepare('SELECT COUNT(*) AS n FROM agent_project_writer').get()?.n, 0)
  assert.equal(target.prepare('SELECT usage FROM research_codex_turn WHERE confirmed=1').get()?.usage, 123)
  assert.deepEqual(saved.results(reading), store.results(reading).map(({ id, title, citations }) => ({ id, title, citations })))
  assert.equal(saved.delivery(shelf, interrupted)?.state, 'interrupted')
  assert.equal(saved.delivery(reading, request)?.state, 'completed')
  assert.deepEqual(saved.messages(reading), store.messages(reading))
  const repeat = await createCleanSnapshot(target, f.dataDir, join(f.root, 'repeat'), { projectRoot: join(f.root, 'empty') })
  assert.equal(await readFile(repeat.files.find(item => item.archivePath === path)!.sourcePath, 'utf8'), memory)
})

test('同账号可离线查阅备份，保留桌面锚点，重放已保存表格的请求不增加模型调用或笔记', async t => {
  const f = await library(t)
  const { db, bundle, store, reading, request, workspace } = f
  storeArtifact(db, bundle, reading, request, {
    id: 'table-1', title: '两位作者', citations: ['boat', 'ask'],
    content: { kind: 'table', columns: ['作者', '说法'], rows: [['荀子', '善假于物'], ['韩愈', '解惑']] },
  })
  const save = randomUUID()
  const text = '把刚才的表格存成笔记'
  const source = Fastify()
  t.after(() => source.close())
  const workbench = registerWorkbench(source, db, registerReader(source, db, [bundle]))
  const receipt = previousTableReceipt({ db, bundle, workbench, sessionId: reading, requestId: save })
  assert.equal(receipt.actions.length, 1)
  assert.equal(receipt.actions[0].status, 'applied')
  store.start(reading, save, text)
  store.recordLocal(reading, save, text, receipt.text)
  const { target, saved } = await f.restore()
  await writeFile(join(f.directory, 'MEMORY.md'), '旧偏好')
  const local = await f.app.inject({ url: projectPath + '/restored/' + reading })
  assert.equal(local.statusCode, 200)
  assert.equal(local.json().messages.length, 4)
  assert.equal(local.json().results[0].citations[0].id, 'boat')
  assert.equal(local.json().artifacts[0].content.rows[1][1], '解惑')
  assert.equal(f.calls.discover, 0)
  const reopened = (await f.post(f.sessionPath + '/sync')).json<ProjectView>()
  assert.equal(reopened.current.artifacts?.[0].title, '两位作者')
  assert.deepEqual(f.calls.reads, [oldThread])
  assert.equal(saved.session(workspace.id, reading).anchor, 'old-anchor')
  assert.equal(await readFile(join(f.directory, 'MEMORY.md'), 'utf8'), memory)
  await writeFile(join(f.directory, 'MEMORY.md'), '恢复后更新')
  const replay = await f.post(f.sessionPath + '/send', {
    requestId: save, text, revision: 0, selection, reading: { intent: 'ask' },
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.match(replay.body, /"status":"completed"/)
  assert.match(replay.body, /"type":"action"/)
  assert.ok(replay.body.includes(receipt.actions[0].id))
  assert.equal(await readFile(join(f.directory, 'MEMORY.md'), 'utf8'), '恢复后更新')
  assert.equal(target.prepare('SELECT COUNT(*) AS total FROM annotation').get()?.total, 1)
  assert.equal(target.prepare('SELECT COUNT(*) AS total FROM agent_artifact').get()?.total, 1)
  assert.deepEqual(f.calls.opens, [])
  assert.deepEqual(f.calls.sent, [])
})

test('偏好拒绝链接、超长文件、越界路径和没有对应项目的文件', async t => {
  const f = await library(t)
  const folder = join(f.root, 'other')
  await mkdir(folder)
  await writeFile(join(folder, 'MEMORY.md'), '不应打包')
  for (const reason of ['hardlink', 'oversize', 'junction', 'missing']) {
    const dest = join(f.projects, f.store.reserve(reason).id)
    if (reason === 'junction') await symlink(folder, dest, 'junction')
    else if (reason !== 'missing') {
      await mkdir(dest)
      if (reason === 'hardlink') await link(join(folder, 'MEMORY.md'), join(dest, 'MEMORY.md'))
      else await writeFile(join(dest, 'MEMORY.md'), '字'.repeat(2001))
    }
  }
  const stage = join(f.root, 'invalid')
  const snapshot = await createCleanSnapshot(f.db, f.root, stage, { projectRoot: f.projects })
  assert.equal(snapshot.files.filter(entry => entry.archivePath.startsWith('codex-memory/')).length, 1)
  for (const path of ['../p.md', 'AGENTS.md', 'a:b.md', randomUUID() + '.txt']) {
    assert.throws(() => classifyAndValidateArchivePath('codex-memory/' + path))
  }
  const preference = join(stage, 'codex-memory', f.workspace.id + '.md')
  await writeFile(preference, '字'.repeat(2001))
  await assert.rejects(verifyAndPrepareRestoredDir(stage), /2000 字/)
  await writeFile(preference, memory)
  await writeFile(join(stage, 'codex-memory', randomUUID() + '.md'), '孤立文件')
  await assert.rejects(verifyAndPrepareRestoredDir(stage), /无对应项目/)
})
