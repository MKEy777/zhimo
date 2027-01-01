import type { ResearchMode } from './research.js'
import type { AgentAction, AppDestination, Artifact, EvidenceLink, PassageRange, RewritePreview } from './workbench.js'

/** IDs are opaque within one group. Text positions use UTF-16, as in DOM Range. */
export interface Book {
  id: string
  title: string
  author: string
}
export interface Citation {
  id: string
  bookId: string
  label: string
  quote: string
  sourceId: string
  block: number
  offset: number
}
export interface Concept {
  id: string
  personal?: boolean
  artifactId?: string
  title: string
  aliases: string[]
  bookId: string
  definition: string
  example?: string
  distinction?: string
  citations: string[]
  links: { to: string; type: string; citations?: string[]; explanation?: string; directed?: boolean }[]
}
export interface Paragraph {
  id: string
  kind: 'p' | 'h2' | 'h3' | 'quote' | 'list' | 'table'
  text: string
  markdown?: string
  /** Ordered, non-overlapping spans measured on text. Multiple IDs invite disambiguation. */
  terms: { from: number; to: number; ids: string[] }[]
  citations: string[]
  /** An editorial change already incorporated into this published edition. */
  revised?: boolean
  /** Only a reader's saved replacement with a corresponding undo record. */
  edited?: boolean
  rewriteId?: string
  annotated?: boolean
}
export interface Chapter {
  id: string
  title: string
  blocks: Paragraph[]
}
export interface ReadingPosition {
  chapterId: string
  blockId: string
  offset: number
  percent: number
  /** Vertical offset of the addressed block or character within the reader, in CSS pixels. */
  relativeTop?: number
}
export interface GroupSummary {
  hasResearch?: boolean
  id: string
  light?: boolean
  format?: 'report' | 'reader'
  incomplete?: boolean
  gaps?: string[]
  title: string
  description: string
  sample: boolean
  books: Book[]
  chapters: { id: string; title: string }[]
  progress?: ReadingPosition
}
export interface ReaderGroup extends Omit<GroupSummary, 'chapters'> {
  workbench?: boolean
  progressAdjusted?: boolean
  chapters: Chapter[]
  topics?: import('./research.js').TopicLocation[]
  concepts: Concept[]
  citations: Record<string, Citation>
}
export interface SourceDocument {
  id: string
  title: string
  bookId: string
  blocks: { text: string; label?: string; page?: number; ocr?: boolean; cfi?: string; href?: string; line?: number }[]
}
export interface SourcePage extends Omit<SourceDocument, 'blocks'> {
  start: number
  total: number
  blocks: SourceDocument['blocks']
}
export interface ReadingBundle {
  researchArchive?: import('./archive.js').ResearchArchive
  group: ReaderGroup
  sources: SourceDocument[]
}
export interface Passage {
  chapterId: string
  blockId: string
  from: number
  to: number
  text: string
}
export interface Edit {
  chapterId: string
  blockId: string
  original: string
  replacement: string
}
export interface ModelInfo {
  baseUrl: string
  model: string
  hasKey: boolean
}
export interface ModelConfig extends Pick<ModelInfo, 'baseUrl' | 'model'> {
  key?: string
  removeKey?: boolean
}
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = typeof thinkingLevels[number]
export const modelContextPresets = [200_000, 400_000, 600_000, 800_000, 1_000_000] as const
export const defaultModelContextWindow = modelContextPresets[0]
export interface ModelCapabilities {
  name: string
  contextWindow: number
  maxTokens: number
  /** Values accepted by this service's reasoning_effort parameter. */
  levels: Partial<Record<ThinkingLevel, string>>
  defaultThinking: ThinkingLevel
  supportsImages: boolean
}
export interface ModelProfile extends ModelInfo, ModelCapabilities {
  id: string
  /** Additional models use the service profile's connection and credential. */
  serviceId?: string
  serviceDefault?: boolean
}
export interface ModelCatalog { defaultId: string; profiles: ModelProfile[] }
export interface ModelSelection { profileId: string; thinking: ThinkingLevel }
export type OcrConfig =
  | { mode: 'off' }
  | { mode: 'shared'; model: string; profileId?: string }
  | ({ mode: 'custom' } & ModelConfig)
export interface OcrInfo {
  mode: OcrConfig['mode']
  sharedModel: string
  profileId?: string
  custom: ModelInfo
}
export interface AgentPreferences {
  style: 'concise' | 'example' | 'steps'
  instructions: string
  lookup: boolean
  memory: 'auto' | 'manual' | 'off'
}
export const defaultAgentPreferences: AgentPreferences = {
  style: 'concise', instructions: '', lookup: true, memory: 'auto',
}
export interface TurnContext {
  lookup: boolean
  includeMap?: boolean
  includeNotes?: boolean
  includePosition?: boolean
  includeHistory: boolean
  includePreferences: boolean
}
export interface AgentRequest {
  question: string
  requestId?: string
  range?: PassageRange
  noteIds?: string[]
  artifactIds?: string[]
  intent: 'ask' | 'rewrite'
  research?: boolean
  context?: TurnContext
  selection?: ModelSelection
  chapterId?: string
  passage?: Passage
  threadId?: string
}
export interface Message {
  id: string
  range?: PassageRange
  artifacts?: Artifact[]
  actions?: AgentAction[]
  evidence?: EvidenceLink[]
  preview?: RewritePreview
  destination?: AppDestination
  role: 'user' | 'assistant'
  text: string
  passage?: Passage
  citations?: string[]
  replacement?: string
  research?: { mode: ResearchMode; question: string }
  usage?: number
}
export interface Thread {
  id: string
  title: string
  messages: Message[]
  compaction?: Compaction
  selection?: ModelSelection
  contextUsage?: ContextUsage
  engine?: 'api' | 'codex'
}
export interface ContextUsage {
  tokens: number
  contextWindow: number
}
export interface Compaction {
  summary: string
  turns: number
  usage?: number
}
export type AgentEvent =
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'action'; action: AgentAction }
  | { type: 'evidence'; evidence: EvidenceLink }
  | { type: 'rewrite_preview'; preview: RewritePreview }
  | { type: 'start'; threadId: string }
  | { type: 'compacted'; compaction: Compaction }
  | { type: 'step'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; message: Message; contextUsage?: ContextUsage }
  | { type: 'error'; error: string }
