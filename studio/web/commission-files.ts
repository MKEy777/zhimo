import type { DragEvent } from 'react'
import type { ModelSelection } from '../shared/types'

export const ACCEPT_BOOKS = '.pdf,.epub,.html,.htm,.md,.markdown,.txt'
export type CommissionSeed = { files?: File[]; question?: string; selection?: ModelSelection }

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
