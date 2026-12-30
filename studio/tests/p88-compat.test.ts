import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { threadHistory } from '../server/agent/history.js'
import { projectTools } from '../server/agent/mcp/tools.js'
import { planReadingTurn } from '../server/agent/reading-turn.js'
import { Store } from '../server/commission/store.js'
import { loadLegacy } from '../server/library/index.js'
import { sampleBundle } from '../server/sample.js'
import { diagnostics, registerSystem } from '../server/system/index.js'
import { defaultAgentPreferences } from '../shared/types.js'
import { library } from './p88-fixture.js'

test('旧 API 会话保留模型选择，旧委托和已发布正文可离线重开，隐藏旧书可恢复', async t => {
  const f = await library(t)
  const history = threadHistory(f.db)
  const selected = { profileId: 'previous', thinking: 'low' as const }
  const api = history.start('learning', undefined, { id: 'original', role: 'user', text: '如何借力？' }, selected)
  const tasks = new Store(f.db)
  const job = tasks.create('旧委托', '借力', 'light')
  const operation = randomUUID()
  tasks.recordCreation(job.id, operation)
  job.status = 'paused'
  tasks.save(job)
  f.db.prepare('INSERT INTO task_step VALUES (?,?,?)').run(job.id, 'old-step', '{"step":"read"}')
  const published = tasks.create('旧读本', '问学', 'deep')
  const book = sampleBundle()
  book.group.id = published.id
  book.group.sample = false
  published.outlineVersion = randomUUID()
  published.work.sourceFingerprint = tasks.fingerprint(published)
  tasks.publish(published, book)
  const legacy = sampleBundle()
  legacy.group.id = 'legacy'
  legacy.group.sample = false
  const raw = JSON.stringify([legacy])
  await writeFile(join(f.root, 'legacy.json'), raw)
  f.db.exec("INSERT INTO shelf_setting VALUES ('legacy',NULL,1)")
  const { target } = await f.restore()
  const reopened = threadHistory(target)
  assert.deepEqual(reopened.selection('learning', api.id), selected)
  assert.equal(reopened.list('learning')[0].messages[0].text, '如何借力？')
  reopened.start('learning', api.id, { id: 'next', role: 'user', text: '再举一例' }, selected)
  assert.equal(reopened.list('learning')[0].messages.length, 2)
  const restored = new Store(target)
  assert.equal(restored.get(job.id).status, 'paused')
  assert.equal(restored.created(operation)?.id, job.id)
  assert.equal(target.prepare('SELECT record FROM task_step WHERE job=?').get(job.id)?.record, '{"step":"read"}')
  assert.equal(target.prepare('SELECT COUNT(*) AS n FROM research_unit').get()?.n, 0)
  const originals = [...await loadLegacy(f.dataDir), sampleBundle()]
  const visible = restored.shelf(originals)
  assert.deepEqual(visible.map(item => item.group.id), [published.id, 'learning'])
  assert.deepEqual(visible[0].group.chapters, book.group.chapters)
  target.exec("UPDATE shelf_setting SET hidden=0 WHERE id='legacy'")
  assert.deepEqual(restored.shelf(originals).map(item => item.group.id), [published.id, 'legacy', 'learning'])
  assert.equal(await readFile(join(f.dataDir, 'legacy.json'), 'utf8'), raw)
  assert.equal(f.calls.discover, 0)
})

test('备份保留私密及回收站内容，临时笔记查阅、同步和诊断严格限制可见范围', async t => {
  const f = await library(t)
  const add = f.db.prepare(`INSERT INTO annotation(group_id,id,kind,body,private,created_at,updated_at,deleted_at)
    VALUES (?,?,'note',?,?,1,1,?)`)
  add.run('learning', 'public', '普通笔记', 0, null)
  add.run('learning', 'private', 'PRIVATE_TEXT', 1, null)
  add.run('learning', 'trash', 'TRASH_TEXT', 0, 2)
  add.run('another', 'foreign', 'FOREIGN_TEXT', 0, null)
  const { target, saved, library: current } = await f.restore()
  assert.equal(target.prepare('SELECT count(*) AS n FROM annotation').get()?.n, 4)
  const input = { db: target, bundle: f.bundle, saved: defaultAgentPreferences }
  const request = { question: '查阅我的笔记', intent: 'ask' as const, includeNotes: true }
  for (const id of ['private', 'trash', 'foreign']) {
    assert.throws(() => planReadingTurn({ ...input, request: { ...request, noteIds: [id] } }), /已失效/)
  }
  const plan = planReadingTurn({ ...input, request })
  assert.equal(plan.temporary, true)
  const access = projectTools({
    db: target, library: current, session: saved.session(f.workspace.id, f.reading),
    request: randomUUID(), save() { throw Error('unexpected write') },
  }, plan)
  const notes = await access.tools.find(item => item.name === 'search_notes')!.execute({}, AbortSignal.timeout(3000))
  assert.match(JSON.stringify(notes), /普通笔记/)
  registerSystem(f.app, false, diagnostics(f.root))
  const synced = await f.post(f.sessionPath + '/sync')
  const exported = await f.post('/api/system/diagnostics/export')
  assert.equal(exported.statusCode, 200)
  assert.equal(synced.statusCode, 200)
  assert.doesNotMatch(exported.body, /studio\.sqlite3|\.zmbak|MEMORY\.md|old-desktop-thread|普通笔记|借舟楫者/)
  assert.doesNotMatch(JSON.stringify([notes, access.instructions, synced.body, exported.body]), /PRIVATE_TEXT|TRASH_TEXT|FOREIGN_TEXT/)
})
