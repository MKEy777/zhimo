import type { DatabaseSync } from 'node:sqlite'
import type { AgentPreferences, AgentRequest, Passage, ReadingBundle } from '../../shared/types.js'
import type { PassageRange } from '../../shared/workbench.js'
import { AgentProblem } from './problem.js'
import { resolveTurnNotePermission, type TurnNotePermission } from '../reading-agent/privacy.js'
import { analyzeTurnIntents, validateReadingSelection, type TurnIntentAnalysis, type ValidatedSelection } from '../reading-agent/selection.js'

export interface ReadingTurnRequest {
  question: string
  intent: 'ask' | 'rewrite'
  chapterId?: string
  passage?: Passage
  range?: PassageRange
  noteIds?: string[]
  includeHistory?: boolean
  includeNotes?: boolean
}

export interface ReadingTurnPlan {
  temporary: boolean
  selection: ValidatedSelection
  notePermission: TurnNotePermission
  intents: TurnIntentAnalysis
  lines: string[]
}

export function planReadingTurn(input: {
  db: DatabaseSync
  bundle: ReadingBundle
  saved: AgentPreferences
  request: ReadingTurnRequest
}): ReadingTurnPlan {
  const { db, bundle, saved, request } = input
  const requested = request.includeNotes === false ? undefined : request.noteIds
  const selection = validateReadingSelection(bundle, {
    question: request.question,
    intent: request.intent,
    chapterId: request.chapterId,
    passage: request.passage,
    range: request.range,
  } satisfies Omit<AgentRequest, 'context'>, { allowStructuredRewrite: true })
  const intents = analyzeTurnIntents({
    question: request.question, intent: request.intent, range: request.range, passage: request.passage, noteIds: requested,
  })
  const notePermission = resolveTurnNotePermission({
    db, groupId: bundle.group.id, savedPrefs: saved,
    context: {
      lookup: saved.lookup,
      includeHistory: request.includeHistory !== false,
      includeNotes: request.includeNotes,
      includePreferences: false,
    },
    explicitNoteRead: intents.explicitNoteRead,
    requestedNoteIds: requested,
  })
  if (requested?.length && notePermission.attachedIds.size !== new Set(requested).size) {
    throw new AgentProblem(409, '附加的笔记已失效，请重新选择。')
  }
  const lines = []
  if (selection.parts.length) {
    lines.push('本轮用户附加的选区已由知墨按当前正文核对。只讨论这些文字，不要改写未选中的正文。')
    lines.push(selection.parts.map(part => part.part.text).join('\n'))
  }
  if (notePermission.attachedIds.size) {
    lines.push('本轮授权的普通笔记只属于这个临时回合。不要写入项目记忆，也不要假定下一轮仍可读取。')
    for (const note of notePermission.attachedNotes) lines.push('笔记 ' + note.id + '：' + note.body)
  }
  if (request.includeHistory === false) lines.push('用户关闭了历史上下文。只根据本轮问题和已授权材料回答。')
  return {
    temporary: notePermission.canSearch || notePermission.attachedIds.size > 0 || request.includeHistory === false,
    selection, notePermission, intents, lines,
  }
}
