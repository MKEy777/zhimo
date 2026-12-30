import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { sampleBundle } from '../../server/sample.ts'

const projectName = '知墨 P8.0'
const threadName = '知墨双书精读 · 借力与解惑'
const task = '请用知墨的书组地图找到《劝学》“善假于物”和《师说》“解惑”的出处，再逐条调用原文回查。每本书各选一条，列出工具返回的 citationId、完整原句，并用一句话比较。'
const followUp = '接力核对：请仅根据上轮回复列出两本书的 citationId，保留原拼写，无需查书。'

function check(condition, reason) {
  if (!condition) throw new Error(reason)
}

function answerOf(items) {
  const message = items.findLast(item => item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer'))
  check(typeof message?.text === 'string', '缺少最终答复。')
  return message.text
}

function hasId(answer, id) {
  return answer.match(/[A-Za-z0-9_-]+/g)?.includes(id)
}

function toolData(call) {
  const parts = call.result?.content
  const text = Array.isArray(parts) && parts.find(part => part?.type === 'text')?.text
  check(call.status === 'completed' && !call.error && !call.result?.isError &&
    typeof text === 'string' && text, '工具缺少成功回执。')
  try { return JSON.parse(text) } catch { throw new Error('工具返回值不可解析。') }
}

// Only count tool events belonging to this turn. A successful host-side tool test proves no model activity.
export function verifyReading(items) {
  const sample = sampleBundle()
  const allowed = new Set()
  const found = new Map()
  const calls = []
  let lastTool = -1
  for (const [index, item] of items.entries()) {
    if (item.type !== 'mcpToolCall') continue
    lastTool = index
    check(item.server === 'zhimo_p80', '读书回合调用了未授权的 MCP 服务。')
    calls.push(item.tool)
    const data = toolData(item)
    if (item.tool === 'get_group_map') {
      check(Array.isArray(data?.concepts), '书组地图缺少概念。')
      for (const concept of data.concepts) {
        check(Array.isArray(concept?.references), '书组地图缺少引文列表。')
        for (const ref of concept.references) {
          const id = ref?.citationId
          check(typeof id === 'string' && Object.hasOwn(sample.group.citations, id) &&
            (!concept.bookId || sample.group.citations[id].bookId === concept.bookId),
          '地图包含越界或错书的引文编号。')
          allowed.add(id)
        }
      }
      continue
    }
    check(item.tool === 'find_source' && allowed.has(item.arguments?.citationId), '查引文前需先从地图获得编号。')
    const id = item.arguments.citationId
    const expected = sample.group.citations[id]
    const actual = data?.[0]
    const source = sample.sources.find(doc => doc.id === expected?.sourceId)
    check(Array.isArray(data) && data.length === 1 && expected && source && actual?.citationId === id &&
      actual.bookId === expected.bookId && source.bookId === expected.bookId &&
      actual.sourceId === expected.sourceId && actual.block === expected.block && actual.offset === expected.offset &&
      actual.quote === expected.quote && source.blocks[expected.block].text.startsWith(actual.quote, actual.offset),
    '回查结果与公版原文位置不符。')
    found.set(id, expected)
  }
  const answer = answerOf(items.slice(lastTool + 1))
  const citations = [...found.values()].filter(cite => hasId(answer, cite.id) && answer.includes(cite.quote))
  // Follow the two concepts named by the prompt. Either registered passage for
  // 善假于物 is valid, but an unrelated passage from the same book isn't.
  const requested = ['善假于物', '解惑'].map(title => sample.group.concepts.find(concept => concept.title === title))
  check(requested.every(concept => citations.some(cite =>
    concept?.bookId === cite.bookId && concept.citations.includes(cite.id))),
    '缺少两书的已回查引文或答复未带回原句及编号。')
  return { calls, citations: citations.map(cite => cite.id) }
}

async function runTurn(rpc, threadId, model, prompt, clientUserMessageId) {
  const done = Promise.withResolvers()
  const closed = () => done.reject(new Error('回合中途断开，请检查已保存的会话。'))
  const observe = (method, params) => {
    if (params?.threadId !== threadId) return
    if (method === 'model/rerouted') done.reject(new Error('模型发生切换，终止本次验证。'))
    if (method === 'turn/completed') done.resolve(params.turn)
  }
  rpc.events.on('notification', observe)
  rpc.events.once('closed', closed)
  const timer = setTimeout(() => done.reject(new Error('等待回合结束超时，结果待核对。')), 180000)
  try {
    const [reply, turn] = await Promise.all([
      rpc.request('turn/start', { threadId, model, clientUserMessageId, input: [{ type: 'text', text: prompt }] }),
      done.promise,
    ])
    check(turn.id === reply.turn.id && turn.status === 'completed', '模型回合未成功完成。')
    check(!rpc.deniedRequests, '模型请求了额外权限。')
    return turn.id
  } finally {
    clearTimeout(timer)
    rpc.events.off('notification', observe)
    rpc.events.off('closed', closed)
  }
}

async function checkThread(rpc, opened, settings, desktop, sampleServer, toolNames) {
  check(opened.thread.ephemeral === false && opened.cwd === settings.cwd &&
    opened.model === settings.model && opened.modelProvider === 'openai' && opened.approvalPolicy === 'never' &&
    opened.sandbox?.type === 'readOnly' && opened.sandbox.networkAccess !== true,
  '持久会话的目录、模型或权限不符。')
  const home = process.env.CODEX_HOME || join(process.env.USERPROFILE, '.codex')
  for (const file of opened.instructionSources ?? []) {
    check(resolve(file).toLowerCase() === resolve(home, 'AGENTS.md').toLowerCase(),
      '出现额外的指令来源，停止发送试读内容。')
  }
  const list = await rpc.request('mcpServerStatus/list', { threadId: opened.thread.id, detail: 'toolsAndAuthOnly' })
  check(!list.nextCursor && Array.isArray(list.data), '无法核对当前线程的工具清单。')
  const active = list.data.filter(server =>
    server.runtimeStatus !== 'disabled' || Object.keys(server.tools ?? {}).length)
  if (desktop) check(!active.length, '桌面端会话仍可调用 MCP。')
  else check(active.length === 1 && active[0].name === sampleServer && active[0].runtimeStatus === 'connected' &&
    Object.keys(active[0].tools).sort().join() === toolNames.join(), '授权工具与线程清单不符。')
}

async function history(rpc, state) {
  const { thread } = await rpc.request('thread/read', { threadId: state.threadId })
  check(thread.id === state.threadId && thread.projectId === state.projectId, '首轮后项目归属尚未确认。')
  const page = await rpc.request('thread/turns/list', {
    threadId: state.threadId, itemsView: 'full', sortDirection: 'asc', limit: 10,
  })
  check(!page.nextCursor, '试读线程发生了额外变化。')
  return state.retriedTurn ? page.data.filter(turn => turn.id !== state.retriedTurn) : page.data
}

async function listedThread(rpc, state, cwd) {
  const projects = await rpc.request('project/list', { limit: 100 })
  check(projects.data.some(project => project.id === state.projectId && project.name === projectName),
    '项目列表中未找到试读项目。')
  const threads = await rpc.request('thread/list', {
    projectId: state.projectId, includedThreadIds: [state.threadId], limit: 100,
  })
  const thread = threads.data.find(item => item.id === state.threadId)
  check(thread && thread.projectId === state.projectId && thread.cwd === cwd && thread.name === threadName,
    '项目会话列表中的工作目录、名称或归属不匹配。')
  return thread
}

function userText(turn, requestId) {
  const messages = turn.items.filter(item => item.type === 'userMessage')
  check(messages.length === 1 && (!requestId || messages[0].clientId === requestId), '用户消息与发送记录不符。')
  return messages[0].content.filter(part => part.type === 'text').map(part => part.text).join('')
}

export async function liveProbe({ mode, rpc, account, settings, current, sampleServer, toolNames }) {
  const identity = account.userId || account.account.email
  check(identity && !current.openai_base_url && current.skills?.include_instructions === false &&
    current.chatgpt_base_url?.replace(/\/$/, '') === 'https://chatgpt.com/backend-api',
  '账号或官方服务配置不符合实测条件。')
  const accountKey = createHash('sha256').update(identity).digest('hex')
  const path = join(dirname(settings.cwd), 'probe.json')
  const previous = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const state = previous ? JSON.parse(previous) : { accountKey, key: randomUUID() }
  check(state.accountKey === accountKey, '账号已变化，停止交接。')
  const save = async () => {
    const tmp = path + '.' + randomUUID()
    await writeFile(tmp, JSON.stringify(state), { flag: 'wx' })
    await rename(tmp, path)
  }
  if (!previous) {
    check(mode === 'live', '请先建立公版精读会话。')
    await writeFile(path, JSON.stringify(state), { flag: 'wx' })
  }
  if (!state.projectId) {
    check(mode === 'live', '试读项目创建尚未完成。')
    const { project } = await rpc.request('project/create', {
      idempotencyKey: state.key, name: projectName, roots: [{ path: settings.cwd }],
    })
    state.projectId = project.id
    await save()
  }
  const { project } = await rpc.request('project/read', { projectId: state.projectId })
  check(project.id === state.projectId && project.name === projectName && project.roots[0]?.path === settings.cwd,
    '项目目录或名称已变化。')
  const open = async () => {
    const models = await rpc.request('model/list', { modelProvider: 'openai', includeHidden: true, limit: 120 })
    check(models.data.some(item => item.model === settings.model), '本机 Codex 未提供 6 Luna。')
    const opened = state.threadId
      ? await rpc.request('thread/resume', { ...settings, threadId: state.threadId, excludeTurns: true })
      : await rpc.request('thread/start', {
        ...settings, projectId: state.projectId, threadSource: 'user', allowProviderModelFallback: false,
      })
    check(opened.thread.projectId === state.projectId && (!state.threadId || opened.thread.id === state.threadId),
      '原生项目与线程不匹配。')
    await checkThread(rpc, opened, settings, mode === 'desktop', sampleServer, toolNames)
    return opened.thread
  }
  if (mode === 'retry') {
    check(state.threadId && !state.firstTurn && !state.retriedTurn, '没有可重试的精读请求。')
    const prior = await history(rpc, state)
    check(prior.length === 1 && prior[0].status === 'completed' && state.receiptId &&
      userText(prior[0], state.receiptId) === task && !prior[0].items.some(i => i.type === 'mcpToolCall'),
    '上一回合未结束、请求不匹配或已调用工具，停止重试。')
    state.retriedTurn = prior[0].id
  }
  const startReading = (mode === 'live' && !state.threadId) || mode === 'retry'
  if (startReading) {
    state.receiptId = randomUUID()
    const thread = await open()
    state.threadId = thread.id
    await save()
    state.firstTurn = await runTurn(rpc, thread.id, settings.model, task, state.receiptId)
  }
  check(state.threadId, '尚未建立试读会话。')
  let turns = await history(rpc, state)
  check(turns[0]?.status === 'completed' && (!state.firstTurn || turns[0].id === state.firstTurn) &&
    userText(turns[0], state.receiptId) === task,
    '首次请求结果不明，已暂停，避免重复调用。')
  const reading = verifyReading(turns[0].items)
  if ((mode === 'live' || mode === 'retry') && !state.reading) {
    await rpc.request('thread/name/set', { threadId: state.threadId, name: threadName })
    state.reading = reading
    state.firstTurn = turns[0].id
    await save()
  }
  let listed = await listedThread(rpc, state, settings.cwd)
  const startFollowUp = mode === 'desktop' && turns.length === 1
  if (startFollowUp) {
    check(!state.followUp, '已有待核对的接力请求。')
    const thread = await open()
    check((await history(rpc, state)).length === 1, '已有其他客户端续聊，请先核对历史。')
    state.followUp = randomUUID()
    await save()
    state.secondTurn = await runTurn(rpc, thread.id, settings.model, followUp, state.followUp)
    await save()
    turns = await history(rpc, state)
    listed = await listedThread(rpc, state, settings.cwd)
    check(turns.length === 2, '接力结果尚未完整写入或出现额外回合。')
  }
  if (startReading || startFollowUp) check(listed.model === settings.model, '保存的模型与 6 Luna 不符。')
  const result = {
    project: project.name, thread: listed.name, ...reading, turns: turns.length,
    priorAttempts: state.retriedTurn ? 1 : 0, lastModel: listed.model,
  }
  if (turns.length >= 2) {
    const next = turns[1]
    const question = userText(next, state.followUp)
    check(next.status === 'completed' && next.id !== turns[0].id && (!state.secondTurn || next.id === state.secondTurn)
      && (state.followUp ? question === followUp : question.includes('citationId'))
      && !next.items.some(item => item.type === 'mcpToolCall')
      && reading.citations.every(id => !hasId(question, id) && hasId(answerOf(next.items), id)),
    '续聊的编号、回合或工具边界未通过核验。')
    result.followUp = state.followUp ? 'desktop-runtime' : 'external'
    if (mode === 'resume') {
      const thread = await open()
      const restored = await history(rpc, state)
      check(restored[1]?.id === next.id && userText(restored[1], state.followUp) === question &&
        answerOf(restored[1].items) === answerOf(next.items), '恢复后未读到相同的接力消息。')
      result.studioResumed = thread.id === state.threadId
      result.restoredTools = toolNames
    }
  }
  check(mode !== 'resume' || result.studioResumed, '等待桌面端完成接力。')
  return result
}
