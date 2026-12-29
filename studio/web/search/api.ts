import type {
  SearchErrorBody,
  SearchFacetsResponse,
  SearchRequest,
  SearchResponse,
} from '../../shared/search'
import { bindLibrary, identifyLibrary } from '../library'

export class SearchApiError extends Error {
  readonly status: number
  readonly stale: boolean
  readonly revision?: string

  constructor(message: string, status: number, stale = false, revision?: string) {
    super(message)
    this.name = 'SearchApiError'
    this.status = status
    this.stale = stale
    this.revision = revision
  }
}

function searchBase(groupId: string): string {
  return `/api/groups/${encodeURIComponent(groupId)}/search`
}

async function parseError(response: Response): Promise<SearchApiError> {
  const body = (await response.json().catch(() => null)) as SearchErrorBody | null
  const message = body?.error || `检索请求未能完成（${response.status}）。`
  return new SearchApiError(message, response.status, Boolean(body?.stale), body?.revision)
}

export async function fetchSearch(
  groupId: string,
  payload: SearchRequest,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const headers = new Headers({
    'X-Zhimo': 'studio',
    'Content-Type': 'application/json',
  })
  bindLibrary(headers)
  const response = await fetch(searchBase(groupId), {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify(payload),
    signal,
  })
  identifyLibrary(response)
  if (!response.ok) throw await parseError(response)
  return (await response.json()) as SearchResponse
}

export async function fetchSearchFacets(
  groupId: string,
  signal?: AbortSignal,
): Promise<SearchFacetsResponse> {
  const headers = new Headers({
    'X-Zhimo': 'studio',
  })
  bindLibrary(headers)
  const response = await fetch(`${searchBase(groupId)}/facets`, {
    method: 'GET',
    headers,
    credentials: 'same-origin',
    signal,
  })
  identifyLibrary(response)
  if (!response.ok) throw await parseError(response)
  return (await response.json()) as SearchFacetsResponse
}
