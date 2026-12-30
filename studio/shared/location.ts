import type { ResearchKind } from './archive.js'
import type { ReaderGroup, ReadingBundle } from './types.js'

/** Group-scoped targets. All offsets address the original UTF-16 text. */
export type TextTarget =
  | { kind: 'reader'; chapterId: string; blockId: string; from: number; to: number; text: string }
  | { kind: 'source'; sourceId: string; block: number; from: number; to: number; text: string }
export type NoteTarget = TextTarget | { kind: 'concept'; conceptId: string } |
  { kind: 'block'; chapterId: string; blockId: string }
export type ResearchTarget = { kind: 'research'; entryId: string; researchKind: ResearchKind }
export type ReadingTarget = NoteTarget | { kind: 'note'; id: string } | ResearchTarget

export interface NoteSearchRow {
  id: string
  body: string
  excerpt: string
  tags: string[]
  revision: number
}

export interface ReaderMark {
  id: string
  atEnd?: boolean
  chapterId: string
  blockId: string
  from: number
  to: number
  color: string
  kind: 'highlight' | 'note'
}

export interface ReaderPanelProps {
  group: ReaderGroup
  visible: boolean
  onClose(): void
  onVisit(target: ReadingTarget): void
}

export interface NotebookProps extends ReaderPanelProps {
  onAttach?(noteId: string): void
  onSource?(id: string): void
  intent?: { action: 'open' | 'note' | 'highlight' | 'list'; target?: NoteTarget; targets?: NoteTarget[]; ids?: string[]; serial: number }
  highlight?: { opId: string; target: NoteTarget; targets?: NoteTarget[] }
  onHighlightDone?(opId: string): void
  onMarks(marks: ReaderMark[]): void
  onChanged(): void
}

export interface SearchProps extends ReaderPanelProps {
  revision: number
}

export type GetBundle = (groupId: string) => ReadingBundle | undefined

export function validRange(value: string, from: number, to: number, selected: string) {
  const boundary = (pos: number) => !(pos > 0 && pos < value.length &&
    /[\uD800-\uDBFF]/.test(value[pos - 1]) && /[\uDC00-\uDFFF]/.test(value[pos]))
  return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to > from &&
    to <= value.length && boundary(from) && boundary(to) && value.slice(from, to) === selected
}
