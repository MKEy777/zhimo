import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { registerAgent } from '../server/agent/index.js'
import type { AgentEvent, AgentRequest, ReadingBundle, Thread } from '../shared/types.js'

const question = '请用原文解释这个概念。'
const passage = { chapterId: 'chapter', blockId: 'opening', from: 4, to: 9, text: '选中的文字' }
const ask: AgentRequest = { intent: 'ask', question, passage }
const rewrite: AgentRequest = { intent: 'rewrite', question: '改得更通俗一些', passage }
const model = 'mock-model'

function fixture(id: string, word: string): ReadingBundle {
  const quote = `${word}的原始证据。`
  return {
    group: {
      id, title: `${word}读本`, description: '', sample: true,
      books: [{ id: 'bk', title: `${word}的书`, author: '测试作者' }],
      concepts: [{ id: 'idea', title: `${word}概念`, aliases: [word], bookId: 'bk', definition: `${word}定义。`,
        citations: ['ref'], links: [] }],
      citations: {
        ref: { id: 'ref', bookId: 'bk', label: '测试原文', quote, sourceId: 'source', block: 0, offset: 2 },
        invalid: { id: 'invalid', bookId: 'bk', label: '错误位置', quote, sourceId: 'source', block: 0, offset: 1 },
      },
      chapters: [{ id: 'chapter', title: '章', blocks: [
        { kind: 'p', id: 'opening', text: '起点🙂选中的文字。结尾。', terms: [], citations: [] },
        { kind: 'p', id: `${word}-block`, text: `${word}读本文字。`, terms: [], citations: ['ref', 'invalid'] },
      ] }],
    },
    sources: [{ id: 'source', bookId: 'bk', title: `${word}原典`, blocks: [{ text: `前引${quote}` }] }],
  }
}

async function studio(t: TestContext, dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath)
  const bundles = [fixture('alpha', '甲组'), fixture('beta', '乙组')]
  const app = Fastify()
  app.addHook('onClose', async () => db.close())
  await registerAgent(app, { db, dataDir: dirname(dbPath), getBundle: id => bundles.find(bundle => bundle.group.id === id) })
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  let closing: Promise<void> | undefined
  const close = () => closing ??= app.close()
  t.after(close)
  const put = (baseUrl: string, patch: { key?: string; removeKey?: boolean; model?: string } = {}) =>
    app.inject({ method: 'PUT', url: '/api/model', payload: { baseUrl, model, ...patch } })
  const testModel = (baseUrl: string, patch: { key?: string; removeKey?: boolean } = {}) =>
    app.inject({ method: 'POST', url: '/api/model/test', payload: { baseUrl, model, ...patch } })
  const inject = (payload: AgentRequest, group = 'alpha') =>
    app.inject({ method: 'POST', url: `/api/groups/${group}/agent`, payload })
  const history = async (group = 'alpha') => (await app.inject(`/api/groups/${group}/threads`)).json<Thread[]>()
  const open = (payload: AgentRequest, signal?: AbortSignal) => fetch(`${base}/api/groups/alpha/agent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
  })
  return { app, db, bundles, close, put, testModel, inject, history, open }
}

type WireMessage = { role: string; content?: string | { type: string; text?: string }[]; tool_call_id?: string }
type Wire = { model: string; stream: boolean; reasoning_effort?: string; max_tokens?: number;
  messages: WireMessage[]; tools?: { function: { name: string } }[] }
const wireText = (message?: WireMessage) => typeof message?.content === 'string' ? message.content
  : message?.content?.map(part => part.text || '').join('') || ''
type Hit = { req: IncomingMessage; body: Wire }

async function provider(t: TestContext, respond: (hit: Hit, response: ServerResponse, count: number) => void | Promise<void>) {
  const hits: Hit[] = []
  const failures: unknown[] = []
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const hit = { req: request, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Wire }
      hits.push(hit)
      await respond(hit, response, hits.length)
    })().catch(error => {
      failures.push(error)
      if (!response.headersSent) response.writeHead(500).end()
      else response.destroy()
    })
  })
  const baseUrl = await new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    assert(address && typeof address !== 'string')
    resolve(`http://127.0.0.1:${address.port}/v1`)
  }))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
    assert.deepEqual(failures, [])
  })
  return { baseUrl, hits }
}

function chunk(res: ServerResponse, delta: object, finishReason: string | null = null) {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const frame = { id: 'completion', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }] }
  res.write(`data: ${JSON.stringify(frame)}\n\n`)
}

function finish(res: ServerResponse, reason = 'stop', input = 12) {
  chunk(res, {}, reason)
  res.write(`data: {"choices":[],"usage":{"prompt_tokens":${input},"completion_tokens":4,"total_tokens":${input + 4}}}\n\n`)
  res.end('data: [DONE]\n\n')
}

function events(text: string): AgentEvent[] {
  return text.split('\n\n').filter(frame => frame.startsWith('data: ')).map(frame => JSON.parse(frame.slice(6)))
}

function terminal(frames: AgentEvent[]) {
  const frame = frames.at(-1)
  assert(frame?.type === 'done', JSON.stringify(frames))
  return frame.message
}

function dbFile() {
  const root = fileURLToPath(new URL('../.runtime/agent/', import.meta.url))
  mkdirSync(root, { recursive: true })
  const folder = mkdtempSync(join(root, 'test-'))
  const path = join(folder, 'agent.sqlite3')
  return { path, remove: () => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true })
    rmdirSync(folder)
  } }
}

test('同一服务的两个模型共享密钥，独立选择默认模型和上下文，地址变更后凭据隔离', { skip: process.platform !== 'win32' }, async t => {
  const server = await studio(t)
  const key = randomUUID()
  const mock = await provider(t, ({ req }, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    chunk(res, { role: 'assistant', content: '收到。' })
    finish(res)
  })
  const options = { contextWindow: 16000, maxTokens: 2048, levels: {}, defaultThinking: 'off', supportsImages: false }
  const extra = { ...options, model: 'second', contextWindow: 64000 }
  const config = { ...options, name: 'one', model: 'first', baseUrl: mock.baseUrl, makeDefault: true, defaultIndex: 1 }
  const put = (payload: object) => server.app.inject({ method: 'PUT', url: '/api/models', payload })
  const saved = await put({ ...config, key, extraModels: [extra] })
  assert.equal(saved.statusCode, 200)
  assert.ok(!saved.body.includes(key))
  const [first, second] = saved.json().profiles
  assert.equal(second.serviceId, first.id)
  assert.equal(saved.json().defaultId, second.id)
  assert.equal(second.contextWindow, 64000)
  assert.equal(second.hasKey, true)
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM agent_credential').get()?.n, 1)
  terminal(events((await server.inject(ask)).body))
  terminal(events((await server.inject({ ...ask, selection: { profileId: first.id, thinking: 'off' } })).body))
  assert.deepEqual(mock.hits.map(hit => hit.body.model), ['second', 'first'])
  assert.equal((await put({ ...config, id: first.id, extraModels: [{ ...extra, model: 'first' }] })).statusCode, 422)
  assert.equal((await put({ ...config, id: first.id, extraModels: [{ ...extra, id: randomUUID() }] })).statusCode, 409)
  const changed = await put({ ...config, id: first.id, baseUrl: mock.baseUrl + '/other' })
  assert.equal(changed.json().profiles[1].id, second.id)
  assert.equal(changed.json().profiles[1].hasKey, false)
})

test('configuration and empty selections are validated without a model call', async t => {
  const app = await studio(t)
  const request = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected provider call') })
  assert.deepEqual((await app.app.inject('/api/model')).json(), { baseUrl: '', model: '', hasKey: false })
  assert.equal((await app.inject(ask)).statusCode, 409)
  assert.deepEqual(await app.history(), [])
  assert.equal((await app.inject({ ...ask, question: '  ' })).statusCode, 422)
  assert.equal((await app.inject({ ...rewrite, passage: undefined })).statusCode, 422)
  assert.equal((await app.inject({ ...ask, passage: { ...passage, text: '伪造的选区' } })).statusCode, 409)
  // The slice is the right UTF-16 code unit but would split an emoji.
  assert.equal((await app.inject({ ...ask, passage: { ...passage, from: 3, to: 4, text: '\uDE42' } })).statusCode, 409)
  assert.equal((await app.inject({ ...ask, chapterId: 'other' })).statusCode, 422)
  assert.equal((await app.inject(ask, 'missing')).statusCode, 404)
  for (const url of ['http://example.invalid/v1', 'file:///tmp', 'http://127.0.0.1:0', 'http://127.0.0.1.example.invalid',
    'http://localhost@127.0.0.1/v1', 'http://127.0.0.1/v1?key=wrong', 'http://127.0.0.1/v1#fragment', 'https:\\example.invalid']) {
    assert.equal((await app.put(url)).statusCode, 422, url)
  }
  const remote = 'https://example.invalid/gateway/v1/chat/completions'
  assert.equal((await app.put(remote)).statusCode, 200)
  assert.equal((await app.testModel(remote)).statusCode, 409)
  assert.equal((await app.inject(ask)).statusCode, 409)
  assert.equal(request.mock.callCount(), 0)
})

test('Agent 可提议研究本组原著，普通选区和关闭查阅时不提供委托工具', async t => {
  const proposed = { mode: 'deep', question: '两部书各自怎样解释学习？' }
  const mock = await provider(t, ({ body }, res, count) => {
    const canPropose = Boolean(body.tools?.some(tool => tool.function.name === 'propose_research'))
    assert.equal(canPropose, count <= 2)
    if (count === 1) {
      chunk(res, { role: 'assistant', tool_calls: [{
        index: 0, id: 'proposal', type: 'function', function: { name: 'propose_research', arguments: JSON.stringify(proposed) },
      }] })
      finish(res, 'tool_calls')
      return
    }
    if (count === 2) assert.match(wireText(body.messages.at(-1)), /提案/)
    chunk(res, { role: 'assistant', content: count === 2 ? '可以先看研究计划。' : '回答用户的问题。' })
    finish(res)
  })
  const app = await studio(t)
  await app.put(mock.baseUrl)
  const result = await app.inject({ intent: 'ask', research: true, question: '用当前书组做一部系统读本。' })
  assert.deepEqual(terminal(events(result.body)).research, proposed)
  assert.deepEqual((await app.history())[0].messages.at(-1)?.research, proposed)
  assert.equal(terminal(events((await app.inject({ ...ask, research: true })).body)).research, undefined)
  const limited = { lookup: false, includePreferences: true, includeHistory: false }
  const restricted = await app.inject({ intent: 'ask', research: true, question, context: limited })
  assert.equal(terminal(events(restricted.body)).research, undefined)
  assert.deepEqual(await app.history('beta'), [])
})

test('real Pi SSE executes scoped tools and citation anchors, then reopens isolated SQLite threads', async t => {
  const observed = new AbortController()
  const calls = [
    { name: 'find_concept', args: { query: '甲组' } },
    { name: 'find_source', args: { query: 'ref' } },
    { name: 'search_reader', args: { query: '读本文字' } },
    { name: 'read_paragraph', args: { chapterId: 'chapter', blockId: '甲组-block' } },
    { name: 'read_paragraph', args: { chapterId: 'chapter', blockId: '乙组-block' } },
    { name: 'shell', args: { command: 'read-private-data' } },
  ]
  const mock = await provider(t, async ({ body, req }, res, count) => {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(body.model, model)
    assert.equal(body.stream, true)
    if (count === 1) {
      assert.deepEqual(body.tools?.map(tool => tool.function.name), ['find_concept', 'find_source', 'search_reader', 'read_paragraph'])
      assert(wireText(body.messages.at(-1)).includes(passage.text))
      assert(!JSON.stringify(body.messages).includes('乙组'))
      chunk(res, { role: 'assistant', tool_calls: calls.map(({ name, args }, index) => ({
        index, id: `call_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) })
      finish(res, 'tool_calls')
      return
    }
    if (count === 2) {
      const tools = body.messages.filter(message => message.role === 'tool')
      assert.equal(tools.length, calls.length)
      assert(wireText(tools[0]).includes('甲组定义'))
      assert(wireText(tools[1]).includes('甲组的原始证据。'))
      assert(wireText(tools[2]).includes('甲组读本文字'))
      assert(wireText(tools[3]).includes('甲组读本文字'))
      assert(!tools.some(tool => wireText(tool).includes('乙组') || wireText(tool).includes('invalid')))
      assert.equal(wireText(tools[4]), '[]')
      assert(wireText(tools[5]).includes('此工具未开放'))
      chunk(res, { role: 'assistant', content: '这是第一小节。[[ci' })
      await Promise.race([once(observed.signal, 'abort'), once(res, 'close')])
      if (res.destroyed) return
      chunk(res, { content: 'te:ref]] 继续说明。[[cite:invalid]][[cite:fake]]' })
    } else {
      assert(body.messages.some(message => message.role === 'assistant' && wireText(message).includes('第一小节')))
      chunk(res, { role: 'assistant', content: '这是重启后继续的回答。' })
    }
    finish(res)
  })
  const file = dbFile()
  const first = await studio(t, file.path)
  const fullUrl = mock.baseUrl.replace('127.0.0.1', 'localhost') + '/chat/completions/'
  assert.equal((await first.put(fullUrl)).statusCode, 200)
  const response = await first.open(ask, AbortSignal.timeout(5000))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let body = ''
  while (!body.includes('这是第一小节。')) {
    const part = await reader.read()
    assert(!part.done)
    body += decoder.decode(part.value, { stream: true })
  }
  assert(!body.includes('"type":"done"'))
  observed.abort()
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    body += decoder.decode(part.value, { stream: true })
  }
  const frames = events(body + decoder.decode())
  const message = terminal(frames)
  assert.deepEqual(message.citations, ['ref'])
  assert.equal(message.text, '这是第一小节。 继续说明。')
  assert.equal(message.usage, 32)
  assert.equal(frames.filter(frame => frame.type === 'step').length, 5)
  assert(!body.includes('[[cite:'))
  const [thread] = await first.history()
  assert.deepEqual(thread.messages[0].passage, passage)
  assert.deepEqual(thread.messages[1], message)
  assert.deepEqual(await first.history('beta'), [])
  assert.equal((await first.inject({ ...ask, threadId: thread.id }, 'beta')).statusCode, 404)
  assert.equal(mock.hits.length, 2)
  await first.close()
  const restarted = await studio(t, file.path)
  try {
    assert.deepEqual(await restarted.history(), [thread])
    const followup = await restarted.inject({ ...ask, question: '继续说说。', threadId: thread.id })
    assert.equal(terminal(events(followup.body)).text, '这是重启后继续的回答。')
    assert.equal((await restarted.history())[0].messages.length, 4)
    assert.deepEqual(await restarted.history('beta'), [])
  } finally {
    await restarted.close()
    file.remove()
  }
})

test('Windows DPAPI settings preserve only endpoint-bound credentials and never echo the key', { skip: process.platform !== 'win32' }, async t => {
  const key = `stub-${randomUUID()}`
  const mock = await provider(t, ({ req, body }, res, count) => {
    if (count <= 2) assert.equal(req.headers.authorization, `Bearer ${key}`)
    else assert.equal(req.headers.authorization, undefined)
    if (count === 1 || count >= 3) {
      assert.equal(body.messages.length, 1)
      assert.match(wireText(body.messages[0]), /连接测试/)
      assert(!body.tools)
      chunk(res, { role: 'assistant', content: '好。' })
    } else {
      chunk(res, { role: 'assistant', content: `服务商误回显了 ${key.slice(0, 12)}` })
      chunk(res, { content: key.slice(12) })
    }
    finish(res)
  })
  const file = dbFile()
  const first = await studio(t, file.path)
  const tested = await first.testModel(mock.baseUrl, { key })
  assert.equal(tested.statusCode, 200, tested.body)
  assert.deepEqual(tested.json(), { ok: true })
  assert.equal((await first.app.inject('/api/model')).json().hasKey, false)
  const saved = await first.put(mock.baseUrl, { key })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json(), { baseUrl: mock.baseUrl, model, hasKey: true })
  assert(!saved.body.includes(key))
  const blob = first.db.prepare('SELECT ciphertext FROM agent_credential').get()?.ciphertext
  assert(blob instanceof Uint8Array)
  assert(!Buffer.from(blob).includes(Buffer.from(key)))
  assert.equal((await first.put(`${mock.baseUrl}/chat/completions`, { model: 'renamed' })).json().hasKey, true)
  assert.equal((await first.put(`${mock.baseUrl}/other`, { model: 'renamed' })).json().hasKey, false)
  assert.equal((await first.put(mock.baseUrl)).json().hasKey, true)
  await first.close()
  const reopened = await studio(t, file.path)
  try {
    assert.equal((await reopened.app.inject('/api/model')).json().hasKey, true)
    const response = await reopened.inject(ask)
    assert(!response.body.includes(key))
    assert.equal(terminal(events(response.body)).text, '服务商误回显了 〔凭据已隐藏〕')
    assert(!JSON.stringify(await reopened.history()).includes(key))
    assert.equal((await reopened.testModel(mock.baseUrl, { removeKey: true })).statusCode, 200)
    assert.equal((await reopened.app.inject('/api/model')).json().hasKey, true)
    assert.equal((await reopened.put(mock.baseUrl, { removeKey: true })).json().hasKey, false)
    assert.equal((await reopened.testModel(mock.baseUrl)).statusCode, 200)
    for (const path of [file.path, file.path + '-wal']) if (existsSync(path)) assert(!readFileSync(path).includes(Buffer.from(key)))
  } finally {
    await reopened.close()
    file.remove()
  }
})

test('OCR tests use only the image fixture, distinguish recognition from connectivity and preserve independent settings', async t => {
  const file = dbFile()
  const first = await studio(t, file.path)
  const mock = await provider(t, ({ body }, res, count) => {
    assert.equal(body.messages.length, 1)
    assert.equal(body.tools, undefined)
    const content = JSON.stringify(body.messages[0].content)
    assert.match(content, /data:image\/png;base64,/)
    assert.doesNotMatch(content, /甲组|乙组|4826|选中的文字/)
    chunk(res, { role: 'assistant', content: count === 2 ? '连接成功' : '知墨 4826' })
    finish(res)
  })
  const shared = { mode: 'shared', model: 'vision' }
  const custom = { mode: 'custom', baseUrl: mock.baseUrl, model: 'independent' }
  const testOcr = (payload: object) => first.app.inject({ method: 'POST', url: '/api/ocr/test', payload })
  const saveOcr = (payload: object) => first.app.inject({ method: 'PUT', url: '/api/ocr', payload })
  assert.equal((await first.app.inject('/api/ocr')).json().mode, 'off')
  assert.equal((await testOcr({ mode: 'off' })).statusCode, 409)
  assert.equal((await saveOcr(shared)).statusCode, 409)
  assert.equal((await saveOcr({ ...shared, key: 'invalid' })).statusCode, 422)
  assert.equal((await saveOcr({ ...custom, baseUrl: 'http://example.invalid' })).statusCode, 422)
  await first.put(mock.baseUrl)
  assert.equal((await saveOcr(custom)).json().custom.hasKey, false)
  assert.equal(mock.hits.length, 0)
  assert.equal((await testOcr(shared)).statusCode, 200)
  assert.equal((await first.app.inject('/api/ocr')).json().mode, 'custom')
  assert.match((await testOcr(custom)).body, /识别结果有误/)
  assert.equal((await testOcr({ ...shared, model: '' })).statusCode, 200)
  assert.deepEqual(mock.hits.map(hit => hit.body.model), ['vision', 'independent', model])
  assert.equal((await saveOcr(shared)).json().sharedModel, 'vision')
  assert.equal((await first.app.inject('/api/model')).json().model, model)
  assert.deepEqual(await first.history(), [])
  await first.close()
  const next = await studio(t, file.path)
  try {
    const saved = (await next.app.inject('/api/ocr')).json()
    assert.equal(saved.mode, 'shared')
    assert.equal(saved.sharedModel, 'vision')
    assert.equal(saved.custom.model, 'independent')
    assert.equal((await next.app.inject({ method: 'PUT', url: '/api/ocr', payload: { mode: 'off' } })).json().mode, 'off')
    assert.equal(mock.hits.length, 3)
  } finally {
    await next.close()
    file.remove()
  }
})

test('OCR and main credentials stay separate at the same address unless sharing is explicit', { skip: process.platform !== 'win32' }, async t => {
  const service = await studio(t)
  const mainKey = randomUUID()
  const ocrKey = randomUUID()
  const mock = await provider(t, (_hit, res) => {
    chunk(res, { role: 'assistant', content: '知墨4826' })
    finish(res)
  })
  await service.put(mock.baseUrl, { key: mainKey })
  const config = { mode: 'custom', baseUrl: mock.baseUrl, model: 'ocr' }
  const probe = (payload: object) => service.app.inject({ method: 'POST', url: '/api/ocr/test', payload })
  const save = (payload: object) => service.app.inject({ method: 'PUT', url: '/api/ocr', payload })
  await probe(config)
  const saved = await save({ ...config, key: ocrKey })
  assert(!saved.body.includes(ocrKey))
  assert.equal(saved.json().custom.hasKey, true)
  await probe(config)
  await probe({ mode: 'shared', model: '' })
  await save({ ...config, removeKey: true })
  await probe(config)
  assert.equal((await service.app.inject('/api/model')).json().hasKey, true)
  assert.deepEqual(mock.hits.map(hit => hit.req.headers.authorization), [undefined, 'Bearer ' + ocrKey, 'Bearer ' + mainKey, undefined])
})

test('Agent preferences and one-turn limits bound actual model context and tools across restarts', async t => {
  const file = dbFile()
  const first = await studio(t, file.path)
  const mock = await provider(t, (_hit, res) => {
    chunk(res, { role: 'assistant', content: '已答复。[[cite:ref]]' })
    finish(res)
  })
  await first.put(mock.baseUrl)
  const url = '/api/agent/preferences'
  const preferences = { lookup: false, memory: 'manual', style: 'example', instructions: '使用熟悉的乐器举例。' }
  const store = (payload: object) => first.app.inject({ method: 'PUT', url, payload })
  assert.equal((await store({ ...preferences, historyTurns: 5 })).statusCode, 422)
  assert.equal((await store({ ...preferences, instructions: '长'.repeat(601) })).statusCode, 422)
  assert.deepEqual((await store(preferences)).json(), preferences)
  assert.equal(mock.hits.length, 0)
  const input: AgentRequest = { ...ask, question: '第一轮', passage: { chapterId: 'chapter', blockId: '甲组-block', from: 0, to: 2, text: '甲组' } }
  const firstAnswer = terminal(events((await first.inject(input)).body))
  assert.equal(firstAnswer.citations, undefined)
  const [thread] = await first.history()
  const outgoing = mock.hits[0].body
  assert(!outgoing.tools?.length)
  assert.match(JSON.stringify(outgoing.messages), /通俗的生活例子/)
  assert.match(JSON.stringify(outgoing.messages), /熟悉的乐器/)
  assert.doesNotMatch(JSON.stringify(outgoing.messages), /甲组读本|甲组的书|甲组-block|原始证据|当前章节/)
  const context = { lookup: false, includeHistory: false, includePreferences: false }
  terminal(events((await first.inject({ ...ask, threadId: thread.id, context, question: '第二轮' })).body))
  assert.doesNotMatch(JSON.stringify(mock.hits[1].body.messages), /第一轮|生活例子|乐器|甲组/)
  await first.close()
  const next = await studio(t, file.path)
  try {
    assert.deepEqual((await next.app.inject(url)).json(), preferences)
    const widened = { lookup: true, includeHistory: true, includePreferences: true }
    terminal(events((await next.inject({ ...ask, threadId: thread.id, context: widened })).body))
    const last = mock.hits[2].body
    assert(!last.tools?.length)
    assert.match(JSON.stringify(last.messages), /第二轮/)
    assert.match(JSON.stringify(last.messages), /熟悉的乐器/)
    assert.match(JSON.stringify(last.messages), /第一轮/)
    assert.doesNotMatch(JSON.stringify(last.messages), /甲组读本|甲组的书/)
    assert.equal((await next.app.inject({ method: 'POST', url: '/api/groups/alpha/agent', payload: { ...ask, context: { ...widened, historyTurns: -1 } } })).statusCode, 422)
    assert.equal(mock.hits.length, 3)
  } finally {
    await next.close()
    file.remove()
  }
})

test('Pi selects the configured endpoint and thinking level, and restores a thread independently of the default', async t => {
  const file = dbFile()
  const first = await studio(t, file.path)
  const respond = (_hit: Hit, res: ServerResponse) => {
    const image = JSON.stringify(_hit.body.messages).includes('data:image/png;base64,')
    chunk(res, { role: 'assistant', content: image ? '知墨 4826' : '收到。' })
    finish(res)
  }
  const legacy = await provider(t, respond)
  const alternate = await provider(t, respond)
  await first.put(legacy.baseUrl)
  const url = '/api/models'
  const config = { name: '长上下文', model: 'vision-model', baseUrl: alternate.baseUrl, contextWindow: 64000, maxTokens: 4096,
    levels: { medium: 'medium', high: 'high' }, defaultThinking: 'medium', supportsImages: true, makeDefault: false }
  const put = (payload: object) => first.app.inject({ url, method: 'PUT', payload })
  assert.equal((await put({ ...config, maxTokens: 64000 })).statusCode, 422)
  const added = await put(config)
  assert.equal(added.statusCode, 200, added.body)
  const catalog = added.json()
  assert.equal(catalog.defaultId, 'primary')
  assert.equal(catalog.profiles.find((item: { id: string }) => item.id === 'primary').contextWindow, 200000)
  const selected = catalog.profiles.find((item: { model: string }) => item.model === 'vision-model')
  assert.equal(selected.contextWindow, 64000)
  assert.equal(selected.maxTokens, 4096)
  assert.equal(alternate.hits.length, 0)
  terminal(events((await first.inject(ask)).body))
  const threadId = (await first.history())[0].id
  const route = `/api/groups/alpha/threads/${threadId}/model`
  const select = (payload: object) => first.app.inject({ url: route, method: 'PUT', payload })
  const choice = { profileId: selected.id, thinking: 'high' }
  assert.equal((await select({ ...choice, thinking: 'xhigh' })).statusCode, 422)
  assert.equal((await select(choice)).statusCode, 200)
  assert.equal(alternate.hits.length, 0)
  const raw = first.db.prepare('SELECT value FROM agent_pi_session WHERE thread_id = ?').get(threadId)?.value
  const entries = JSON.parse(String(raw)).entries as { type: string; modelId?: string; thinkingLevel?: string }[]
  assert.equal(entries.findLast(entry => entry.type === 'model_change')?.modelId, 'vision-model')
  assert.equal(entries.findLast(entry => entry.type === 'thinking_level_change')?.thinkingLevel, 'high')
  await first.close()

  const next = await studio(t, file.path)
  try {
    assert.deepEqual((await next.history())[0].selection, choice)
    terminal(events((await next.inject({ ...ask, threadId })).body))
    const wire = alternate.hits.at(-1)!.body
    assert.equal(wire.model, 'vision-model')
    assert.equal(wire.reasoning_effort, 'high')
    assert.equal(wire.max_tokens, 4096)
    const savedThread = (await next.history())[0]
    assert.equal(savedThread.contextUsage?.contextWindow, 64000)
    assert.ok(savedThread.contextUsage.tokens > 0)
    assert.ok(wire.messages.some(message => message.role === 'assistant' && wireText(message).includes('收到。')))
    assert.doesNotMatch(wireText(wire.messages[0]), /cwd|coding assistant|node_modules|WindowsPowerShell/i)
    terminal(events((await next.inject(ask)).body))
    assert.equal(legacy.hits.length, 2)
    assert.equal(alternate.hits.length, 1)
    const ocr = { mode: 'shared', model: '', profileId: selected.id }
    assert.equal((await next.app.inject({ method: 'PUT', url: '/api/ocr', payload: ocr })).json().profileId, selected.id)
    assert.equal((await next.app.inject({ method: 'POST', url: '/api/ocr/test', payload: ocr })).statusCode, 200)
    assert.equal(alternate.hits.at(-1)?.body.model, 'vision-model')
    assert.equal((await next.app.inject(url)).json().defaultId, 'primary')
  } finally {
    await next.close()
    file.remove()
  }
})

test('rewrite returns only a validated replacement preview, leaving the paragraph unchanged', async t => {
  const app = await studio(t)
  const block = app.bundles[0].group.chapters[0].blocks[0]
  const mock = await provider(t, ({ body }, res, count) => {
    const request = JSON.parse(wireText(body.messages.at(-1)))
    assert.equal(request.选中文字, passage.text)
    assert(!JSON.stringify(request).includes('起点🙂'))
    const text = count === 2 ? '```\n带格式\n```' : '这几句话'
    if (count === 3) {
      // An edit outside the selection still invalidates the preview's original paragraph.
      block.text += '后来追加。'
    }
    chunk(res, { role: 'assistant', content: text })
    finish(res)
  })
  assert.equal((await app.put(mock.baseUrl)).statusCode, 200)
  const original = block.text
  const frames = events((await app.inject(rewrite)).body)
  assert.equal(terminal(frames).replacement, '这几句话')
  assert(!frames.some(frame => frame.type === 'delta'))
  assert.equal(block.text, original)
  const invalid = events((await app.inject(rewrite)).body)
  assert.equal(invalid.at(-1)?.type, 'error')
  assert(!invalid.some(frame => frame.type === 'done' || frame.type === 'delta'))
  const stale = (await app.inject(rewrite)).body
  assert.match(stale, /段落内容已变化/)
  assert(!events(stale).some(frame => frame.type === 'done'))
  block.text = '这段文字已经更新。'
  assert.equal((await app.inject(rewrite)).statusCode, 409)
  assert.equal(mock.hits.length, 3)
})

test('long conversations compact only when needed and preserve the original history across restarts', async t => {
  const file = dbFile()
  const first = await studio(t, file.path)
  let failSummary = false
  const mock = await provider(t, ({ body }, res) => {
    const summary = body.messages.some(message => /context summarization assistant|<conversation>|structured context checkpoint/i.test(wireText(message)))
    if (summary && failSummary) {
      res.writeHead(503).end()
      return
    }
    chunk(res, { role: 'assistant', content: summary ? '摘要保留了早期观点。' : '收到，可以继续。' })
    finish(res, 'stop', summary ? 12 : Math.floor(body.messages.map(wireText).join('').length * 1.25))
  })
  await first.put(mock.baseUrl)
  const profile = { id: 'primary', name: model, model, baseUrl: mock.baseUrl, contextWindow: 16000, maxTokens: 2048,
    levels: {}, defaultThinking: 'off', supportsImages: false, makeDefault: true }
  assert.equal((await first.app.inject({ method: 'PUT', url: '/api/models', payload: profile })).statusCode, 200)
  // Old nonzero round limits become automatic. Explicit no-history survives.
  const preferences = { lookup: true, style: 'concise', instructions: '' }
  const settings = () => first.app.inject('/api/agent/preferences')
  for (const [historyTurns, memory] of [[0, 'off'], [4, 'auto']] as const) {
    first.db.exec('DELETE FROM agent_preferences')
    first.db.prepare('INSERT INTO agent_preferences VALUES (1, ?)').run(JSON.stringify({ ...preferences, historyTurns }))
    assert.equal((await settings()).json().memory, memory)
  }
  let threadId: string | undefined
  let automatic: AgentEvent[] = []
  for (let turn = 1; turn <= 9; turn++) {
    const question = `第${turn}个问题` + '价值'.repeat(775) + `完整结尾${turn}`
    const frames = events((await first.inject({ intent: 'ask', question, threadId })).body)
    terminal(frames)
    const start = frames.find(frame => frame.type === 'start')
    assert(start?.type === 'start')
    threadId = start.threadId
    if (turn === 6) assert.match(JSON.stringify(mock.hits.at(-1)?.body.messages), /完整结尾1/)
    if (frames.some(frame => frame.type === 'compacted')) {
      automatic = frames
      break
    }
  }
  const checkpoint = automatic.find(frame => frame.type === 'compacted')
  assert(checkpoint?.type === 'compacted')
  assert.ok(checkpoint.compaction.turns > 0)
  assert.ok(terminal(automatic).usage)
  terminal(events((await first.inject({ intent: 'ask', question: '继续讨论', threadId })).body))
  const outgoing = JSON.stringify(mock.hits.at(-1)?.body.messages)
  assert.match(outgoing, /摘要保留了早期观点/)
  assert.doesNotMatch(outgoing, /完整结尾1/)
  const [before] = await first.history()
  assert.match(before.messages[0].text, /完整结尾1/)
  await first.close()

  const next = await studio(t, file.path)
  try {
    assert.deepEqual(await next.history(), [before])
    const url = `/api/groups/alpha/threads/${threadId}/compact`
    const count = mock.hits.length
    assert.equal((await next.app.inject({ method: 'POST', url: url.replace('/alpha/', '/beta/') })).statusCode, 404)
    assert.equal(mock.hits.length, count)
    failSummary = true
    assert.equal((await next.app.inject({ method: 'POST', url })).statusCode, 502)
    assert.deepEqual(await next.history(), [before])
    failSummary = false
    const manualStart = mock.hits.length
    const updated = await next.app.inject({ method: 'POST', url })
    assert.equal(updated.statusCode, 200, updated.body)
    assert.match(JSON.stringify(mock.hits.slice(manualStart).map(hit => hit.body.messages)), /摘要保留了早期观点/)
    assert.ok(updated.json().turns >= checkpoint.compaction.turns)
    assert.deepEqual(updated.json().contextUsage, (await next.history())[0].contextUsage)
    assert.deepEqual((await next.history())[0].messages, before.messages)
    terminal(events((await next.inject({ ...ask, threadId })).body))
    assert.match(JSON.stringify(mock.hits.at(-1)?.body.messages), /摘要保留了早期观点/)
    terminal(events((await next.inject({ ...ask, threadId, context: { lookup: false, includePreferences: false, includeHistory: false } })).body))
    assert.doesNotMatch(JSON.stringify(mock.hits.at(-1)?.body.messages), /摘要保留了早期观点|完整结尾/)
  } finally {
    await next.close()
    file.remove()
  }
})

test('browser abort closes the upstream stream and the same thread can recover', async t => {
  const upstream = new AbortController()
  const closed = once(upstream.signal, 'abort')
  const mock = await provider(t, (_hit, res, count) => {
    if (count === 1) {
      res.once('close', () => upstream.abort())
      chunk(res, { role: 'assistant', content: '首先看这里。' })
    } else {
      chunk(res, { role: 'assistant', content: '恢复成功。' })
      finish(res)
    }
  })
  const app = await studio(t)
  assert.equal((await app.put(mock.baseUrl)).statusCode, 200)
  const controller = new AbortController()
  const response = await app.open(ask, controller.signal)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let body = ''
  try {
    while (!body.includes('首先看这里。')) {
      const part = await reader.read()
      assert(!part.done)
      body += decoder.decode(part.value, { stream: true })
    }
    const start = events(body).find(event => event.type === 'start')
    assert(start?.type === 'start')
    assert.equal((await app.inject({ ...ask, threadId: start.threadId })).statusCode, 409)
    controller.abort()
    await Promise.race([closed, delay(1500, undefined, { ref: false }).then(() => assert.fail('upstream still open'))])
    assert.deepEqual((await app.history())[0].messages.map(message => message.role), ['user'])
    const retry = await app.inject({ ...ask, threadId: start.threadId })
    assert.equal(terminal(events(retry.body)).text, '恢复成功。')
    assert.equal(mock.hits.length, 2)
  } finally {
    controller.abort()
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
})

test('连接测试遇到 HTTP 402 时提示检查计费，隐藏服务商响应且不重试', async t => {
  const mock = await provider(t, (_hit, res) => {
    res.writeHead(402).end('private billing details')
  })
  const app = await studio(t)
  const result = await app.testModel(mock.baseUrl)
  assert.equal(result.statusCode, 502)
  assert.match(result.json().error, /HTTP 402.*计费/)
  assert.doesNotMatch(result.body, /private billing details|流式/)
  assert.equal(mock.hits.length, 1)
})

test('redirects are refused and provider errors and repeated tool calls have bounded requests', async t => {
  const destination = await provider(t, (_hit, res) => { res.end() })
  const mock = await provider(t, (_hit, res, count) => {
    if (count === 1) {
      res.writeHead(307, { Location: `${destination.baseUrl}/chat/completions` }).end('private response text')
    } else if (count === 2) {
      res.writeHead(429, { 'Retry-After': '1' }).end('private response text')
    } else {
      chunk(res, { role: 'assistant', tool_calls: [{ index: 0, id: `call_${count}`, type: 'function',
        function: { name: 'find_concept', arguments: '{"query":"甲组"}' } }] })
      finish(res, 'tool_calls')
    }
  })
  const app = await studio(t)
  assert.equal((await app.put(mock.baseUrl)).statusCode, 200)
  const blocked = await app.testModel(mock.baseUrl)
  assert.equal(blocked.statusCode, 502)
  assert.match(blocked.json().error, /重定向/)
  assert.equal(destination.hits.length, 0)
  const busy = await app.inject(ask)
  assert.match(busy.body, /额度不足/)
  assert(!busy.body.includes('private response text'))
  assert.equal(mock.hits.length, 2)
  const loop = await app.inject(ask)
  assert.match(loop.body, /查阅已达到上限/)
  assert.equal(mock.hits.length, 6)
})
