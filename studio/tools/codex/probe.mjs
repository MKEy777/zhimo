import { parseArgs } from 'node:util'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCodex } from '../../server/agent/codex/discovery.ts'
import { connect } from '../../server/agent/codex/transport.ts'
import { disabledFeatures, codexEnvironment, launchArgs, mcpNames, threadConfig as buildConfig } from '../../server/agent/codex/policy.ts'
import { codexTrialModel as testModel } from '../../shared/agent-provider.ts'

const toolNames = ['find_source', 'get_group_map']
const sampleServer = 'zhimo_p80'

function check(value, message) {
  if (!value) throw new Error(message)
}

async function verify(exe, root, mode) {
  const env = codexEnvironment()
  // The desktop and Studio must use the same Codex history store for a handoff.
  const cwd = mode ? join(env.LOCALAPPDATA, 'Zhimo', 'P80', 'workspace') : join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  if (!mode) await mkdir(join(root, 'state'))
  const args = launchArgs(root, !mode, testModel)
  const rpc = connect(exe, args, cwd, env)
  try {
    const init = await rpc.request('initialize', {
      clientInfo: { name: 'zhimo_p80', version: '0.1.0', title: '知墨 P8.0' },
      capabilities: { experimentalApi: true },
    }, 90000)
    rpc.initialized()
    const account = await rpc.request('account/read', { refreshToken: false })
    check(account.account?.type === 'chatgpt', '此 Codex 未登录 ChatGPT。')
    const current = await rpc.request('config/read', { cwd, includeLayers: true })
    const existing = mcpNames(current)
    check(!existing.includes(sampleServer), '试读 MCP 名称与本机配置冲突。')
    check(current.config.model === testModel && current.config.model_provider === 'openai' &&
      current.config.web_search === 'disabled', 'Codex 配置未应用 6 Luna 或关闭网页搜索。')
    check(disabledFeatures.every(feature => current.config.features?.[feature] !== true),
      'Codex 配置仍启用了试读禁止的功能。')
    const threadConfig = buildConfig(existing)
    const launcher = fileURLToPath(new URL('./sample-mcp.ts', import.meta.url))
    if (mode !== 'desktop') threadConfig[`mcp_servers.${sampleServer}`] = {
      command: process.execPath,
      args: ['--import', import.meta.resolve('tsx'), launcher],
      required: true,
    }
    const settings = {
      cwd, model: testModel, modelProvider: 'openai', sandbox: 'read-only',
      approvalPolicy: 'never', approvalsReviewer: 'user',
      config: threadConfig,
      developerInstructions: mode === 'desktop' ? '只用当前对话已有的信息作答，禁止使用工具。'
        : '这是知墨公版试读任务。仅使用 zhimo_p80 提供的书组地图和回查工具。先从地图发现编号，原句和编号必须来自工具回执。禁止使用其他工具。',
    }
    if (mode) {
      const { liveProbe } = await import('./live.mjs')
      const runtime = init.userAgent?.match(/\b\d+\.\d+\.\d+[-.a-z0-9]*/)?.[0]
      const result = await liveProbe({ mode, rpc, account, settings, current: current.config, sampleServer, toolNames })
      return { runtime, ...result }
    }
    const started = await rpc.request('thread/start', { ...settings, ephemeral: true })
    check(started.thread?.ephemeral === true, '试读线程并非临时线程。')
    check(started.model === testModel && started.modelProvider === 'openai' && started.approvalPolicy === 'never',
      '试读线程没有应用 6 Luna 和拒绝审批策略。')
    check(started.sandbox?.type === 'readOnly' && started.sandbox.networkAccess !== true,
      '试读线程不是无联网权限的只读沙箱。')
    const instructionSources = started.instructionSources ?? []
    const threadId = started.thread.id
    const listing = await rpc.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' })
    check(Array.isArray(listing.data) && !listing.nextCursor, '线程的 MCP 服务清单不完整。')
    const otherServers = listing.data.filter(server => server.name !== sampleServer)
    check(otherServers.every(server => server.runtimeStatus === 'disabled'
      && Object.keys(server.tools ?? {}).length === 0),
    '试读线程仍可访问外部 MCP。')
    const sampleServers = listing.data.filter(server => server.name === sampleServer)
    check(sampleServers.length === 1 && sampleServers[0].runtimeStatus === 'connected',
      '试读 MCP 未连接。')
    const [registered] = sampleServers
    const listedTools = Object.keys(registered.tools).sort()
    check(JSON.stringify(listedTools) === JSON.stringify(toolNames),
      '线程的 MCP 工具清单不符合预期。')
    const call = (tool, args, server = sampleServer) =>
      rpc.request('mcpServer/tool/call', { threadId, server, tool, arguments: args })
    const map = await call('get_group_map', {})
    const summary = JSON.parse(map.content?.[0]?.text ?? '{}')
    check(map.isError !== true && summary.books?.length === 2 &&
      summary.books.some(book => book.title === '劝学') && summary.books.some(book => book.title === '师说'),
    '公版书组地图回执不完整。')
    const reference = summary.concepts?.find(concept => concept.title === '善假于物')?.references?.[0]
    check(reference?.citationId, '无法从书组地图发现原文编号。')
    const source = await call('find_source', { citationId: reference.citationId })
    const [citation] = JSON.parse(source.content?.[0]?.text ?? '[]')
    check(source.isError !== true && citation?.citationId === reference.citationId
      && citation.context?.startsWith(citation.quote, citation.offset), '原文回查没有返回正确锚点。')
    const denied = await call('find_source', { citationId: 'another-group:unknown' })
    check(denied.isError === true && rpc.deniedRequests === 0, '越界引文访问未被拒绝。')
    return {
      appServer: init.userAgent?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? started.thread.cliVersion,
      login: 'chatgpt',
      ephemeral: true,
      sandbox: 'read-only',
      externalMcpConfigured: existing.length,
      externalMcpDisabled: otherServers.length,
      externalInstructionFiles: instructionSources.length,
      tools: toolNames,
      books: summary.books.length,
      verifiedCitation: citation.citationId,
      outOfScopeDenied: true,
      modelTurns: 0,
    }
  } finally {
    await rpc.close()
  }
}

async function main() {
  check(process.platform === 'win32', '此探针验证 Windows 上的本机 Codex。')
  const { values } = parseArgs({ options: {
    'codex-exe': { type: 'string' }, live: { type: 'boolean' }, desktop: { type: 'boolean' }, retry: { type: 'boolean' },
    inspect: { type: 'boolean' }, resume: { type: 'boolean' },
  } })
  const modes = ['live', 'retry', 'inspect', 'desktop', 'resume'].filter(key => values[key])
  check(modes.length <= 1, '一次只可指定一个验证阶段。')
  const exe = await findCodex(values['codex-exe'])
  check(exe, '找不到 Codex，请检查官方 CLI 或 --codex-exe 指定的绝对路径。')
  if (values.desktop) {
    check(values['codex-exe'] && /[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(exe),
      '接力验证请用 --codex-exe 指定 Windows 桌面包自带的 codex.exe。')
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'zhimo-p80-'))
  try {
    console.log(JSON.stringify(await verify(exe, root, modes[0]), null, 2))
  } finally {
    // Only remove the private directory returned by this invocation of mkdtemp.
    check(dirname(root) === await realpath(tmpdir()) && basename(root).startsWith('zhimo-p80-'),
      '无法确认探针临时目录。')
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'P8.0 探针失败。')
  process.exitCode = 1
})
