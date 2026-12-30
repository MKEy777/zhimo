import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { sampleBundle } from '../../server/sample.ts'
import { liveProbe } from './live.mjs'

const model = 'gpt-6-luna'
const sampleServer = 'zhimo_p80'
const toolNames = ['find_source', 'get_group_map']

function readingItems() {
  const { group } = sampleBundle()
  const call = (tool, args, data) => ({
    type: 'mcpToolCall', status: 'completed', server: sampleServer, tool, arguments: args,
    result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
  })
  const concepts = group.concepts.map(({ bookId, citations }) => ({
    bookId, references: citations.map(citationId => ({ citationId })),
  }))
  const ids = ['help', 'ask']
  return [
    call('get_group_map', {}, { concepts }),
    ...ids.map(citationId => call('find_source', { citationId }, [{ ...group.citations[citationId], citationId }])),
    { type: 'agentMessage', text: ids.map(id => id + ' ' + group.citations[id].quote).join('\n') },
  ]
}

test('只用 6 Luna，跨进程恢复校验账号、原线程和消息，重复命令不重发', async t => {
  const root = await mkdtemp(join(tmpdir(), 'zhimo-handoff-'))
  t.after(async () => {
    assert.equal(dirname(root), resolve(tmpdir()))
    assert.ok(basename(root).startsWith('zhimo-handoff-'))
    await rm(root, { recursive: true, force: true })
  })
  const settings = { model, cwd: join(root, 'workspace') }
  const account = { userId: 'test-account' }
  const current = { skills: { include_instructions: false }, chatgpt_base_url: 'https://chatgpt.com/backend-api/' }
  const project = { id: 'project', name: '知墨 P8.0', roots: [{ path: settings.cwd }] }
  const thread = { id: 'thread', projectId: project.id, ephemeral: false, ...settings }
  const turns = []
  let available = false
  let activeModel = 'unexpected'

  function run(mode) {
    // Each invocation has a fresh event stream. Only the saved history survives.
    const events = new EventEmitter()
    async function request(method, params) {
      if (method === 'project/create' || method === 'project/read') return { project }
      if (method === 'project/list') return { data: [project] }
      if (method === 'model/list') return { data: available ? [{ model }] : [] }
      if (method === 'thread/start' || method === 'thread/resume') {
        assert.equal(params.model, model)
        if (method === 'thread/start') assert.equal(params.projectId, project.id)
        else assert.equal(params.threadId, thread.id)
        return {
          thread, ...settings, model: activeModel, modelProvider: 'openai',
          approvalPolicy: 'never', sandbox: { type: 'readOnly' },
        }
      }
      if (method === 'mcpServerStatus/list') {
        const server = { name: sampleServer, runtimeStatus: 'connected', tools: { find_source: {}, get_group_map: {} } }
        return { data: mode === 'desktop' ? [] : [server] }
      }
      if (method === 'thread/read') return { thread }
      if (method === 'thread/list') return { data: [thread] }
      if (method === 'thread/turns/list') return { data: structuredClone(turns) }
      if (method === 'thread/name/set') {
        thread.name = params.name
        return {}
      }
      assert.equal(method, 'turn/start')
      assert.equal(params.model, model)
      assert.equal(params.threadId, thread.id)
      const items = [{ type: 'userMessage', clientId: params.clientUserMessageId, content: params.input }]
      if (mode === 'live') items.push(...readingItems())
      else items.push({ type: 'agentMessage', text: 'help, ask' })
      const turn = { id: String(turns.length), status: 'completed', items }
      turns.push(turn)
      events.emit('notification', 'turn/completed', { threadId: thread.id, turn })
      return { turn }
    }
    return liveProbe({ mode, rpc: { events, request }, account, current, settings, sampleServer, toolNames })
  }

  await assert.rejects(run('live'), /6 Luna/)
  available = true
  await assert.rejects(run('live'), /模型或权限/)
  assert.equal(turns.length, 0)
  activeModel = model
  assert.equal((await run('live')).turns, 1)
  await assert.rejects(run('retry'), /没有可重试/)
  assert.equal((await run('live')).turns, 1)
  assert.equal((await run('desktop')).followUp, 'desktop-runtime')
  assert.equal((await run('desktop')).turns, 2)
  assert.equal((await run('resume')).studioResumed, true)
  account.userId = 'different-account'
  await assert.rejects(run('resume'), /账号已变化/)
  assert.equal(turns.length, 2)
})
