import type { AnnotationRecord } from '../../shared/annotations'
import type {
  AgentAction,
  Artifact,
  GroupMap,
  PreferenceEntry,
  ReportGraph,
  SaveArtifact,
  SourceImageRef,
} from '../../shared/workbench'
import { fetchAnnotations } from '../annotations/api'
import { api, change, groupApi, request } from '../api'

export function fetchGroupMap(groupId: string, signal?: AbortSignal): Promise<GroupMap> {
  return api<GroupMap>(`${groupApi(groupId)}/map`, { signal })
}

export function fetchReportGraph(groupId: string, signal?: AbortSignal): Promise<ReportGraph> {
  return api<ReportGraph>(`${groupApi(groupId)}/report-graph`, { signal })
}

export function fetchPreferences(groupId: string, signal?: AbortSignal): Promise<PreferenceEntry[]> {
  return api<PreferenceEntry[]>(`${groupApi(groupId)}/preferences`, { signal })
}

export function createPreference(
  groupId: string,
  input: { text: string; scope: 'group' | 'global' },
): Promise<PreferenceEntry> {
  return change<PreferenceEntry>(`${groupApi(groupId)}/preferences`, 'POST', input)
}

export function updatePreference(
  groupId: string,
  entryId: string,
  input: { revision: number; enabled?: boolean; text?: string },
): Promise<PreferenceEntry> {
  return change<PreferenceEntry>(
    `${groupApi(groupId)}/preferences/${encodeURIComponent(entryId)}`,
    'PATCH',
    input,
  )
}

export function deletePreference(
  groupId: string,
  entryId: string,
  revision: number,
): Promise<{ ok: true }> {
  const qs = new URLSearchParams({ revision: String(revision) }).toString()
  return api<{ ok: true }>(
    `${groupApi(groupId)}/preferences/${encodeURIComponent(entryId)}?${qs}`,
    { method: 'DELETE' },
  )
}

export function fetchArtifact(
  groupId: string,
  artifactId: string,
  signal?: AbortSignal,
): Promise<Artifact> {
  return api<Artifact>(
    `${groupApi(groupId)}/artifacts/${encodeURIComponent(artifactId)}`,
    { signal },
  )
}

export function createMessageArtifact(
  groupId: string,
  input: { messageId: string; threadId: string },
): Promise<Artifact> {
  return change<Artifact>(`${groupApi(groupId)}/artifacts`, 'POST', input)
}

export function saveArtifactApi(
  groupId: string,
  artifactId: string,
  input: SaveArtifact,
): Promise<AgentAction> {
  return change<AgentAction>(
    `${groupApi(groupId)}/artifacts/${encodeURIComponent(artifactId)}/save`,
    'POST',
    input,
  )
}

export function confirmActionApi(
  groupId: string,
  actionId: string,
  opId: string,
): Promise<AgentAction> {
  return change<AgentAction>(
    `${groupApi(groupId)}/actions/${encodeURIComponent(actionId)}/confirm`,
    'POST',
    { opId },
  )
}

export function undoActionApi(
  groupId: string,
  actionId: string,
  opId: string,
): Promise<AgentAction> {
  return change<AgentAction>(
    `${groupApi(groupId)}/actions/${encodeURIComponent(actionId)}/undo`,
    'POST',
    { opId },
  )
}

export function fetchActionsByRequest(
  groupId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<AgentAction[]> {
  const qs = new URLSearchParams({ requestId }).toString()
  return api<AgentAction[]>(`${groupApi(groupId)}/actions?${qs}`, { signal })
}

export function illustrationUrl(groupId: string, ref: SourceImageRef): string {
  const params = new URLSearchParams()
  if (ref.page !== undefined) {
    params.set('page', String(ref.page))
  } else if (ref.block !== undefined && ref.image !== undefined) {
    params.set('block', String(ref.block))
    params.set('image', String(ref.image))
  }
  const qs = params.toString()
  return `${groupApi(groupId)}/sources/${encodeURIComponent(ref.sourceId)}/illustration${qs ? `?${qs}` : ''}`
}

export async function fetchIllustrationBlob(
  groupId: string,
  ref: SourceImageRef,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await request(illustrationUrl(groupId, ref), { signal })
  const blob = await response.blob()
  if (!blob.type.startsWith('image/') || blob.type === 'image/svg+xml') {
    throw new Error('此处的原书插图格式暂不支持显示。')
  }
  return blob
}

export async function fetchNormalNotes(
  groupId: string,
  signal?: AbortSignal,
): Promise<AnnotationRecord[]> {
  const response = await fetchAnnotations(groupId, { scope: 'normal', kind: 'note' }, signal)
  return response.items.filter(item => !item.private && !item.deletedAt)
}
