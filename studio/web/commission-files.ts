import type { DragEvent } from 'react'
import type { AgentSelection } from '../shared/agent-provider'
import type { ResearchMode } from '../shared/research'
import type { ModelSelection } from '../shared/types'
import { commissionStorageKey } from './library'

export const ACCEPT_BOOKS = '.pdf,.epub,.html,.htm,.md,.markdown,.txt'
export type CommissionSeed = {
  files?: File[]; question?: string; selection?: ModelSelection
  fromGroupId?: string; fromGroupTitle?: string
  mode?: ResearchMode
  codex?: AgentSelection
  onCreated?: () => void
}

export type UploadIntent = { operationId: string; fileKey: string; replace?: string }
export type QueuedFile = UploadIntent & { file: File }

export function interruptedUploads(id: string): UploadIntent[] {
  try {
    const prefix = commissionStorageKey('upload', id)
    if (!prefix) return []
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).flatMap(key => {
      const value = JSON.parse(localStorage.getItem(key) ?? 'null') as UploadIntent | null
      return value ? [value] : []
    })
  } catch { return [] }
}

export function rememberUpload(id: string, { operationId, fileKey, replace }: UploadIntent) {
  const prefix = commissionStorageKey('upload', id)
  if (!prefix) return
  try { localStorage.setItem(prefix + operationId, JSON.stringify({ operationId, fileKey, replace })) }
  catch { /* The in-memory upload queue can still retry. */ }
}

export function forgetUpload(id: string, { operationId }: UploadIntent) {
  const prefix = commissionStorageKey('upload', id)
  if (!prefix) return
  try { localStorage.removeItem(prefix + operationId) }
  catch { /* Nothing to clear if browser storage is unavailable. */ }
}

export function queueFiles(files: File[], replace?: string, pending: UploadIntent[] = []): QueuedFile[] {
  return files.map(file => {
    const fileKey = JSON.stringify([file.name, file.size, file.lastModified])
    const previous = pending.findIndex(item => item.fileKey === fileKey && item.replace === replace)
    const operationId = previous < 0 ? crypto.randomUUID() : pending.splice(previous, 1)[0].operationId
    return { file, operationId, fileKey, replace }
  })
}

const currentBook = '(?:(?:当前)?这(?:本|部)(?:读本|书|原著)?|这(?:套|组|几本)(?:书|原著)?|(?:当前|本)(?:读本|书组|原著|书))'
const startJob = '(?:发起|创建|新建|开始|另开|开)'
const deliverable = '(?:研究报告|综合读本|精读读本|研究委托)'
const produce = '(?:做(?:成)?|写|生成|编(?:成|出)?|整理成|产出)(?:一?[份部个本])?'
const endCommand = '[。！!？? ]*$'
const manner = '(?:深入|深度|重度|系统(?:地)?|全文|全本|完整)?'
const readBook = `${manner}(?:研究|通读|精读)`
const researchRequests = [
  `^${readBook}(?:一下)?${currentBook}(?:的?(?:全书|全文|原著|全部内容|内容)|一遍)?(?:[，,、 ]*(?:并)?${produce}${deliverable})?${endCommand}`,
  `^把${currentBook}${readBook}(?:一遍)?(?:[，,、 ]*(?:并)?${produce}${deliverable})?${endCommand}`,
  `^(?:以|用|拿|把|对|基于|围绕)${currentBook}(?:的原著)?(?:为(?:基础|材料|主题|依据))?[，, ]*(?:${startJob}(?:一?个)?(?:研究)?委托|${produce}(?:${deliverable}|深度研究|重度研究|轻量研究))${endCommand}`,
  `^${produce}(?:关于)?${currentBook}的${deliverable}${endCommand}`,
  `^${startJob}(?:一?个)?(?:研究)?委托[^。；;\\n]{0,30}(?:研究|精读|通读)${currentBook}${endCommand}`,
].map(pattern => new RegExp(pattern, 'u'))

/** Match explicit requests for a deliverable or to start a research job on the current book. */
export function requestsBookResearch(message: string) {
  const text = message.trim().replace(/^(?:(?:我想请你|我想(?:让你)?|我要(?:你)?|我希望(?:你)?|能不能|可不可以|可以|能否|能|麻烦(?:你)?|请(?:你)?|帮我|给我|为我)\s*)+/u, '')
  return researchRequests.some(pattern => pattern.test(text))
}

export function preferredResearchMode(message: string): ResearchMode | undefined {
  if (/轻量(?:研究|报告)|快速研究|撰写(?:一份)?研究报告/u.test(message)) return 'light'
  if (/(?:深[度入]|重度)(?:研[究读]|精读|通读)|通读|精读|全文|全本|全书|综合读本/u.test(message)) return 'deep'
}

export function allowBookDrop(event: DragEvent) {
  if (event.dataTransfer.types.includes('Files')) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
}

export function filesFromDrop(event: DragEvent) {
  const files = Array.from(event.dataTransfer.files)
  if (files.length) { event.preventDefault(); event.stopPropagation() }
  return files
}
