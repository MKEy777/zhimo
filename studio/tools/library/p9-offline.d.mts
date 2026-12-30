interface CaseReport {
  id: string
  covered: number
  matrixClaims: number
  conceptMismatchRejected: number
  conceptPages: number
  sampleChapters: number[]
  sampleSources: string[]
  sampleBooks: string[]
  sample: { sourceChapter: number; sourceId: string }[]
  wrongChapterRejected: number
  wrongOffsetRejected: number
  wrongVolumeRejected: number
  wrongBookRejected: number
}
interface Simulation {
  findings: number
  gaps: number
  fetchCalls: number
}
export function auditP9(): Promise<{
  claims: number
  anchors: number
  conceptPages: number
  inBook: number
  atDeclared: number
  corrected: number
  unplaced: number
  verbatimInSource: number
  ok: boolean
  problems: unknown[]
  replay: { checked: number; gaps: number; invalid: number; fetchCalls: number; localRequests: number }
  cases: CaseReport[]
  synthesis: Simulation & {
    pairsMatchAcrossOrder: boolean
    pairsMatchWhenNamesHidden: boolean
    hiddenLeaks: string[]
    localRequests: number
    checked: number
    linkedConcepts: number
  }
  negatives: Record<string, Simulation>
}>
