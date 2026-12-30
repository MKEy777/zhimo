import type { DatabaseSync } from 'node:sqlite'
import type { Workbench } from '../contract.js'
import { hasSqlTable } from '../reading-agent/privacy.js'
import { formatArtifactForConcept, getArtifact } from '../workbench/artifacts.js'
import type { ReadingBundle } from '../../shared/types.js'
import type { AgentAction, Artifact } from '../../shared/workbench.js'

export function sessionArtifacts(db: DatabaseSync, groupId: string, sessionId: string, through = Number.MAX_SAFE_INTEGER): Artifact[] {
  if (!hasSqlTable(db, 'agent_artifact')) return []
  const rows = db.prepare(
    'SELECT id FROM agent_artifact WHERE group_id = ? AND thread_id = ? AND rowid <= ? ORDER BY created_at, rowid',
  ).all(groupId, sessionId, through) as { id: string }[]
  return rows.flatMap(row => {
    const artifact = getArtifact(db, groupId, row.id)
    return artifact ? [artifact] : []
  })
}

export function sessionActions(db: DatabaseSync, workbench: Workbench, groupId: string, sessionId: string): AgentAction[] {
  if (!hasSqlTable(db, 'workbench_action')) return []
  const deliveries = db.prepare('SELECT id FROM agent_project_delivery WHERE session = ? ORDER BY rowid').all(sessionId) as { id: string }[]
  return deliveries.flatMap(row => workbench.actions(groupId, row.id))
}

/** Save the previous turn's only table without asking the model again. */
export function previousTableReceipt(input: {
  db: DatabaseSync
  bundle: ReadingBundle
  workbench: Workbench
  sessionId: string
  requestId: string
  title?: string
}): { text: string; actions: AgentAction[] } {
  const { db, bundle, workbench, sessionId, requestId, title } = input
  const groupId = bundle.group.id
  const replay = workbench.actions(groupId, requestId)
  if (replay.length) return { text: '这次请求已有记录，请查看操作回执。', actions: replay }
  const prior = db.prepare(
    "SELECT id FROM agent_project_delivery WHERE session = ? AND state = 'completed' ORDER BY rowid DESC LIMIT 1",
  ).get(sessionId) as { id: string } | undefined
  const tables = prior ? sessionArtifacts(db, groupId, sessionId).filter(artifact => artifact.content.kind === 'table') : []
  const owned = prior
    ? tables.filter(artifact => db.prepare(
      'SELECT 1 FROM agent_artifact WHERE group_id = ? AND id = ? AND thread_id = ? AND message_id = ?',
    ).get(groupId, artifact.id, sessionId, prior.id) != null)
    : []
  if (owned.length !== 1) {
    return { text: '未找到上一轮唯一可用的表格。请打开目标表格，选择保存方式。', actions: [] }
  }
  const table = owned[0]
  const actions = [workbench.change(groupId, requestId + ':1', { kind: 'create_note', body: '', artifactId: table.id })]
  if (title) {
    actions.push(workbench.change(groupId, requestId + ':2', {
      kind: 'save_concept', title, definition: formatArtifactForConcept(bundle, table),
      artifactId: table.id, citations: table.citations,
    }))
  }
  const applied = actions.every(action => action.status === 'applied')
  const text = applied
    ? title ? '已将上一轮表格存为普通笔记，并用表格内容建立了补充概念卡。' : '已将上一轮表格存为普通笔记。'
    : '请查看各项操作回执。'
  return { text, actions }
}
