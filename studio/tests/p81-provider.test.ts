import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { createCodexProvider, validateSelection } from '../server/agent/codex/index.js'
import { codexSession } from '../server/agent/codex/session.js'
import { ProjectUnsupported, type CodexRpc, type Fields } from '../server/agent/codex/transport.js'
import { codexTrialModel, type AgentEvent } from '../shared/agent-provider.js'

const selection = { model: codexTrialModel, effort: 'low' }
const input = { clientMessageId: 'm1', text: '试读' }
const instructions = '只读公版样本'
const project = { id: 'our-project', directory: tmpdir(), accountKey: createHash('sha256').update('private').digest('hex') }
const native = { id: 'native', projectId: project.id, cwd: project.directory }

function fake(override: (method: string, params: Fields) => Fields | undefined = () => undefined) {
  const events: CodexRpc['events'] = new EventEmitter()
  const calls: [string, Fields][] = []
  let closed = 0
  let initialized = false
  const rpc: CodexRpc = {
    events, deniedRequests: 0,
    initialized() { initialized = true },
    async close() { closed++ },
    async request(method, params) {
      calls.push([method, params])
      const response = override(method, params)
      if (response) return response
      if (method === 'initialize') return { userAgent: 'fixture/0.180.0 local' }
      assert.equal(initialized, true)
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'private' } }
      if (method === 'model/list') {
        if (!params.cursor) return { data: [{ model: 'hidden', hidden: true }], nextCursor: 'page2' }
        return { data: [{ ...selection, id: 'internal', displayName: 'Luna', isDefault: true,
          defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] }
      }
      if (method === 'config/read') return {
        config: { model: selection.model, model_provider: 'openai', chatgpt_base_url: 'https://chatgpt.com/backend-api/',
          web_search: 'disabled', skills: { include_instructions: false } },
        layers: [{ config: { mcp_servers: { foreign: {} } } }],
      }
      if (method === 'project/read') return { project: { id: project.id, roots: [{ path: project.directory }] } }
      if (method === 'thread/read') return { thread: native }
      if (method === 'thread/start' || method === 'thread/resume') return {
        thread: { ...native, ephemeral: !!params.ephemeral, cwd: params.cwd }, cwd: params.cwd, model: params.model,
        modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly' }, reasoningEffort: 'low',
      }
      if (method === 'mcpServerStatus/list') return { data: [{ runtimeStatus: 'disabled', tools: {} }] }
      throw Error('unexpected method ' + method)
    },
  }
  const provider = createCodexProvider({ find: async () => 'fake.exe', connect: () => rpc })
  return { provider, rpc, calls, closed: () => closed }
}

test('按模式核对实际沙箱和审核人，仅当前回合可申请一次命令审批', async () => {
  for (const mode of ['ask', 'review', 'full'] as const) {
    const host = fake((method, params) => {
      if (method === 'config/read') return { config: { model: selection.model, model_provider: 'openai',
        chatgpt_base_url: 'https://chatgpt.com/backend-api/', web_search: 'disabled',
        features: { shell_tool: true, unified_exec: true }, skills: { include_instructions: false } }, layers: [] }
      if (method === 'thread/start') {
        assert.equal(params.approvalPolicy, mode === 'full' ? 'never' : 'on-request')
        assert.equal(params.approvalsReviewer, mode === 'review' ? 'auto_review' : 'user')
        assert.equal(params.sandbox, mode === 'full' ? 'danger-full-access' : 'workspace-write')
        return { ...params, reasoningEffort: selection.effort, thread: { id: 'thread', ephemeral: true },
          sandbox: { type: mode === 'full' ? 'dangerFullAccess' : 'workspaceWrite', networkAccess: false } }
      }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
    })
    const session = await host.provider.open({ mode, selection, instructions, approve: async request => {
      assert.match(request.detail, /echo test/)
      return true
    } })
    if (mode === 'ask') {
      const send = session.send(input, () => {})
      await tick()
      const request = { threadId: 'thread', turnId: 'turn', command: 'echo test' }
      const method = 'item/commandExecution/requestApproval'
      assert.equal(host.rpc.handleApproval?.(method, { ...request, turnId: 'stale' }), undefined)
      assert.deepEqual(await host.rpc.handleApproval?.(method, request), { decision: 'accept' })
      host.rpc.events.emit('notification', 'turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } })
      await send
      assert.equal(host.rpc.handleApproval?.(method, request), undefined)
    } else assert.equal(host.rpc.handleApproval, undefined)
    await session.close()
  }
})

test('项目能力缺失时使用专属目录，原生项目归属异常时拒绝变更绑定', async () => {
  const binding = { key: 'local-uuid', name: '知墨测试', directory: tmpdir(), accountKey: project.accountKey }
  const missing = fake(method => {
    if (method === 'project/create') throw new ProjectUnsupported()
    return undefined
  })
  const compatible = await missing.provider.bindProject!(binding)
  assert.deepEqual(compatible, { id: null, directory: binding.directory, accountKey: binding.accountKey })
  assert.equal(missing.calls.some(([method]) => method === 'project/read'), false)
  const wrongRoot = fake(method => {
    if (method === 'project/read') return { project: { id: project.id, roots: [{ path: 'foreign' }] } }
  })
  await assert.rejects(wrongRoot.provider.bindProject!({ ...binding, id: project.id }), /目录已变更/)
  assert.equal(wrongRoot.calls.some(([method]) => method === 'project/create'), false)
})

test('模型目录完整翻页，跳过隐藏模型，仅返回可展示信息并按模型校验等级', async () => {
  const host = fake()
  const list = await host.provider.discover()
  assert.deepEqual(list, { state: 'ready', version: '0.180.0', accountKey: project.accountKey, models: [
    { id: codexTrialModel, label: 'Luna', efforts: ['low'], defaultEffort: 'low', isDefault: true },
  ] })
  assert.deepEqual(validateSelection(list, { model: codexTrialModel }), selection)
  assert.throws(() => validateSelection(list, { ...selection, effort: 'high' }), /推理等级/)
  assert.throws(() => validateSelection(list, { model: 'hidden' }), /所选模型/)
  assert.equal(host.closed(), 1)
})

test('检测缺件、未登录和不支持的登录方式时停止，并处理异常的重复游标', async () => {
  const missing = createCodexProvider({ find: async () => undefined, connect() { throw Error() } })
  assert.deepEqual(await missing.discover(), { state: 'missing' })
  for (const account of [null, { type: 'apiKey' }]) {
    const host = fake(method => method === 'account/read' ? { account } : undefined)
    assert.equal((await host.provider.discover()).state, account ? 'unsupported-login' : 'signed-out')
    assert.equal(host.calls.length, 2)
    assert.equal(host.closed(), 1)
  }
  const bad = fake(method => method === 'model/list' ? { nextCursor: 'loop', data: [] } : undefined)
  await assert.rejects(bad.provider.discover(), /分页异常/)
  assert.equal(bad.closed(), 1)
})

test('新建、恢复均带入知墨的只读配置和指令，项目线程先核对归属', async () => {
  for (const threadId of [undefined, native.id]) {
    const host = fake()
    const session = await host.provider.open({ selection, project, threadId, instructions })
    const params = host.calls.find(([method]) => method === (threadId ? 'thread/resume' : 'thread/start'))![1]
    assert.equal(params.developerInstructions, instructions)
    assert.equal(params.model, codexTrialModel)
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.approvalPolicy, 'never')
    const config = params.config as Fields
    assert.equal(config['mcp_servers.foreign.enabled'], false)
    assert.equal(config['features.shell_tool'], false)
    assert.equal(config.model_reasoning_effort, 'low')
    if (threadId) assert.equal(params.excludeTurns, true)
    else assert.equal(params.projectId, project.id)
    await Promise.all([session.close(), session.close()])
    assert.equal(host.closed(), 1)
  }
  const foreign = fake()
  await assert.rejects(foreign.provider.open({ selection, project, threadId: 'other', instructions }), /不匹配/)
  assert.equal(foreign.calls.some(([method]) => method === 'thread/resume'), false)
})

test('账号变化时阻止打开旧线程，历史仅保留已完成的用户问题和最终答复', async () => {
  let changed = false
  const host = fake(method => {
    if (method === 'account/read' && changed) return { account: { type: 'chatgpt', email: 'other' } }
    if (method === 'thread/turns/list') return { data: [
      { id: 'first', status: 'completed', items: [
        { type: 'userMessage', content: [{ type: 'text', text: '问题' }] },
        { type: 'agentMessage', phase: 'commentary', text: '临时进度' },
        { type: 'mcpToolCall', text: '工具参数' },
        { type: 'agentMessage', phase: 'final_answer', text: '答复' },
      ] },
      { id: 'second', status: 'interrupted', items: [] },
    ], nextCursor: 'more' }
  })
  const options = { project, threadId: native.id, instructions, selection }
  const session = await host.provider.open(options)
  try {
    assert.deepEqual(await session.history?.readPage(), {
      turns: [{ id: 'first', messages: [{ role: 'user', text: '问题' }, { role: 'assistant', text: '答复' }] }],
      nextCursor: 'more',
      unsuccessful: ['second'],
    })
    changed = true
    await assert.rejects(session.history!.readPage('more'), /账号已变化/)
  } finally { await session.close() }
  await assert.rejects(host.provider.open(options), /账号已变化/)
  assert.equal(host.calls.filter(([method]) => method === 'thread/turns/list').length, 1)
  assert.equal(host.calls.filter(([method]) => method === 'thread/resume').length, 1)
})

test('只允许服务端授权的试读工具，工具名或数量不符时停止', async () => {
  const gateway = { name: 'zhimo_sample', command: process.execPath, args: [], tools: ['find_source'] }
  let tools: Fields = { find_source: {} }
  const host = fake(method => method === 'mcpServerStatus/list'
    ? { data: [{ name: gateway.name, runtimeStatus: 'connected', tools }] } : undefined)
  const session = await host.provider.open({ selection, instructions, gateway })
  assert.equal(session.history, undefined)
  await session.close()
  tools = { find_source: {}, extra: {} }
  await assert.rejects(host.provider.open({ selection, instructions, gateway }), /授权不符/)
})

test('工具越权、模型被替换时，发起回合前关闭进程', async () => {
  for (const key of ['mcpServerStatus/list', 'thread/start']) {
    const host = fake(method => method !== key ? undefined : key === 'thread/start'
      ? { thread: { id: 'abc', ephemeral: true }, model: 'unexpected' }
      : { data: [{ name: 'foreign', runtimeStatus: 'connected' }] })
    await assert.rejects(host.provider.open({ selection, instructions }), /推理等级|外部工具/)
    assert.equal(host.closed(), 1)
    assert.equal(host.calls.some(([method]) => method === 'turn/start'), false)
  }
})

function stream() {
  const host = fake(method => {
    if (method === 'turn/start') return { turn: { id: 't' } }
    if (method === 'turn/steer') return { turnId: 't' }
    if (method === 'turn/interrupt') return {}
  })
  const session = codexSession(host.rpc, 'thread', selection, () => host.rpc.close())
  const seen: AgentEvent[] = []
  const emit = (event: AgentEvent) => { seen.push(event) }
  function notify(method: string, data: Fields) {
    host.rpc.events.emit('notification', method, { threadId: 'thread', turnId: 't', ...data })
  }
  function end(status: string) {
    host.rpc.events.emit('notification', 'turn/completed', { threadId: 'thread', turn: { id: 't', status } })
  }
  return { ...host, seen, session, emit, notify, end }
}

test('回执前的片段按消息合并，隔离其他线程、迟到回合、内部内容和重复结束', async () => {
  const { session, emit, seen, notify, end, rpc } = stream()
  const sent = session.send(input, emit)
  const delta = 'item/agentMessage/delta'
  notify(delta, { threadId: 'elsewhere', itemId: 'a', delta: 'x' })
  notify(delta, { turnId: 'old', itemId: 'a', delta: 'x' })
  notify('item/reasoning/textDelta', { itemId: 'a', delta: 'x' })
  notify(delta, { itemId: 'a', delta: '读' })
  notify('item/completed', { item: { id: 'a', type: 'agentMessage', phase: 'commentary', text: '读书' } })
  notify(delta, { itemId: 'a', delta: '迟到' })
  notify('item/completed', { item: { id: 'b', type: 'agentMessage', phase: 'final_answer', text: '答' } })
  notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } } })
  end('completed')
  end('failed')
  await sent
  assert.deepEqual(seen, [
    { type: 'start', selection }, { type: 'delta', item: 0, text: '读' },
    { type: 'message', item: 0, phase: 'progress', text: '读书' },
    { type: 'message', item: 1, phase: 'answer', text: '答' },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
    { type: 'done', status: 'completed' },
  ])
  assert.equal(rpc.events.listenerCount('notification'), 0)
  await session.close()
})

test('相同消息回执只接收一次，内容冲突则拒绝本回合', async () => {
  const { session, emit, seen, notify, end } = stream()
  const sent = session.send(input, emit)
  const item = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '第一版' }
  notify('item/completed', { item })
  notify('item/completed', { item })
  notify('item/completed', { item: { ...item, text: '另一版' } })
  end('completed')
  await assert.rejects(sent, /回执不一致/)
  assert.equal(seen.filter(event => event.type === 'message').length, 1)
  assert.equal(seen.some(event => event.type === 'done'), false)
})

test('补充和中断锁定当前回合，拒绝重入，重复停止只发一次并等待终态', async () => {
  const { session, emit, calls, seen, end } = stream()
  const sent = session.send(input, emit)
  await tick()
  await assert.rejects(session.send(input, emit), /上一条/)
  await assert.rejects(session.steer('old', input), /回合已变化/)
  await assert.rejects(session.interrupt('old'), /回合已变化/)
  const extra = { clientMessageId: 'm2', text: '举例' }
  await session.steer('t', extra)
  await Promise.all([session.interrupt('t'), session.interrupt('t')])
  assert.equal(seen.length, 1)
  assert.deepEqual(calls.map(([method]) => method), ['turn/start', 'turn/steer', 'turn/interrupt'])
  assert.deepEqual(calls[1][1], {
    threadId: 'thread', expectedTurnId: 't', clientUserMessageId: 'm2', input: [{ type: 'text', text: '举例' }],
  })
  end('interrupted')
  await sent
  assert.deepEqual(seen.at(-1), { type: 'done', status: 'interrupted' })
  assert.equal(session.activeTurnId, undefined)
  await session.close()
})

test('回执到达前用户已离开，取得准确回合号后立即中断', async () => {
  const { session, emit, calls, end } = stream()
  const stop = new AbortController()
  const sent = session.send(input, emit, stop.signal)
  stop.abort()
  await tick()
  assert.deepEqual(calls.at(-1), ['turn/interrupt', { threadId: 'thread', turnId: 't' }])
  end('interrupted')
  await sent
  await session.close()
})

test('只更新指定的原生回合，手动压缩等待 Codex 的完成回执', { timeout: 5_000 }, async () => {
  const host = fake(method => {
    if (method === 'turn/start') return { turn: { id: 'live' } }
    if (method === 'turn/settings/update') return { status: 'applied' }
    if (method === 'thread/compact/start') return {}
  })
  const session = codexSession(host.rpc, 'thread', selection, () => host.rpc.close(),
    { async readPage() { return { turns: [] } } }, undefined, choice => choice)
  try {
    const reply = session.send(input, () => {})
    await tick()
    const next = { model: 'another-model', effort: 'high' }
    assert.equal(await session.updateSettings!('wrong', next, true), false)
    assert.equal(await session.updateSettings!('live', next, true), true)
    assert.deepEqual(host.calls.at(-1), ['turn/settings/update', {
      threadId: 'thread', turnId: 'live', ...next, serviceTier: 'priority',
    }])
    await assert.rejects(session.compact!(), /无法压缩/)
    host.rpc.events.emit('notification', 'turn/completed', { threadId: 'thread', turn: { id: 'live', status: 'completed' } })
    await reply
    const compaction = session.compact!()
    assert.deepEqual(host.calls.at(-1), ['thread/compact/start', { threadId: 'thread' }])
    host.rpc.events.emit('notification', 'turn/started', { threadId: 'thread', turn: { id: 'compact' } })
    host.rpc.events.emit('notification', 'item/completed', { threadId: 'thread', turnId: 'compact', item: { type: 'contextCompaction' } })
    host.rpc.events.emit('notification', 'turn/completed', { threadId: 'thread', turn: { id: 'compact', status: 'completed' } })
    await compaction
    assert.equal(host.rpc.events.listenerCount('notification'), 0)
    assert.equal(host.calls.filter(([method]) => method === 'turn/start').length, 1)
  } finally { await session.close() }
})

test('进程断开、模型重路由及失败终态均不重发，错误信息不外泄', async () => {
  for (const type of ['closed', 'model/rerouted', 'failed', 'error']) {
    const { session, emit, calls, end, closed, notify, rpc } = stream()
    const sent = session.send(input, emit)
    await tick()
    if (type === 'closed') rpc.events.emit('closed')
    else if (type === 'failed') end(type)
    else notify(type, { error: { message: 'private' } })
    await assert.rejects(sent, (err: Error) => !err.message.includes('private'))
    assert.equal(calls.length, 1)
    assert.equal(closed(), 1)
    assert.equal(rpc.events.listenerCount('closed'), 0)
  }
})
