import type {
  AnnotationConflictBody,
  AnnotationDeleteResponse,
  AnnotationDetailResponse,
  AnnotationEmptyTrashResponse,
  AnnotationExportRequest,
  AnnotationListFilter,
  AnnotationListResponse,
  AnnotationMarksResponse,
  AnnotationMutationResponse,
  AnnotationRecord,
  CreateAnnotationInput,
  EmptyTrashInput,
  ReattachAnnotationInput,
  RevisionOpInput,
  UpdateAnnotationInput,
} from '../../shared/annotations'
import { groupApi, request } from '../api'
import { bindLibrary, identifyLibrary } from '../library'

export class AnnotationConflictError extends Error {
  readonly status = 409
  readonly current?: AnnotationRecord

  constructor(message: string, current?: AnnotationRecord) {
    super(message)
    this.name = 'AnnotationConflictError'
    this.current = current
  }
}

async function rawJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  headers.set('X-Zhimo', 'studio')
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  bindLibrary(headers)
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' })
  identifyLibrary(response)
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | ({ error?: string; code?: string; current?: AnnotationRecord } & Partial<AnnotationConflictBody>)
      | null
    const message = body?.error || `知墨服务暂时无法完成此操作（${response.status}）。`
    if (response.status === 409 && body?.code === 'CONFLICT') {
      throw new AnnotationConflictError(message, body.current)
    }
    throw new Error(message)
  }
  return response.json() as Promise<T>
}

const baseUrl = (groupId: string) => `${groupApi(groupId)}/annotations`

export function fetchAnnotations(
  groupId: string,
  filter: AnnotationListFilter = {},
  signal?: AbortSignal,
): Promise<AnnotationListResponse> {
  const params = new URLSearchParams()
  if (filter.scope) params.set('scope', filter.scope)
  if (filter.kind && filter.kind !== 'all') params.set('kind', filter.kind)
  if (filter.bookId) params.set('bookId', filter.bookId)
  if (filter.chapterId) params.set('chapterId', filter.chapterId)
  if (filter.tag) params.set('tag', filter.tag)
  if (filter.color) params.set('color', filter.color)
  if (filter.status && filter.status !== 'all') params.set('status', filter.status)
  if (filter.timeRange && filter.timeRange !== 'all') params.set('timeRange', filter.timeRange)
  if (filter.since !== undefined) params.set('since', String(filter.since))
  if (filter.ids && filter.ids.length) params.set('ids', filter.ids.join(','))
  if (filter.sort) params.set('sort', filter.sort)
  const qs = params.toString()
  return rawJson<AnnotationListResponse>(`${baseUrl(groupId)}${qs ? `?${qs}` : ''}`, { signal })
}

export function fetchMarks(groupId: string, signal?: AbortSignal): Promise<AnnotationMarksResponse> {
  return rawJson<AnnotationMarksResponse>(`${baseUrl(groupId)}/marks`, { signal })
}

export function fetchAnnotationDetail(
  groupId: string,
  id: string,
  signal?: AbortSignal,
): Promise<AnnotationDetailResponse> {
  return rawJson<AnnotationDetailResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}`, { signal })
}

export function createAnnotationApi(
  groupId: string,
  input: CreateAnnotationInput,
  signal?: AbortSignal,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(baseUrl(groupId), {
    method: 'POST',
    body: JSON.stringify(input),
    signal,
  })
}

export function updateAnnotationApi(
  groupId: string,
  id: string,
  input: UpdateAnnotationInput,
  signal?: AbortSignal,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
    signal,
  })
}

export function trashAnnotationApi(
  groupId: string,
  id: string,
  input: RevisionOpInput,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}/trash`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function restoreAnnotationApi(
  groupId: string,
  id: string,
  input: RevisionOpInput,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function detachAnnotationApi(
  groupId: string,
  id: string,
  input: RevisionOpInput,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}/detach`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function reattachAnnotationApi(
  groupId: string,
  id: string,
  input: ReattachAnnotationInput,
): Promise<AnnotationMutationResponse> {
  return rawJson<AnnotationMutationResponse>(`${baseUrl(groupId)}/${encodeURIComponent(id)}/reattach`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function deleteAnnotationApi(
  groupId: string,
  id: string,
  input: { opId?: string; revision?: number } = {},
): Promise<AnnotationDeleteResponse> {
  const params = new URLSearchParams()
  if (input.revision !== undefined) params.set('revision', String(input.revision))
  if (input.opId) params.set('opId', input.opId)
  const qs = params.toString()
  return rawJson<AnnotationDeleteResponse>(
    `${baseUrl(groupId)}/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`,
    { method: 'DELETE' },
  )
}

export function emptyTrashApi(
  groupId: string,
  input: EmptyTrashInput = {},
): Promise<AnnotationEmptyTrashResponse> {
  return rawJson<AnnotationEmptyTrashResponse>(`${baseUrl(groupId)}/trash/empty`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function exportAnnotationsApi(
  groupId: string,
  payload: AnnotationExportRequest,
): Promise<{ blob: Blob; filename: string; count: number }> {
  const response = await request(`${baseUrl(groupId)}/export`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  const disposition = response.headers.get('content-disposition') || ''
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  const plainMatch = disposition.match(/filename="([^"]+)"/i)
  const filename = utf8Match
    ? decodeURIComponent(utf8Match[1])
    : plainMatch?.[1] || (payload.format === 'json' ? 'annotations.json' : 'annotations.md')
  const count = Number(response.headers.get('x-zhimo-export-count') || 0)
  const blob = await response.blob()
  return { blob, filename, count }
}
