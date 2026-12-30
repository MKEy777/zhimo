import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { codexTrialModel, type ProjectEvent, type ProjectView } from '../../shared/agent-provider.js'
import { createCodexProvider, validateSelection } from '../../server/agent/codex/index.js'
import { findCodex } from '../../server/agent/codex/discovery.js'
import { connect } from '../../server/agent/codex/transport.js'
import { registerCodex } from '../../server/agent/provider-routes.js'

const path = '/api/agent/codex/project'
const selection = { model: codexTrialModel, effort: 'low' }

function events(body: string) {
  return body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)) as ProjectEvent)
}

async function main() {
  const exe = process.argv[2]
  assert.ok(exe && /[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(exe),
    '请传入 Windows 桌面包内官方 codex.exe 的绝对路径。')
  const studio = createCodexProvider()
  const desktop = createCodexProvider({ find: () => findCodex(exe), connect })
  validateSelection(await studio.discover(), selection)
  validateSelection(await desktop.discover(), selection)
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'zhimo-p82-live-'))
  let db: DatabaseSync | undefined
  let app: ReturnType<typeof Fastify> | undefined

  function start() {
    db = new DatabaseSync(join(root, 'isolated.sqlite'))
    app = Fastify()
    registerCodex(app, db, studio, { root: join(root, 'projects') })
    return { db, app }
  }
  async function stop() {
    await app?.close()
    db?.close()
    app = undefined
    db = undefined
  }
  try {
    const host = start()
    const first = await host.app.inject({ method: 'POST', url: path, payload: {} })
    assert.equal(first.statusCode, 200, first.body)
    const initial = first.json<ProjectView>()
    assert.equal(initial.mode, 'native')
    const url = path + '/' + initial.workspace + '/sessions/' + initial.current.id
    const text = '请用一句话说明「善假于物」可以如何用于自学。'
    const submitted = { requestId: randomUUID(), selection, text, revision: initial.current.revision }
    const result = await host.app.inject({ method: 'POST', url: url + '/send', payload: submitted })
    assert.equal(result.statusCode, 200, result.body)
    const response = events(result.body)
    assert.deepEqual(response.at(-1), { type: 'done', status: 'completed' }, JSON.stringify(response.at(-1)))
    console.log('Studio 已完成首轮并同步入库。')
    const project = host.db.prepare('SELECT project, account FROM agent_project WHERE id = ?').get(initial.workspace)!
    const thread = host.db.prepare('SELECT thread, revision FROM agent_project_session WHERE id = ?').get(initial.current.id)!
    const connection = await desktop.open({
      project: { id: String(project.project), accountKey: String(project.account),
        directory: await realpath(join(root, 'projects', initial.workspace)) },
      threadId: String(thread.thread), selection, instructions: '用简洁中文回答用户的读书问题。',
    })
    const draft = { ...submitted, requestId: randomUUID(), text: '把我的草稿保留到下次。', revision: Number(thread.revision) }
    const handoff = '用一句话补充「善假于物」和请教老师的联系。'
    try {
      const blocked = await host.app.inject({ method: 'POST', url: url + '/send', payload: draft })
      assert.equal(blocked.statusCode, 409, blocked.body)
      assert.match(blocked.json().error, /另一端/)
      let completed = false
      await connection.send({ clientMessageId: randomUUID(), text: handoff }, event => {
        if (event.type === 'done') completed = event.status === 'completed'
      }, AbortSignal.timeout(120000))
      assert.ok(completed)
      console.log('桌面包已接续同一会话，Studio 写入冲突保留了草稿。')
    } finally { await connection.close() }
    await stop()

    const restarted = start()
    const reloaded = await restarted.app.inject({ method: 'POST', url: url + '/sync', payload: {} })
    assert.equal(reloaded.statusCode, 200, reloaded.body)
    const after = reloaded.json<ProjectView>().current
    assert.equal(after.warning, undefined)
    assert.equal(after.pending, false)
    assert.equal(after.draft, draft.text)
    assert.deepEqual(after.messages.filter(entry => entry.role === 'user').map(entry => entry.text), [text, handoff])
    const count = restarted.db.prepare('SELECT count(*) AS n FROM agent_project_turn').get()!.n
    const repeated = await restarted.app.inject({ method: 'POST', url: url + '/sync', payload: {} })
    assert.equal(repeated.json<ProjectView>().current.revision, after.revision)
    assert.equal(count, 2)
    console.log('Studio 重启后按原项目和会话读回两个回合，草稿保留，同步无重复。模型为 ' + selection.model)
  } finally {
    await stop()
    assert.ok(dirname(root) === base && basename(root).startsWith('zhimo-p82-live-'))
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'P8.2 实测失败。')
  process.exitCode = 1
})
