import { AgentProblem } from './problem.js'
import type { AgentHistorySync, AgentHistoryTurn } from './provider.js'

const MAX_PAGES = 1024
const MAX_TURNS = 1024

const EMPTY_ID = '历史中出现空的回合编号。已保留本地记录，请重新打开会话后再同步。'
const INCONSISTENT = '历史中出现内容不一致的重复回合。已保留本地记录，请重新打开会话后再同步。'
const DISORDERED = '历史分页出现乱序重叠。已保留本地记录，请重新打开会话后再同步。'
const CURSOR_LOOP = '历史分页游标发生循环。已保留本地记录，请重新打开会话后再同步。'
const TOO_LARGE = '待同步的历史超过可恢复上限。已保留本地记录，请重新打开会话后再同步。'
const MISSING_ANCHOR = '找不到已保存的最新回合。已保留本地记录，请重新打开会话后再同步。'

function conflict(message: string): never {
  throw new AgentProblem(409, message)
}

function sameTurn(left: AgentHistoryTurn, right: AgentHistoryTurn) {
  if (left.messages.length !== right.messages.length) return false
  return left.messages.every((message, index) => {
    const other = right.messages[index]
    return message.role === other.role && message.text === other.text && message.clientMessageId === other.clientMessageId
  })
}

function rejectSeen(turn: AgentHistoryTurn, prior: AgentHistoryTurn): never {
  conflict(sameTurn(turn, prior) ? DISORDERED : INCONSISTENT)
}

function requireId(turn: AgentHistoryTurn | undefined) {
  if (!turn || typeof turn.id !== 'string' || !turn.id.trim()) conflict(EMPTY_ID)
  return turn
}

// Pages arrive newest-first. An identical suffix/prefix at the page edge is the
// inclusive cursor item; anything else overlapping is a broken transcript.
function boundary(previous: AgentHistoryTurn[], turns: AgentHistoryTurn[], seen: Map<string, AgentHistoryTurn>) {
  const head = turns[0]
  if (!head?.id || !previous.length || !seen.has(head.id)) return 0
  const start = previous.findIndex(item => item.id === head.id)
  if (start < 0) rejectSeen(head, seen.get(head.id)!)
  let index = 0
  while (index < turns.length && start + index < previous.length && turns[index]?.id === previous[start + index].id) {
    const incoming = requireId(turns[index])
    if (!sameTurn(incoming, previous[start + index])) conflict(INCONSISTENT)
    index += 1
  }
  if (start + index !== previous.length) conflict(DISORDERED)
  return index
}

export async function catchUp(history: AgentHistorySync, anchor?: string, signal?: AbortSignal): Promise<AgentHistoryTurn[]> {
  const cursors = new Set<string | undefined>()
  const seen = new Map<string, AgentHistoryTurn>()
  const newer: AgentHistoryTurn[] = []
  let cursor: string | undefined
  let previous: AgentHistoryTurn[] = []

  for (;;) {
    signal?.throwIfAborted()
    if (cursors.has(cursor)) conflict(CURSOR_LOOP)
    if (cursors.size >= MAX_PAGES) conflict(TOO_LARGE)
    cursors.add(cursor)
    const page = await history.readPage(cursor, 'desc')
    signal?.throwIfAborted()
    if (!Array.isArray(page.turns)) conflict(DISORDERED)
    const offset = boundary(previous, page.turns, seen)
    let anchored = false
    for (let index = offset; index < page.turns.length; index += 1) {
      const turn = requireId(page.turns[index])
      const prior = seen.get(turn.id)
      if (prior) rejectSeen(turn, prior)
      if (anchor !== undefined && turn.id === anchor) {
        anchored = true
        break
      }
      if (newer.length >= MAX_TURNS) conflict(TOO_LARGE)
      seen.set(turn.id, turn)
      newer.push(turn)
    }
    if (anchored || !page.nextCursor) {
      if (anchor !== undefined && !anchored) conflict(MISSING_ANCHOR)
      break
    }
    previous = page.turns
    cursor = page.nextCursor
  }

  signal?.throwIfAborted()
  return newer.toReversed()
}
