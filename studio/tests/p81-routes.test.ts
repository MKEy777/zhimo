import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { codexTrialModel } from '../shared/agent-provider.js'
import { registerCodex } from '../server/agent/provider-routes.js'
import type { AgentProvider } from '../server/agent/provider.js'

const url = '/api/agent/codex'
const selection = { model: codexTrialModel, effort: 'low' }

test('本机检测仅报告状态和可用模型，选择按资料库保存，拒绝无效等级及原生参数', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  let opens = 0
  let discoveries = 0
  const provider: AgentProvider = {
    id: 'codex',
    async discover() {
      discoveries++
      return { state: 'ready', version: '0.180.0', accountKey: 'private', models: [
        { id: codexTrialModel, label: 'Luna', efforts: ['low'], defaultEffort: 'low', isDefault: true },
      ] }
    },
    async open() { opens++; throw Error('private') },
  }
  registerCodex(app, db, provider)
  t.after(async () => { await app.close(); db.close() })
  const put = (payload: object) => app.inject({ method: 'PUT', url, payload })
  assert.deepEqual((await put(selection)).json(), selection)
  assert.deepEqual((await app.inject(url + '/selection')).json(), { saved: selection })
  assert.equal(discoveries, 1)
  assert.equal((await put({ ...selection, effort: 'unsupported' })).statusCode, 422)
  assert.equal((await put({ ...selection, model: 'missing' })).statusCode, 409)
  assert.equal((await put({ ...selection, cwd: '.' })).statusCode, 422)
  const settings = await app.inject(url)
  assert.deepEqual(settings.json().saved, selection)
  assert.doesNotMatch(settings.body, /private|accountKey/)
  const payload = { requestId: randomUUID(), question: '试读', selection }
  const trial = (data: object) => app.inject({ method: 'POST', url: url + '/trial', payload: data })
  assert.equal((await trial({ ...payload, selection: { model: 'other' } })).statusCode, 422)
  assert.equal((await trial({ ...payload, threadId: 'native' })).statusCode, 422)
  assert.equal((await trial({ ...payload, gateway: {} })).statusCode, 422)
  assert.equal(opens, 0)
  const failed = await trial(payload)
  assert.equal(failed.statusCode, 502)
  assert.doesNotMatch(failed.body, /private/)
})

test('试读请求仅发送一次，旧控制请求不会干扰新的回合', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const id = randomUUID()
  let opens = 0
  let released!: () => void
  const waiting = new Promise<void>(resolve => { released = resolve })
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  registerCodex(app, db, {
    id: 'codex',
    async discover() { return { state: 'missing' } },
    async open(options) {
      opens++
      assert.equal(options.project, undefined)
      assert.equal(options.gateway, undefined)
      return {
        threadId: 'native',
        activeTurnId: 'active',
        async send(input, emit) {
          assert.equal(input.clientMessageId, id)
          emit({ type: 'start', selection })
          started()
          await waiting
          emit({ type: 'done', status: 'interrupted' })
        },
        async steer() { throw Error() },
        async interrupt() { released() },
        async close() {},
      }
    },
  })
  t.after(async () => { released(); await app.close(); db.close() })
  const send = (requestId: string) => app.inject({ method: 'POST', url: url + '/trial',
    payload: { requestId, selection, question: '试读' } })
  const stop = (requestId: string) => app.inject({ method: 'POST', url: url + '/trial/' + requestId,
    payload: { action: 'interrupt' } })
  const pending = send(id).then(response => response)
  await ready
  assert.equal((await stop(randomUUID())).statusCode, 409)
  assert.equal((await send(randomUUID())).statusCode, 409)
  assert.equal((await stop(id)).statusCode, 200)
  const response = await pending
  assert.match(response.body, /interrupted/)
  assert.doesNotMatch(response.body, /native|active/)
  assert.equal((await send(id)).statusCode, 409)
  assert.equal(opens, 1)
})
