// Bind a tab and its unsaved local drafts to the library that supplied its first response.
let library = ''
export function identifyLibrary(response: Response) {
  const id = response.headers.get('X-Zhimo-Library')
  if (id && !library) library = id
}
export function libraryId() { return library || 'original' }
export function bindLibrary(headers: Headers) {
  if (library) headers.set('X-Zhimo-Library', library)
}
