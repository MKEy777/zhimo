// Lock the tab to the navigation that supplied its page, even before the first API response.
function navigationIdentity() {
  const entry = globalThis.performance?.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  return {
    library: entry?.serverTiming?.find(value => value.name === 'zhimo-library')?.description,
    instance: entry?.serverTiming?.find(value => value.name === 'zhimo-instance')?.description,
  }
}

const identity = navigationIdentity()

export function identifyLibrary(response: Response) {
  if (identity.library || identity.instance || !response.ok) return
  identity.library = response.headers.get('X-Zhimo-Library') || undefined
  identity.instance = response.headers.get('X-Zhimo-Instance') || undefined
}

export function libraryId() { return identity.library }

// A restored library can contain the same commission IDs as the original.
// Wait for a library identity before persisting or replaying browser-side state.
export function commissionStorageKey(kind: 'draft' | 'upload', id: string) {
  if (identity.library) return `zhimo:commission:${kind}:${encodeURIComponent(identity.library)}:${encodeURIComponent(id)}:`
}

export function bindLibrary(headers: Headers) {
  if (identity.library) headers.set('X-Zhimo-Library', identity.library)
  if (identity.instance) headers.set('X-Zhimo-Instance', identity.instance)
}
