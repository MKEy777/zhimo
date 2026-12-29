import type { NoteTarget, ReadingTarget } from './location.js'
import type { Citation, Passage, ReaderGroup } from './types.js'

/** Ordered UTF-16 slices of the current edition, including both partially selected ends. */
export interface PassageRange {
  parts: Passage[]
}

export interface PreferenceEntry {
  id: string
  scope: 'group' | 'global'
  text: string
  enabled: boolean
  revision: number
}

export interface GroupMap {
  title: string
  summary: string
  books: { id: string; title: string; author: string; role: string; sourceIds: string[] }[]
  chapters: { id: string; title: string; questions: string[] }[]
  concepts: { id: string; title: string; bookId: string }[]
  gaps: string[]
}

export interface SourceImageRef {
  sourceId: string
  page?: number
  /** Index among local illustrations in the EPUB section containing block. */
  block?: number
  image?: number
}

export interface ArtifactGraph {
  nodes: { id: string; label: string; target?: ReadingTarget; citationId?: string }[]
  edges: { from: string; to: string; label?: string }[]
}

export interface ReportGraph extends ArtifactGraph {
  title: string
}

export type ArtifactContent =
  | { kind: 'markdown' | 'math' | 'mermaid'; text: string }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'graph'; graph: ArtifactGraph }
  | { kind: 'image'; image: SourceImageRef }

export interface Artifact {
  id: string
  title: string
  content: ArtifactContent
  citations: string[]
  range?: PassageRange
}

export interface AgentAction {
  id: string
  label: string
  status: 'pending' | 'applied' | 'undone'
  description?: string
  canUndo?: boolean
  target?: ReadingTarget
}

export type AppDestination = 'settings' | 'commission' | 'tasks' | 'notes' | 'search' | 'graph' | 'backup'

export interface EvidenceLink {
  label: string
  target: ReadingTarget
}

export interface RewriteCandidate {
  range: PassageRange
  paragraphs: { text: string; citations: string[] }[]
  /** New primary-source hits from this turn, revalidated against the book at preview. */
  evidence?: Citation[]
}

export interface RewritePreview extends RewriteCandidate {
  id: string
  notes: number
  highlights: number
  terms: number
  blocked?: string
  /** Repairable evidence problem. Only echo text from the proposed replacement. */
  citationIssues?: { paragraph: number; quote?: string }[]
}

export interface RewriteResult {
  revisionId: string
  group: ReaderGroup
}

export type PersonalChange =
  | { kind: 'create_note'; body: string; tags?: string[]; targets?: NoteTarget[]; artifactId?: string }
  | { kind: 'append_note'; noteId: string; revision: number; body: string; artifactId?: string }
  | { kind: 'organize_notes'; notes: { id: string; revision: number }[]; tags?: string[]; body?: string; trash?: boolean }
  | { kind: 'save_concept'; title: string; definition: string; bookId?: string; citations?: string[]; artifactId?: string }
  | { kind: 'save_preference'; text: string; scope: 'group' | 'global' }
  | { kind: 'manage_preferences'; id: string; revision: number; text?: string; enabled?: boolean; remove?: boolean }

export interface SaveArtifact {
  opId: string
  as: 'note' | 'append' | 'concept'
  noteId?: string
  revision?: number
  title?: string
  targets?: NoteTarget[]
}
