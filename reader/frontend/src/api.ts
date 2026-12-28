const token = document.querySelector<HTMLMetaElement>('meta[name="zhimo-token"]')!.content

export class RequestError extends Error {
  constructor(public status:number,message:string) { super(message) }
}

export async function request(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  headers.set('X-Zhimo', token)
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, { ...options, headers })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new RequestError(response.status,typeof error.detail === 'string' ? error.detail : '请求失败，请检查运行状态。')
  }
  return response
}

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await request(path, options)
  if (response.status === 204) return undefined as T
  return response.json()
}

export const send = <T = any>(path: string, body: unknown, method = 'POST', extra: RequestInit = {}) =>
  api<T>(path, { method, body: JSON.stringify(body), ...extra })

export async function download(path: string, filename: string, options: RequestInit = {}) {
  const response = await request(path, options)
  const url = URL.createObjectURL(await response.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

type FilePicker = (options: {
  suggestedName: string
  types: {description: string; accept: Record<string, string[]>}[]
}) => Promise<FileSystemFileHandle>

export const savePicker = (window as Window & {showSaveFilePicker?: FilePicker}).showSaveFilePicker?.bind(window)

export async function exportNotes(items: {id:string; updated?:number; private?:boolean}[], flush: () => Promise<void>, chooseFile = false) {
  const path = '/api/export/markdown'
  const name = '知墨笔记.md'
  const selection=items.map(n=>({id:n.id,updated:n.updated ?? null,private:!!n.private}))
  const options = {method:'POST', body:JSON.stringify(selection)}
  // Request the user's choice while the original click is still active.
  let handle: FileSystemFileHandle | undefined
  if (chooseFile && savePicker) {
    try {
      handle = await savePicker({suggestedName:name, types:[{description:'Markdown 笔记', accept:{'text/markdown':['.md']}}]})
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      throw error
    }
  }
  await flush()
  if (!handle) return download(path, name, options)
  const data = await (await request(path, options)).blob()
  const file = await handle.createWritable()
  try {
    await file.write(data)
    await file.close()
  } catch (error) {
    await file.abort().catch(()=>{})
    throw error
  }
}
