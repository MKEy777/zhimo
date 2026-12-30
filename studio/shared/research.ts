export type ResearchMode = 'light' | 'deep'
export type ResearchRole = 'supervisor' | 'researcher' | 'rereader' | 'synthesizer' | 'lexicographer'
  | 'comparator' | 'planner' | 'writer' | 'reviewer' | 'repairer' | 'editor'

export interface SkillInfo {
  name: 'light-research' | 'deep-distillation'
  mode: ResearchMode
  description: string
  version: string
}

export interface ResearchTask {
  id: string
  parentId?: string
  dependsOn?: string[]
  role: ResearchRole
  stage: 'outline' | 'evidence' | 'link' | 'write' | 'verify' | 'publish'
  label: string
  bookId?: string
  sectionId?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'skipped' | 'paused' | 'cancelled'
  attempts: number
  usage: number
  error?: string
}

export interface ResearchTaskSummary {
  total: number
  counts: Partial<Record<ResearchTask['status'], number>>
  active: ResearchTask[]
  history: ResearchTask[]
  parents: Record<string, string>
}

export interface ResearchActivity {
  at: number
  taskId: string
  message: string
  kind: 'start' | 'tool' | 'complete' | 'retry' | 'repair' | 'gap' | 'pause' | 'cancel'
}

/** Counts refer to UTF-16 characters in distinct source ranges, excluding overlaps. */
export interface BookCoverage {
  sources?: { sourceId: string; title: string; auxiliary: boolean; read: number; reread: number; total: number; excluded: number }[]
  bookId: string
  title: string
  scope: 'full' | 'excerpt' | 'unknown'
  total: number
  read: number
  reread: number
  excluded: number
  claims: number
  covered: number
  concepts: number
  gaps: string[]
}

/** Structural location of an approved question, independent of claim coverage. */
export interface TopicLocation {
  question: string
  section: string
  chapterId: string
  headingId: string
  argumentIds: string[]
  hasGaps: boolean
}

export interface ResearchCoverage {
  distillation?: import('./archive.js').DistillationCoverage
  books: BookCoverage[]
  topics?: TopicLocation[]
  gaps: string[]
  incomplete: boolean
  /** Before compilation the scanner counts all observations, not just core claims. */
  coreOnly?: boolean
}

/** A book's gap may also appear in an aggregate checkpoint with its title
 * attached. Keep a single line per book and preserve distinct global issues. */
export function coverageGaps(coverage: ResearchCoverage) {
  const variants = new Set<string>()
  const byBook = coverage.books.flatMap(book => book.gaps.map(gap => {
    const prefix = `《${book.title}》`
    variants.add(gap)
    variants.add(prefix + gap)
    const text = gap.includes(prefix) ? gap : prefix + gap
    variants.add(text)
    return text
  }))
  const general = [...new Set(coverage.gaps.filter(gap => !variants.has(gap)))]
  return { general, all: [...new Set([...byBook, ...general])] }
}
