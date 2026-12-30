import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { obj } from '@earendil-works/pi-schema'
import type { CompositionContext } from '../../shared/commission.js'
import { codexTrialModel } from '../../shared/agent-provider.js'
import { findCodex } from '../../server/agent/codex/discovery.js'
import { createCodexProvider } from '../../server/agent/codex/index.js'
import { connect, fields } from '../../server/agent/codex/transport.js'
import { modelSettings } from '../../server/agent/model.js'
import { codexProfile } from '../../server/commission/model.js'
import { Store } from '../../server/commission/store.js'
import { clearPending, createResearchRun, initRuntime } from '../../server/runtime/index.js'
import { sampleBundle } from '../../server/sample.js'

const selection = { model: codexTrialModel, effort: 'low' }
const { help } = sampleBundle().group.citations
const owner = 'zhimo-probe'
const emit = (response: ServerResponse, type: string, data: object) => {
  response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
}

async function main() {
  const cli = await findCodex()
  assert.ok(cli, '本机未找到 Codex')
  const base = await realpath(tmpdir())
  const folder = await mkdtemp(join(base, 'zhimo-p85-probe-'))
  let wireCalls = 0
  let toolCalls = 0
  let mockError: unknown
  const mock = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.match(request.url!, /\/responses$/)
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(body.model, selection.model)
      const n = ++wireCalls
      assert.ok(n <= 2, 'Unexpected model request')
      const input = body.input as Record<string, unknown>[]
      const output = input.find(item => item.type === 'function_call_output' || item.type === 'custom_tool_call_output')
      const tool = (body.tools as { name?: string }[] | undefined)?.find(item => item.name?.endsWith('probe_source'))
      const hosted = input.some(item => item.type === 'additional_tools' &&
        (item.tools as Record<string, unknown>[]).some(entry => entry.name === 'functions'))
      assert.ok(tool?.name || hosted, 'Codex 未向模拟模型提供已授权的工具')
      if (n === 2) {
        assert.ok(output && JSON.stringify(output).includes(help.quote), '工具结果未返回给模型')
      }
      const call = tool?.name ? { type: 'function_call', id: 'fc_probe', name: tool.name,
        call_id: 'call_probe', arguments: '{}', status: 'completed' } : {
        type: 'custom_tool_call', id: 'ctc_probe', name: 'exec', namespace: 'functions', call_id: 'call_probe',
        input: "const tool = ALL_TOOLS.find(entry => entry.name.endsWith('__probe_source')); const reply = await tools[tool.name]({}); text(reply.content[0].text);",
        status: 'completed',
      }
      const item = n === 1 ? call : {
        id: 'msg_probe', type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify({ quote: help.quote }), annotations: [] }],
      }
      const created = { id: 'resp_probe_' + n, object: 'response', status: 'in_progress', output: [] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      emit(response, 'response.created', { response: created })
      emit(response, 'response.output_item.added', { item, output_index: 0 })
      emit(response, 'response.output_item.done', { item, output_index: 0 })
      emit(response, 'response.completed', { response: { ...created, status: 'completed', output: [item],
        usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })
      response.end()
    } catch (error) {
      mockError = error
      response.writeHead(400).end('Unexpected isolated request')
    }
  })
  let db: DatabaseSync | undefined
  try {
    await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve))
    const address = mock.address()
    assert.ok(address && typeof address !== 'string')
    const endpoint = 'http://127.0.0.1:' + address.port
    const provider = createCodexProvider({
      find: async () => cli,
      connect(exe, args, cwd, env) {
        const extra = {
          model_provider: 'zhimo_probe', chatgpt_base_url: endpoint,
          'model_providers.zhimo_probe.name': 'Zhimo Probe',
          'model_providers.zhimo_probe.base_url': endpoint + '/v1',
          'model_providers.zhimo_probe.wire_api': 'responses',
          'model_providers.zhimo_probe.requires_openai_auth': false,
        }
        const rpc = connect(exe, [...args, ...Object.entries(extra).flatMap(([key, value]) =>
          ['-c', key + '=' + JSON.stringify(value)])], cwd, { ...env, CODEX_HOME: folder })
        return {
          ...rpc,
          get deniedRequests() { return rpc.deniedRequests },
          async request(method, params, timeoutMs) {
            if (method === 'account/read') return { account: { type: 'chatgpt' }, userId: owner }
            if (method === 'model/list') return { data: [{ model: selection.model,
              supportedReasoningEfforts: [{ reasoningEffort: selection.effort }], defaultReasoningEffort: selection.effort }] }
            if (method === 'config/read') {
              const result = await rpc.request(method, params, timeoutMs)
              assert.equal(fields(result.config).model_provider, 'zhimo_probe')
              assert.equal(String(fields(result.config).chatgpt_base_url).replace(/\/$/, ''), endpoint)
              return { ...result, config: { ...fields(result.config), model_provider: 'openai',
                chatgpt_base_url: 'https://chatgpt.com/backend-api/' } }
            }
            if (method === 'thread/start') {
              assert.equal(params.ephemeral, true)
              const result = await rpc.request(method, { ...params, modelProvider: 'zhimo_probe' }, timeoutMs)
              assert.equal(result.modelProvider, 'zhimo_probe')
              assert.equal(fields(result.thread).projectId, params.projectId)
              return { ...result, modelProvider: 'openai' }
            }
            return rpc.request(method, params, timeoutMs)
          },
        }
      },
    })
    const discovered = await provider.discover()
    assert.ok(discovered.accountKey)
    const project = await provider.bindProject!({ key: basename(folder), name: '知墨隔离取证',
      accountKey: discovered.accountKey, directory: folder })
    assert.ok(project.id)
    const filename = join(folder, 'receipts.sqlite')
    db = new DatabaseSync(filename)
    let store = new Store(db)
    initRuntime(store)
    let job = store.create('劝学', '查证原句', 'light', undefined, [], undefined, selection)
    Object.assign(job, { status: 'running', stage: 'evidence', outlineVersion: 'approved' })
    job.work.workspace = 'probe-workspace'
    job.work.profile = codexProfile(job).hash
    store.save(job)
    const composition: CompositionContext = { id: job.id, question: job.question, books: [], sources: [],
      maxInputChars: 24000, maxTokens: 4096,
      async complete() { throw Error('意外的 API 调用') }, async search() { return [] } }
    const run = (fail: boolean) => createResearchRun({ store, job, ctx: composition, directory: folder,
      settings: modelSettings(store.db), notify() {}, signal: AbortSignal.timeout(35000),
      instructions: () => '调用 probe_source，然后输出 JSON 对象，quote 字段为工具返回的 quote。',
      codex: { provider, project, workspaceId: job.work.workspace!, selection, instructions: '本机公版查证。' },
    }).unit({ id: 'probe-evidence', label: '核对公版原句', role: 'researcher', stage: 'evidence', toolRounds: 1 },
      async context => {
        const answer = await context.complete('按要求输出 JSON。', '取一条原句。', undefined, [{
          name: 'probe_source', label: '读原句', description: '返回已授权的公版原句。', parameters: obj({}),
          async execute() {
            toolCalls++
            return { content: [{ type: 'text', text: JSON.stringify({ quote: help.quote }) }], details: undefined }
          },
        }])
        if (fail) throw Error('simulate interruption after receipt')
        return JSON.parse(answer)
      })
    try { await assert.rejects(run(true), /simulate interruption after receipt/) }
    catch (error) { throw mockError ?? error }
    assert.equal(wireCalls, 2)
    assert.equal(toolCalls, 1)
    const receipt = store.db.prepare('SELECT confirmed, usage, length(turn_hash) AS turn FROM research_codex_turn').get()
    assert.deepEqual({ ...receipt }, { confirmed: 1, usage: 80, turn: 64 })
    db.close()
    db = new DatabaseSync(filename)
    store = new Store(db)
    initRuntime(store)
    job = store.get(job.id)
    clearPending(store, job)
    assert.deepEqual(await run(false), { quote: help.quote })
    assert.equal(wireCalls, 2)
    assert.equal(toolCalls, 2)
    assert.equal(store.get(job.id).usage, 80)
    console.log(JSON.stringify({ model: selection.model, isolated: true, workTurns: 1, toolCalls: 1,
      replayed: true, knownTokens: 80, upstreamRequests: 0 }))
  } finally {
    mock.closeAllConnections()
    await new Promise<void>(resolve => mock.close(() => resolve()))
    db?.close()
    assert.ok(dirname(folder) === base && basename(folder).startsWith('zhimo-p85-probe-'))
    await rm(folder, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}
await main()
