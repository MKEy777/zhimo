import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { AgentCatalog, AgentModel, AgentSelection } from '../../../shared/agent-provider.js'
import { appVersion } from '../../system/index.js'
import type { AgentHistorySync, AgentHistoryTurn, AgentOpen, AgentProject, AgentProvider, AgentToolGateway } from '../provider.js'
import { AgentProblem, CodexAccountChanged } from '../problem.js'
import { findCodex } from './discovery.js'
import { codexEnvironment, permissionPolicy, launchArgs, mcpNames, threadConfig } from './policy.js'
import { codexSession } from './session.js'
import { connect, fields, ProjectUnsupported, type CodexRpc, type Fields } from './transport.js'

function check(value: unknown, message: string): asserts value {
  if (!value) throw new AgentProblem(502, message)
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

async function models(rpc: CodexRpc) {
  const result = new Map<string, AgentModel>()
  const cursors = new Set<string>()
  let cursor = ''
  do {
    const page = await rpc.request('model/list', {
      limit: 100, modelProvider: 'openai', includeHidden: false, ...(cursor && { cursor }),
    })
    check(Array.isArray(page.data), 'Codex 模型目录不可用。')
    for (const value of page.data) {
      const row = fields(value)
      const id = text(row.model) || text(row.id)
      if (!id || row.hidden === true || result.has(id)) continue
      const efforts = Array.isArray(row.supportedReasoningEfforts)
        ? row.supportedReasoningEfforts.map(item => text(fields(item).reasoningEffort)).filter(Boolean) : []
      const preferred = text(row.defaultReasoningEffort)
      result.set(id, {
        ...(Array.isArray(row.serviceTiers) && row.serviceTiers.some(tier => fields(tier).id === 'priority') && { fast: true }),
        id, label: text(row.displayName) || id, isDefault: row.isDefault === true,
        efforts: [...new Set(efforts)], defaultEffort: efforts.includes(preferred) ? preferred : undefined,
      })
    }
    cursor = text(page.nextCursor)
    check(!cursors.has(cursor) && cursors.size < 50, 'Codex 模型目录分页异常。')
    cursors.add(cursor)
  } while (cursor)
  check(result.size, '当前 Codex 账号没有可用模型。')
  return [...result.values()]
}

function accountKey(response: Fields) {
  const account = fields(response.account)
  const identity = text(response.userId) || text(account.email)
  if (account.type !== 'chatgpt' || !identity) return
  return createHash('sha256').update(identity).digest('hex')
}

function requireOwner(project: Pick<AgentProject, 'accountKey'>, key?: string) {
  if (!key || key !== project.accountKey) throw new CodexAccountChanged()
}

async function catalog(rpc: CodexRpc): Promise<AgentCatalog & { accountKey?: string }> {
  const init = await rpc.request('initialize', {
    clientInfo: { name: 'zhimo_studio', title: '知墨', version: appVersion },
    capabilities: { experimentalApi: true },
  })
  rpc.initialized()
  const version = text(init.userAgent).match(/\b\d+\.\d+\.\d+[-.a-z0-9]*/)?.[0] ?? ''
  const result = await rpc.request('account/read', { refreshToken: false })
  const { account } = result
  if (!account) return { state: 'signed-out', version }
  if (fields(account).type !== 'chatgpt') return { state: 'unsupported-login', version }
  return { state: 'ready', version, models: await models(rpc), accountKey: accountKey(result) }
}

export function validateSelection(available: AgentCatalog, input: AgentSelection, fast = false): AgentSelection {
  if (available.state !== 'ready') throw new AgentProblem(409, '请先在本机 Codex 登录 ChatGPT，再重新检测。')
  const model = available.models.find(entry => entry.id === input.model)
  if (!model) throw new AgentProblem(409, '当前账号无法使用所选模型，请重新检测。')
  if (fast && !model.fast) throw new AgentProblem(422, '此模型不支持 Fast 模式。')
  const effort = input.effort ?? model.defaultEffort
  if (effort !== undefined && !model.efforts.includes(effort)) {
    throw new AgentProblem(422, '所选模型不支持这个推理等级。')
  }
  return { model: model.id, ...(effort && { effort }) }
}

async function settingsForThread(rpc: CodexRpc, cwd: string, selection: AgentSelection, options: AgentOpen) {
  const layers = await rpc.request('config/read', { cwd, includeLayers: true })
  const config = fields(layers.config)
  const features = fields(config.features)
  check(config.model === selection.model && config.model_provider === 'openai' && !config.openai_base_url &&
    text(config.chatgpt_base_url).replace(/\/$/, '') === 'https://chatgpt.com/backend-api' &&
    config.web_search === 'disabled' && fields(config.skills).include_instructions === false &&
    permissionPolicy(options.mode).disabled.every(name => features[name] !== true), 'Codex 未应用知墨的工具限制。')
  if (options.mode && options.mode !== 'readonly') {
    check(features.shell_tool === true && features.unified_exec === true, 'Codex 未启用本机执行工具。')
  }
  const existing = mcpNames(layers)
  const policy = threadConfig(existing, options.mode)
  const { sandbox, approvalPolicy, approvalsReviewer } = permissionPolicy(options.mode)
  const gateway = options.gateway
  if (gateway) {
    check(/^zhimo_[a-z0-9_]+$/.test(gateway.name) && !existing.includes(gateway.name) &&
      isAbsolute(gateway.command) && gateway.tools.length > 0, '知墨工具配置无效或与本机服务重名。')
    policy['mcp_servers.' + gateway.name] = {
      command: gateway.command, args: gateway.args, enabled_tools: gateway.tools, required: true,
      ...(gateway.channel && { env_vars: ['ZHIMO_MCP_CHANNEL'] }),
    }
  }
  return {
    cwd, model: selection.model, modelProvider: 'openai', developerInstructions: options.instructions,
    sandbox, approvalPolicy, approvalsReviewer, serviceTier: options.fast ? 'priority' : null,
    config: { ...policy, 'features.step_model_switching': true,
      ...(selection.effort && { model_reasoning_effort: selection.effort }) },
  }
}

function verifyTools(status: Fields, gateway?: AgentToolGateway) {
  check(!status.nextCursor && Array.isArray(status.data), 'Codex 工具清单不完整。')
  const active = status.data.map(fields).filter(server =>
    server.runtimeStatus !== 'disabled' || Object.keys(fields(server.tools)).length > 0)
  if (!gateway) {
    check(!active.length, 'Codex 仍可访问外部工具，已暂停试读。')
    return
  }
  const registered = Object.keys(fields(active[0]?.tools))
  check(active.length === 1 && active[0].name === gateway.name && active[0].runtimeStatus === 'connected' &&
    registered.length === gateway.tools.length && registered.every(name => gateway.tools.includes(name)),
  'Codex 实际可用工具与知墨授权不符。')
}

async function verifyRoot(rpc: CodexRpc, project: AgentProject) {
  if (project.id === null) return
  const result = fields((await rpc.request('project/read', { projectId: project.id })).project)
  if (result.id !== project.id || !Array.isArray(result.roots) || result.roots.length !== 1 ||
    fields(result.roots[0]).path !== project.directory) {
    throw new AgentProblem(409, 'Codex 项目目录已变更，请恢复原项目后再同步。')
  }
}

function checkProject(thread: Fields, cwd: string, projectId: string | null, threadId?: string) {
  check((thread.projectId ?? null) === projectId && thread.cwd === cwd && (!threadId || thread.id === threadId),
    'Codex 会话与知墨项目不匹配，已停止接入。')
}

async function openThread(rpc: CodexRpc, cwd: string, options: AgentOpen, selection: AgentSelection) {
  const { project, threadId, signal } = options
  const settings = await settingsForThread(rpc, cwd, selection, options)
  if (threadId && project) {
    const original = await rpc.request('thread/read', { threadId })
    checkProject(fields(original.thread), cwd, project.id, threadId)
  }
  signal?.throwIfAborted()
  const opened = threadId
    ? await rpc.request('thread/resume', { ...settings, threadId, excludeTurns: true })
    : await rpc.request('thread/start', {
      ...settings, threadSource: 'user', allowProviderModelFallback: false,
      ...(project?.id && { projectId: project.id }),
      ...((!project || options.temporary || !project.id) && { ephemeral: !project || !!options.temporary }),
    })
  const thread = fields(opened.thread)
  check(typeof thread.id === 'string' && thread.id && thread.ephemeral === (!project || !!options.temporary), 'Codex 会话类型不符。')
  if (project) checkProject(thread, cwd, project.id, threadId)
  check(opened.model === selection.model && opened.modelProvider === 'openai' &&
    (!selection.effort || opened.reasoningEffort === selection.effort), 'Codex 实际模型或推理等级与选择不符。')
  const sandbox = fields(opened.sandbox)
  const expected = permissionPolicy(options.mode)
  check(opened.cwd === cwd && opened.approvalPolicy === expected.approvalPolicy && sandbox.type === expected.sandboxType &&
    (options.mode === 'full' || sandbox.networkAccess !== true) &&
    (opened.approvalsReviewer === expected.approvalsReviewer || (expected.approvalsReviewer === 'user' && !opened.approvalsReviewer) ||
      (options.mode === 'review' && opened.approvalsReviewer === 'guardian_subagent')),
    'Codex 返回的实际权限与所选模式不符，已停止本轮。')
  if (options.fast) check(opened.serviceTier === 'priority', '当前账号无法使用 Fast 模式。')
  const home = process.env.CODEX_HOME || join(process.env.USERPROFILE || '', '.codex')
  const sources = opened.instructionSources ?? []
  check(Array.isArray(sources) && sources.every(file => typeof file === 'string' &&
    resolve(file).toLowerCase() === resolve(home, 'AGENTS.md').toLowerCase()), '发现额外的 Codex 指令来源。')
  const status = await rpc.request('mcpServerStatus/list', { threadId: thread.id, detail: 'toolsAndAuthOnly' })
  verifyTools(status, options.gateway)
  return thread.id
}

function historyFor(rpc: CodexRpc, threadId: string, project: AgentProject): AgentHistorySync {
  return {
    async readPage(cursor, direction = 'asc') {
      requireOwner(project, accountKey(await rpc.request('account/read', { refreshToken: false })))
      const original = await rpc.request('thread/read', { threadId })
      checkProject(fields(original.thread), project.directory, project.id, threadId)
      const page = await rpc.request('thread/turns/list', {
        threadId, itemsView: 'full', sortDirection: direction, limit: 20, ...(cursor && { cursor }),
      })
      check(Array.isArray(page.data) && (page.nextCursor == null || text(page.nextCursor)) &&
        (!cursor || cursor !== page.nextCursor), 'Codex 历史分页异常。')
      const turns = []
      const unsuccessful: string[] = []
      for (const row of page.data.map(fields)) {
        if (row.status === 'inProgress') throw new AgentProblem(409, '另一端仍在生成回复，请稍后同步。')
        if (row.status === 'failed' || row.status === 'interrupted') {
          if (text(row.id)) unsuccessful.push(text(row.id))
          continue
        }
        check(row.status === 'completed', 'Codex 回合状态不明，请稍后同步。')
        check(typeof row.id === 'string' && Array.isArray(row.items), 'Codex 历史回合不完整。')
        const messages: AgentHistoryTurn['messages'] = []
        for (const item of row.items.map(fields)) {
          if (item.type === 'userMessage' && Array.isArray(item.content)) {
            const body = item.content.map(fields).filter(part => part.type === 'text' && typeof part.text === 'string')
              .map(part => part.text).join('')
            if (body) messages.push({ role: 'user', text: body,
              ...(text(item.clientId) && { clientMessageId: text(item.clientId) }) })
          } else if (item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer') && typeof item.text === 'string') {
            messages.push({ role: 'assistant', text: item.text })
          }
        }
        turns.push({ id: row.id, messages })
      }
      return { turns, nextCursor: text(page.nextCursor) || undefined, ...(unsuccessful.length && { unsuccessful }) }
    },
  }
}

interface Runtime {
  find: () => Promise<string | undefined>
  connect: typeof connect
}

export function createCodexProvider(runtime: Runtime = { find: findCodex, connect }): AgentProvider {
  async function launch(signal?: AbortSignal, options?: AgentOpen) {
    signal?.throwIfAborted()
    const exe = await runtime.find()
    if (!exe) return
    const base = await realpath(tmpdir())
    const root = await mkdtemp(join(base, 'zhimo-codex-'))
    const cwd = options?.project?.directory ?? join(root, 'workspace')
    let rpc: CodexRpc | undefined
    let cleanup: Promise<void> | undefined
    async function release() {
      signal?.removeEventListener('abort', abort)
      await rpc?.close()
      if (dirname(root) === base && basename(root).startsWith('zhimo-codex-')) {
        await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
      }
    }
    function dispose() { return cleanup ??= release() }
    function abort() { void rpc?.close() }
    try {
      if (!options?.project) await mkdir(cwd)
      signal?.throwIfAborted()
      // Keep the native catalog and index. thread/start controls persistence independently.
      const env = codexEnvironment()
      if (options?.gateway?.channel) env.ZHIMO_MCP_CHANNEL = options.gateway.channel
      rpc = runtime.connect(exe, launchArgs(root, false, options?.selection.model, options?.mode), cwd, env)
      signal?.addEventListener('abort', abort, { once: true })
      const info = await catalog(rpc)
      return { rpc, cwd, info, dispose, detach: () => signal?.removeEventListener('abort', abort) }
    } catch (error) {
      await dispose()
      if (error instanceof AgentProblem) throw error
      throw new AgentProblem(502, '本机 Codex 连接失败，请检查安装版本和登录状态。')
    }
  }

  return {
    id: 'codex',
    environmentKey: createHash('sha256').update(resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
      .toLowerCase()).digest('hex'),
    async bindProject(binding, signal) {
      const runtime = await launch(signal)
      if (!runtime) throw new AgentProblem(404, '未找到本机 Codex。')
      const { rpc, info, dispose } = runtime
      try {
        requireOwner(binding, info.accountKey)
        let { id } = binding
        if (id === undefined) {
          try {
            const created = await rpc.request('project/create', {
              idempotencyKey: binding.key, name: binding.name, roots: [{ path: binding.directory }],
            })
            id = text(fields(created.project).id)
            check(id, 'Codex 没有返回项目编号，请重新打开知墨项目。')
          } catch (error) {
            if (!(error instanceof ProjectUnsupported)) throw error
            id = null
          }
        }
        const project = { id, directory: binding.directory, accountKey: binding.accountKey }
        await verifyRoot(rpc, project)
        return project
      } finally { await dispose() }
    },
    async readHistory(project, threadId, read, signal) {
      const runtime = await launch(signal)
      if (!runtime) throw new AgentProblem(404, '未找到本机 Codex。')
      try {
        requireOwner(project, runtime.info.accountKey)
        await verifyRoot(runtime.rpc, project)
        return await read(historyFor(runtime.rpc, threadId, project))
      } finally { await runtime.dispose() }
    },
    async discover(signal) {
      const runtime = await launch(signal)
      if (!runtime) return { state: 'missing' }
      await runtime.dispose()
      return runtime.info
    },
    async open(options) {
      const runtime = await launch(options.signal, options)
      if (!runtime) throw new AgentProblem(404, '未找到本机 Codex。')
      const { rpc, info, cwd, dispose, detach } = runtime
      try {
        if (options.project) {
          requireOwner(options.project, info.accountKey)
          await verifyRoot(rpc, options.project)
        }
        const selection = validateSelection(info, options.selection, options.fast)
        const threadId = await openThread(rpc, cwd, options, selection)
        options.signal?.throwIfAborted()
        detach()
        const history = options.project && !options.temporary ? historyFor(rpc, threadId, options.project) : undefined
        const session = codexSession(rpc, threadId, selection, dispose, history, !options.threadId ? options.title : undefined,
          (choice, fast) => validateSelection(info, choice, fast))
        if (options.approve && options.mode === 'ask') {
          const approve = options.approve
          const patches = new Map<string, string>()
          rpc.events.on('notification', (method, params) => {
            if (params.threadId !== threadId || params.turnId !== session.activeTurnId) return
            const item = fields(params.item)
            const id = text(params.itemId ?? item.id)
            if (!id) return
            if (method === 'item/completed') {
              patches.delete(id)
              return
            }
            const changes = method === 'item/fileChange/patchUpdated' ? params.changes
              : method === 'item/started' && item.type === 'fileChange' ? item.changes : undefined
            if (!Array.isArray(changes) || patches.size >= 128 && !patches.has(id)) return
            patches.delete(id)
            if (changes.length > 100) return
            const paths = changes.map(change => {
              const file = fields(change)
              const destination = text(fields(file.kind).move_path)
              return [text(file.path), destination].filter(Boolean).join(' → ')
            }).filter(Boolean).join('\n')
            if (paths && paths.length <= 12000) patches.set(id, paths)
          })
          rpc.handleApproval = (method, params) => {
            if (params.threadId !== threadId || !session.activeTurnId || params.turnId !== session.activeTurnId) return
            const kind = method === 'item/commandExecution/requestApproval' ? 'command'
              : method === 'item/fileChange/requestApproval' ? 'file'
                : method === 'item/permissions/requestApproval' ? 'permissions' : undefined
            if (!kind) return
            const detail = kind === 'command' ? [text(params.cwd), text(params.command),
              params.networkApprovalContext && JSON.stringify(params.networkApprovalContext),
              params.additionalPermissions && JSON.stringify(params.additionalPermissions)].filter(Boolean).join('\n')
              : kind === 'permissions' ? JSON.stringify(params.permissions)
                : [patches.get(text(params.itemId)), text(params.grantRoot)].filter(Boolean).join('\n')
            const canApprove = detail && detail.length <= 16000 &&
              (!Array.isArray(params.availableDecisions) || params.availableDecisions.includes('accept'))
            const pending = canApprove ? approve({ id: randomUUID(), turnId: session.activeTurnId,
              kind, detail, reason: text(params.reason).slice(0, 2000) }) : Promise.resolve(false)
            return pending.then(allow => kind === 'permissions'
              ? { permissions: allow ? params.permissions : {}, scope: 'turn' }
              : { decision: allow ? 'accept' : 'decline' })
          }
        }
        const project = options.project
        if (project) session.verifyOwner = async () => {
          const account = await rpc.request('account/read', { refreshToken: false })
            .catch(() => { throw new AgentProblem(409, '无法核对本机 Codex 登录。') })
          requireOwner(project, accountKey(account))
          await verifyRoot(rpc, project)
        }
        return session
      } catch (error) {
        await dispose()
        if (error instanceof AgentProblem) throw error
        throw new AgentProblem(502, 'Codex 无法打开会话，请检查本机配置或会话占用情况。')
      }
    },
  }
}
