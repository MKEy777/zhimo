import type { CompositionContext, Manuscript } from '../../shared/commission.js'
import type { BookCoverage, ResearchCoverage, ResearchRole, ResearchTask } from '../../shared/research.js'
import type { Book, Citation, ReadingBundle } from '../../shared/types.js'
import type { Settings } from '../commission/model.js'
import type { Job, Store } from '../commission/store.js'

export interface RuntimeOptions {
  codex?: import('../commission/codex.js').CodexWork
  store: Store
  job: Job
  settings: Settings
  directory: string
  ctx: CompositionContext
  signal: AbortSignal
  notify: () => void
  instructions: (role: ResearchRole) => string
}

export interface UnitSpec extends Omit<ResearchTask, 'status' | 'attempts' | 'usage' | 'error'> {
  /** Stable inputs for replay, scoped by the runtime to the approved plan, sources, model and skill. */
  input?: unknown
  /** Optional tighter allowance for Pi tool follow-ups across one attempt. */
  toolRounds?: number
}

export interface ResearchRun {
  ctx: CompositionContext
  signal: AbortSignal
  /** Run a JSON-serializable unit. Only use the callback context for model requests. */
  unit<T>(spec: UnitSpec, execute: (ctx: CompositionContext, attempt: number) => Promise<T>): Promise<T>
  coverage(value: ResearchCoverage): void
}

/** Recoverable evidence gaps are distinct from cancellation, unresolved payments and service failures. */
export class UnitExhausted extends Error {}

export interface Claim {
  id: string
  bookId: string
  topic: string
  proposition: string
  premises: string[]
  argument: string
  scope: string
  counter?: string
  voice: 'author' | 'reported' | 'gloss'
  speaker?: string
  citations: string[]
  sourceUnitIds: string[]
  core: boolean
}

export interface BookPack {
  book: Book
  thesis: string
  overview: string
  argumentSpine: string[]
  claims: Claim[]
  glossary: { title: string; definition: string; aliases: string[]; citations: string[] }[]
  openQuestions: string[]
  citations: Citation[]
  coverage: BookCoverage
  notes?: { title: string; text: string; citations: string[] }[]
}

export interface ReadingResult {
  books: Book[]
  sources: Manuscript[]
  packs: BookPack[]
  coverage: ResearchCoverage
}

export interface ResearchResult {
  bundle: ReadingBundle
  coverage: ResearchCoverage
}
