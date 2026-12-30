import type { Book, ModelSelection, ReadingBundle, SourceDocument } from './types.js'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { ResearchMode, SkillInfo } from './research.js'
import type { AgentSelection } from './agent-provider.js'

export function manuscriptLimitMiB(format: string) {
  return format === 'pdf' ? 512 : format === 'epub' ? 256 : 32
}

export type SourceBlock = SourceDocument['blocks'][number]
export type Manuscript = Omit<SourceDocument, 'blocks'> & { blocks: SourceBlock[] }
export type Issue = {
  id: string
  kind: 'ocr' | 'quality' | 'missing' | 'blank' | 'duplicate' | 'invalid'
  message: string
  page?: number
  decision?: 'ocr' | 'skip' | 'keep'
}
export type Inspection = {
  title: string
  author: string
  format: string
  pages?: number
  blocks: SourceBlock[]
  issues: Issue[]
}
export type Material = Book & {
  name: string
  format: string
  status: 'inspecting' | 'ready' | 'error' | 'skipped'
  pages?: number
  characters: number
  issues: Issue[]
  recognized: number[]
}

/** A page can have both a suspicious printed number and an OCR recommendation. */
export function selectedOcrPages(book: Material) {
  const pages = new Set<number>()
  if (book.status === 'skipped') return pages
  for (const issue of book.issues) {
    if (issue.page && issue.decision === 'ocr') pages.add(issue.page)
  }
  for (const issue of book.issues) {
    if (issue.page && issue.decision === 'skip') pages.delete(issue.page)
  }
  return pages
}
export interface BookAssignment {
  /** The primary file supplies the logical book ID. Other files keep their own source IDs. */
  bookId: string
  role: string
  title?: string
  author?: string
  sourceIds?: string[]
  auxiliaryIds?: string[]
  scope?: 'full' | 'excerpt' | 'unknown'
}
export interface Outline {
  title: string
  question: string
  books: BookAssignment[]
  sections: { title: string; question: string; bookIds?: string[] }[]
}
export type CommissionStage = 'inspect' | 'ocr' | 'outline' | 'evidence' | 'write' | 'link' | 'verify' | 'publish'
export type CommissionStatus = 'draft' | 'preparing' | 'needs_material' | 'needs_confirmation' | 'running' | 'paused' | 'needs_review' | 'published' | 'cancelled'
export interface CommissionDraft {
  codex?: AgentSelection
  title: string
  question: string
  mode: ResearchMode
  selection?: ModelSelection
}

/** An interface origin is enough to identify the service without exposing a private route. */
export function serviceOrigin(address?: string) {
  try {
    const url = new URL(address ?? '')
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch { /* An invalid or unset address has no displayable origin. */ }
}

export interface Commission {
  codex?: AgentSelection
  estimatedTokens?: [number, number]
  tokenEstimateBasis?: { sourceCharacters: number; sections: number; calls: number; usageBeforeResearch: number }
  usageIncomplete?: boolean
  failedBooks?: string[]
  skippedBooks?: string[]
  id: string
  mode?: ResearchMode
  format?: 'report' | 'reader'
  skill?: SkillInfo
  incomplete?: boolean
  gaps?: string[]
  title: string
  revision: number
  draftRevision?: number
  status: CommissionStatus
  stage: CommissionStage
  materials: Material[]
  question: string
  selection?: ModelSelection
  outline?: Outline
  outlineVersion?: string
  estimatedMinutes?: [number, number]
  planModel?: { name: string; origin?: string; thinking: ModelSelection['thinking'] }
  planRevisions?: number
  ocrSummary?: { processed: number; reused: number }
  detail: string
  error?: string
  usage: number
  completed: number
  total: number
  review?: {
    section: number
    paragraphs: string[]
    gaps: string[]
    autoRepairs: number
    findings?: { label: string; reason: string; excerpt?: string; repairNote?: string }[]
  }
}
export type CommissionAction =
  | { action: 'rename'; title: string }
  | ({ action: 'updateDraft' } & CommissionDraft)
  | { action: 'remove' | 'retryBook'; bookId: string }
  | { action: 'decide'; bookId: string; issueId: string; decision: 'ocr' | 'skip' | 'keep' }
  | { action: 'outline'; question: string; selection?: ModelSelection; mode?: ResearchMode }
  | { action: 'revise'; feedback: string; question?: string }
  | { action: 'updatePlan'; outlineVersion: string; outline: Outline }
  | { action: 'confirm'; outlineVersion: string }
  | { action: 'retryResearchBook' | 'skipResearchBook'; bookId: string }
  | { action: 'pause' | 'resume' | 'cancel' | 'accept' | 'retry' | 'edit' | 'discard' }
export type MaterialPreview = { start: number; total: number; blocks: SourceBlock[] }
export interface CompositionContext {
  id: string
  question: string
  books: Book[]
  sources: Manuscript[]
  maxInputChars: number
  maxTokens: number
  complete(system: string, prompt: string, researchBookId?: string, tools?: ToolDefinition[]): Promise<string>
  search(bookId: string, query: string, limit: number): Promise<number[]>
}
export type Publication = ReadingBundle
