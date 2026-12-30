import type { ResearchDetail, ResearchIndex, ResearchKind } from '../shared/archive'
import { api, groupApi, request } from './api'
import { downloadFileName, safeDownloadTitle } from './research-archive-model'

export function researchCollectionPath(groupId: string) {
  return `${groupApi(groupId)}/research`
}

export function fetchResearchIndex(groupId: string, signal?: AbortSignal) {
  return api<ResearchIndex>(researchCollectionPath(groupId), { signal })
}

export function fetchResearchDetail(groupId: string, kind: ResearchKind, entryId: string, signal?: AbortSignal) {
  const path = `${researchCollectionPath(groupId)}/${encodeURIComponent(kind)}/${encodeURIComponent(entryId)}`
  return api<ResearchDetail>(path, { signal })
}

export async function downloadResearch(
  groupId: string,
  entry?: { kind: ResearchKind; id: string; title: string },
) {
  const path = entry
    ? `${researchCollectionPath(groupId)}/export?kind=${encodeURIComponent(entry.kind)}&entryId=${encodeURIComponent(entry.id)}`
    : `${researchCollectionPath(groupId)}/export`
  const response = await request(path)
  const blob = await response.blob()
  const fallback = entry ? safeDownloadTitle(entry.title, 'md') : '研究资料.zip'
  const filename = downloadFileName(response.headers.get('Content-Disposition'), fallback)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
