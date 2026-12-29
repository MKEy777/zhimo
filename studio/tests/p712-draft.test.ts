import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { registerCommissions } from '../server/commission/index.js'
import { upload } from '../server/commission/materials.js'
import { Store } from '../server/commission/store.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import type { Commission, CommissionAction } from '../shared/commission.js'

const root = '/api/commissions'
const fileBytes = Buffer.from('合成材料。用这段文字验证本机导入和草稿保存。')

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'zhimo-p712-draft-'))
  const sample = sampleBundle()
  async function start() {
    const app = Fastify()
    const db = new DatabaseSync(join(folder, 'studio.sqlite3'))
    const store = new Store(db)
    const reader = registerReader(app, db, [sample])
    app.addHook('onClose', async () => db.close())
    await app.register(registerCommissions, { store, reader, directory: folder })
    await app.ready()
    return { app, store }
  }
  let running = await start()
  t.after(async () => {
    await running.app.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  return {
    folder, sampleId: sample.group.id, app: () => running.app, store: () => running.store,
    async restart() { await running.app.close(); running = await start() },
    async create(payload: object) { return running.app.inject({ method: 'POST', url: root, payload }) },
    async upload(id: string, operationId: string, name = '合成稿.txt', replace?: string) {
      return running.app.inject({ method: 'POST', url: root + `/${id}/books` + (replace ? `?replace=${replace}` : ''), payload: fileBytes,
        headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), 'x-zhimo-operation': operationId } })
    },
    async action(job: Commission, command: CommissionAction, operationId = randomUUID()) {
      return running.app.inject({ method: 'POST', url: root + `/${job.id}/actions`, payload: { ...command, operationId, revision: job.revision } })
    },
    async inspect(id: string) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const item = running.store.get(id)
        if (item.status !== 'preparing') return item
        await delay(25)
      }
      assert.fail('本机体检未在测试时间内结束')
    },
  }
}

test('创建和上传回执跨并发及重启复用，同一内容的新上传仍进入重复稿体检', async t => {
  const run = await fixture(t)
  assert.equal((await run.create({ operationId: 'invalid' })).statusCode, 422)
  const operationId = randomUUID()
  const payload = { operationId, fromGroupId: run.sampleId }
  const copies = await Promise.all([run.create(payload), run.create(payload)])
  assert.deepEqual(copies.map(response => response.statusCode), [200, 200])
  const [first, second] = copies.map(response => response.json<Commission>())
  assert.equal(first.id, second.id)
  assert.deepEqual(first.materials.map(book => book.id), second.materials.map(book => book.id))
  assert.deepEqual(await readdir(join(run.folder, 'materials')), [first.id])
  const blankInput = { operationId: randomUUID(), title: '合成稿研究' }
  const draft = (await run.create(blankInput)).json<Commission>()
  assert.equal((await run.upload(draft.id, 'invalid')).statusCode, 422)
  const uploadId = randomUUID()
  const uploaded = await Promise.all([run.upload(draft.id, uploadId), run.upload(draft.id, uploadId)])
  assert.deepEqual(uploaded.map(response => response.statusCode), [200, 200])
  const original = (await run.inspect(draft.id)).materials[0]

  const abandoned = `.upload-${randomUUID()}.partial`
  const materials = join(run.folder, 'materials')
  const uncommitted = randomUUID()
  await writeFile(join(materials, abandoned), '未完成的合成上传')
  await writeFile(join(materials, `.upload-${draft.id}_${uncommitted}.pending`), '')
  await writeFile(join(materials, draft.id, uncommitted), '文件已移动但写入尚未提交')
  await writeFile(join(materials, `.upload-${draft.id}_${original.id}.pending`), '')
  await run.restart()
  assert.equal((await readdir(materials)).some(path => path.startsWith('.upload-')), false)
  assert.deepEqual(await readdir(join(materials, draft.id)), [original.id])
  assert.equal((await run.create(payload)).json<Commission>().id, first.id)
  assert.equal((await run.create(blankInput)).json<Commission>().id, draft.id)
  assert.deepEqual((await run.upload(draft.id, uploadId)).json<Commission>().materials.map(book => book.id), [original.id])
  assert.equal((await run.upload(draft.id, randomUUID(), '另一份合成稿.txt')).statusCode, 200)
  const duplicated = await run.inspect(draft.id)
  assert.equal(duplicated.materials.length, 2)
  assert.equal(duplicated.materials[1].issues[0].kind, 'duplicate')

  const replace = randomUUID()
  const replacements = await Promise.all([run.upload(draft.id, replace, '替代稿.txt', original.id),
    run.upload(draft.id, replace, '替代稿.txt', original.id)])
  assert.deepEqual(replacements.map(response => response.statusCode), [200, 200])
  assert.equal((await run.inspect(draft.id)).materials.filter(book => book.name === '替代稿.txt').length, 1)
  const current = run.store().get(draft.id)
  assert.equal((await run.action(current, { action: 'discard' })).statusCode, 200)
  assert.equal((await run.app().inject(root + '/' + draft.id)).statusCode, 404)
  assert.equal((await run.create(blankInput)).statusCode, 404)
  assert.deepEqual(await readdir(join(run.folder, 'materials')), [first.id])
})

test('中断上传可用原操作重试，体检推进期间保存草稿并保护另一页的输入', async t => {
  const run = await fixture(t)
  const initial = (await run.create({ title: '初始稿' })).json<Commission>()
  const operationId = randomUUID()
  const broken = Readable.from((async function* () {
    yield fileBytes
    throw new Error('测试上传中断')
  })())
  await assert.rejects(upload(run.store(), run.folder, initial.id, '试验.txt', broken, undefined, operationId), /测试上传中断/)
  assert.deepEqual(await readdir(join(run.folder, 'materials')), [])
  assert.equal(run.store().get(initial.id).materials.length, 0)

  // Import through the shared upload implementation and delay waking the inspection worker until restart.
  const preparing = await upload(run.store(), run.folder, initial.id, '试验.txt', Readable.from([fileBytes]), undefined, operationId)
  assert.equal(preparing.status, 'preparing')
  const update = { action: 'updateDraft', title: '体检期间填写', question: '怎样核对证据？', mode: 'deep',
    selection: { profileId: 'offline-fixture', thinking: 'high' } } as const
  const saveId = randomUUID()
  const writes = await Promise.all([run.action(initial, update, saveId), run.action(initial, update, saveId)])
  assert.deepEqual(writes.map(response => response.statusCode), [200, 200])
  assert.equal(writes[0].json<Commission>().revision, writes[1].json<Commission>().revision)
  assert.equal((await run.action(initial, { ...update, title: '旧页试图覆盖' })).statusCode, 409)
  const saved = run.store().get(initial.id)
  assert.equal(saved.work.taskId, preparing.work.taskId)
  assert.equal(saved.status, 'preparing')
  assert.equal(saved.stage, 'inspect')
  assert.equal(saved.usage, 0)
  assert.equal(saved.outline, undefined)

  await run.restart()
  const ready = await run.inspect(initial.id)
  assert.equal(ready.status, 'draft')
  assert.equal(ready.title, update.title)
  assert.equal(ready.question, update.question)
  assert.equal(ready.mode, update.mode)
  assert.deepEqual(ready.selection, update.selection)
  assert.equal(ready.work.taskId, preparing.work.taskId)
  assert.ok(ready.revision > saved.revision)
  assert.equal((await run.action(initial, update, saveId)).statusCode, 200)
  assert.equal((await run.action(saved, { ...update, question: '第二次修改' })).statusCode, 200)
  assert.equal((await run.action(initial, update, saveId)).statusCode, 409)
  assert.equal(run.store().get(initial.id).question, '第二次修改')

  const abandoned = (await run.create({})).json<Commission>()
  const inProgress = await upload(run.store(), run.folder, abandoned.id, '待查.txt', Readable.from([fileBytes]))
  assert.equal(inProgress.status, 'preparing')
  assert.equal((await run.action(inProgress, { action: 'discard' })).statusCode, 200)
  assert.equal((await run.app().inject(root + '/' + abandoned.id)).statusCode, 404)
  assert.deepEqual(await readdir(join(run.folder, 'materials')), [initial.id])
})
