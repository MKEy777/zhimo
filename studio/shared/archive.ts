import type { Citation } from './types.js'

export type ResearchKind = 'book' | 'concept' | 'topic' | 'overview'
export interface ResearchLine {
  text: string
  citations: string[]
  claimIds?: string[]
  findingId?: string
  gap?: boolean
}
export interface ResearchEntry {
  id: string
  kind: ResearchKind
  title: string
  bookIds: string[]
  sections: { title: string; lines: ResearchLine[] }[]
  related: string[]
  // Links describe the published edition. Reader edits may supersede them.
  locations: { chapterId: string; blockId: string }[]
}
export interface ArgumentStep extends ResearchLine { claimIds: string[] }
export interface ReusableFramework extends ArgumentStep { name: string }
export interface DeepBookNote extends ResearchEntry {
  kind: 'book'
  steps: ArgumentStep[]
  frameworks: ReusableFramework[]
}
export interface ConceptSynthesis extends ResearchEntry {
  kind: 'concept'
  senseIds: string[]
}
export type FindingType = '支持' | '修正' | '冲突' | '延伸' | '不可比' | '未决' | '因果' | '前提' | '辨析'
export interface CrossBookFinding {
  id: string
  left: string
  right: string
  leftRef: string
  rightRef: string
  type: FindingType
  explanation: string
  topicId: string
  adopted: boolean
}
export interface TopicSynthesis extends ResearchEntry {
  kind: 'topic'
  findingIds: string[]
}
export interface DistillationCoverage {
  core: number
  complete: number
  written: number
  checked: number
  candidates: number
  processed: number
  findings: number
  bilateral: number
  unresolved: number
}
export interface ResearchArchive {
  version: 1
  claims?: { id: string; bookId: string; core: boolean; citations: string[]; proposition: string }[]
  entries: (DeepBookNote | ConceptSynthesis | TopicSynthesis | ResearchEntry)[]
  findings: CrossBookFinding[]
  citations: Record<string, Citation>
  coverage: DistillationCoverage
}
export type ResearchIndex = Pick<ResearchArchive, 'version' | 'coverage'> & {
  entries: (Pick<ResearchEntry, 'id' | 'kind' | 'title' | 'bookIds' | 'related'> & { senseIds?: string[] })[]
  findings: CrossBookFinding[]
}
export interface ResearchDetail { entry: ResearchEntry; citations: Record<string, Citation> }

