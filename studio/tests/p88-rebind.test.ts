import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentProblem, MissingDesktopThread } from '../server/agent/problem.js'
import { projectPath } from '../server/agent/project-routes.js'
import { prepareCodex } from '../server/commission/codex.js'
import { codexProfile } from '../server/commission/model.js'
import { Store } from '../server/commission/store.js'
import type { ProjectView } from '../shared/agent-provider.js'
import { account, library, memory, oldThread, selection } from './p88-fixture.js'

function pending(f: Awaited<ReturnType<typeof library>>) {
  const request = randomUUID()
  f.store.saveDraft(f.reading, '未确认的草稿')
  f.store.start(f.reading, request, '未确认的草稿')
  f.store.receipt(f.reading, request, 'unconfirmed-turn')
  return request
}

for (const scenario of ['新机器', '项目目录为空', '安装环境改变']) {
  test(scenario + '时只发送新输入，旧回执中断且历史、偏好和草稿可读', async t => {
    const f = await library(t)
    const request = pending(f)
    const root = join(f.root, 'new-projects')
    if (scenario === '项目目录为空') await mkdir(join(root, f.workspace.id), { recursive: true })
    if (scenario === '安装环境改变') Object.assign(f.provider, { environmentKey: 'new-environment' })
    const { saved } = await f.restore(root)
    const opened = await f.post(projectPath)
    assert.equal(opened.statusCode, 200, opened.body)
    assert.equal(opened.json<ProjectView>().workspace, f.workspace.id)
    const synced = await f.post(f.sessionPath + '/sync')
    assert.equal(synced.statusCode, 200, synced.body)
    const { current } = synced.json<ProjectView>()
    assert.equal(current.messages[1].text, '借舟楫者。')
    assert.match(current.warning!, /新开本机会话/)
    assert.equal(current.draft, '未确认的草稿')
    assert.equal(current.pending, false)
    assert.equal(saved.delivery(f.reading, request)?.state, 'interrupted')
    assert.equal(saved.session(f.workspace.id, f.reading).thread, null)
    assert.equal(saved.session(f.workspace.id, f.reading).anchor, null)
    assert.equal(await readFile(join(root, f.workspace.id, 'MEMORY.md'), 'utf8'), memory)
    assert.deepEqual(f.calls.reads, [])
    assert.deepEqual(f.calls.opens, [])
    const sent = await f.post(f.sessionPath + '/send', {
      revision: current.revision, requestId: randomUUID(), text: '另问一个问题', selection,
    })
    assert.equal(sent.statusCode, 200, sent.body)
    assert.match(sent.body, /"status":"completed"/)
    assert.deepEqual(f.calls.opens, [undefined])
    assert.deepEqual(f.calls.sent, ['另问一个问题'])
    assert.equal(saved.session(f.workspace.id, f.reading).thread, 'fresh-thread')
    assert.equal(saved.messages(f.reading).length, 4)
    const local = await f.app.inject({ url: projectPath + '/restored/' + f.reading })
    assert.equal(local.json().messages.length, 2)
    assert.doesNotMatch(local.body, /另问一个问题|fresh-thread|old-desktop-thread/)
  })
}

test('同机换账号保留备份可读副本，旧会话拒绝同步和发送，新账号独立建会话', async t => {
  const f = await library(t)
  const request = pending(f)
  const { saved } = await f.restore()
  f.provider.discover = async () => ({ state: 'ready', accountKey: 'alternate', version: 'test', models: [] })
  const opened = (await f.post(projectPath)).json<ProjectView>()
  assert.notEqual(opened.workspace, f.workspace.id)
  assert.deepEqual(opened.current.messages, [])
  assert.equal(saved.delivery(f.reading, request)?.state, 'interrupted')
  assert.equal(saved.session(f.workspace.id, f.reading).draft, '未确认的草稿')
  assert.equal(saved.session(f.workspace.id, f.reading).thread, null)
  assert.equal((await f.post(f.sessionPath + '/sync')).statusCode, 409)
  const payload = { requestId: randomUUID(), revision: 0, text: '当前账号的问题', selection }
  assert.equal((await f.post(f.sessionPath + '/send', payload)).statusCode, 409)
  const offline = await f.app.inject({ url: projectPath + '/restored/' + f.reading })
  assert.match(offline.body, /借舟楫者/)
  assert.doesNotMatch(offline.body, /old-desktop-thread|original-project|alternate/)
  const url = projectPath + '/' + opened.workspace + '/sessions/' + opened.current.id
  const sent = await f.post(url + '/send', payload)
  assert.equal(sent.statusCode, 200, sent.body)
  assert.deepEqual(f.calls.reads, [])
  assert.deepEqual(f.calls.opens, [undefined])
  assert.deepEqual(f.calls.sent, [payload.text])
  assert.equal((await f.app.inject({ url: projectPath + '/restored/' + opened.current.id })).statusCode, 404)
})

test('桌面暂时占用保留关联，确认线程已删除才中断回执并提示新开', async t => {
  const f = await library(t)
  const request = pending(f)
  let issue = new AgentProblem(409, '另一端正在使用此会话。')
  f.provider.readHistory = async () => { throw issue }
  const { saved } = await f.restore()
  const blocked = (await f.post(f.sessionPath + '/sync')).json<ProjectView>()
  assert.match(blocked.current.warning!, /另一端/)
  assert.equal(saved.session(f.workspace.id, f.reading).thread, oldThread)
  assert.equal(saved.delivery(f.reading, request)?.state, 'pending')
  issue = new MissingDesktopThread()
  const missing = (await f.post(f.sessionPath + '/sync')).json<ProjectView>()
  assert.match(missing.current.warning!, /新开本机会话/)
  assert.equal(missing.current.draft, '未确认的草稿')
  assert.equal(saved.session(f.workspace.id, f.reading).thread, null)
  assert.equal(saved.delivery(f.reading, request)?.state, 'interrupted')
  assert.deepEqual(f.calls.opens, [])
})

test('先恢复暂停的研究也能建立本机项目，核对原有模型与偏好，不启动对话', async t => {
  const f = await library(t)
  const root = join(f.root, 'moved')
  const source = new Store(f.db)
  const job = source.create('暂停的研究', '问学', 'deep', randomUUID(), [], undefined, selection)
  job.status = 'paused'
  job.work.workspace = f.workspace.id
  job.work.profile = codexProfile(job).hash
  source.save(job)
  const { target } = await f.restore(root)
  const provider = { ...f.provider, environmentKey: 'second-machine', async discover() {
    return { state: 'ready' as const, version: 'test', accountKey: account,
      models: [{ id: selection.model, label: 'Luna', efforts: ['low'], isDefault: true }] }
  } }
  const restored = new Store(target).get(job.id)
  const id = await prepareCodex(target, restored, { provider, root }, false, f.dataDir)
  assert.equal(id, f.workspace.id)
  assert.deepEqual(f.calls.binds, [undefined])
  assert.deepEqual(f.calls.opens, [])
  assert.equal(await readFile(join(root, id, 'MEMORY.md'), 'utf8'), memory)
})

test('线程无法核对时，直接发送先提示重新同步，确认前不发起新回合', async t => {
  const f = await library(t)
  const root = join(f.root, 'empty-projects')
  await mkdir(join(root, f.workspace.id), { recursive: true })
  const ephemeral = f.store.create(f.workspace.id, 'reading', 'learning', '临时回合')
  const pendingId = randomUUID()
  f.store.start(ephemeral, pendingId, '附带笔记的问题')
  f.store.saveDraft(ephemeral, '附带笔记的问题')
  const { saved } = await f.restore(root)
  assert.equal(saved.delivery(ephemeral, pendingId)?.state, 'interrupted')
  assert.equal(saved.session(f.workspace.id, ephemeral).draft, '附带笔记的问题')
  const body = { selection, text: '直接发送问题', revision: 1, requestId: randomUUID() }
  const blocked = await f.post(f.sessionPath + '/send', body)
  assert.equal(blocked.statusCode, 409)
  assert.match(blocked.body, /新开本机会话/)
  assert.deepEqual(f.calls.opens, [])
  assert.deepEqual(f.calls.reads, [])
  assert.equal(saved.session(f.workspace.id, f.reading).draft, body.text)
  const synced = (await f.post(f.sessionPath + '/sync')).json<ProjectView>()
  const sent = await f.post(f.sessionPath + '/send', { ...body, revision: synced.current.revision })
  assert.equal(sent.statusCode, 200, sent.body)
  assert.deepEqual(f.calls.opens, [undefined])
  assert.deepEqual(f.calls.sent, [body.text])
})
