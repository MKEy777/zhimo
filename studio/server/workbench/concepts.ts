import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Concept, ReadingBundle } from '../../shared/types.js'
import { AgentProblem } from '../agent/problem.js'
import { assertNoControlChars, assertNoRawSecret, hasTable } from './schema.js'

export const MAX_CONCEPT_TITLE_LENGTH = 120
export const MAX_CONCEPT_DEFINITION_LENGTH = 4000

export interface PersonalConceptRow {
  group_id: string
  id: string
  title: string
  definition: string
  book_id: string
  citations_json: string
  artifact_id: string
  revision: number
  created_at: number
  updated_at: number
}

export function isAnchoredCitation(bundle: ReadingBundle, citationId: string): boolean {
  const citation = bundle.group.citations[citationId]
  if (!citation || citation.id !== citationId) return false
  const source = bundle.sources.find(item => item.id === citation.sourceId)
  if (!source || source.bookId !== citation.bookId) return false
  if (!Number.isSafeInteger(citation.block) || citation.block < 0 || citation.block >= source.blocks.length) {
    return false
  }
  const text = source.blocks[citation.block].text
  return (
    Number.isSafeInteger(citation.offset) &&
    citation.offset >= 0 &&
    citation.quote.trim().length > 0 &&
    text.startsWith(citation.quote, citation.offset)
  )
}

function parseStoredCitations(bundle: ReadingBundle, rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string' || seen.has(item)) continue
      if (bundle.group.citations[item]) {
        seen.add(item)
        out.push(item)
      }
    }
    return out
  } catch {
    return []
  }
}

function rowToConcept(bundle: ReadingBundle, row: PersonalConceptRow): Concept {
  const concept: Concept = {
    id: row.id,
    personal: true,
    title: row.title,
    aliases: [],
    bookId: row.book_id,
    definition: row.definition,
    citations: parseStoredCitations(bundle, row.citations_json),
    links: [],
  }
  if (row.artifact_id) concept.artifactId = row.artifact_id
  return concept
}

/**
 * Attaches active personal supplementary concept cards onto bundle.group.concepts
 * above the published layer without mutating or removing published concepts.
 * Safe on legacy DBs without workbench_concept; idempotent; never opens a transaction.
 */
export function installPersonalConcepts(db: DatabaseSync, bundle: ReadingBundle): void {
  const published = bundle.group.concepts.filter(item => !item.personal)
  if (!hasTable(db, 'workbench_concept')) {
    if (published.length !== bundle.group.concepts.length) {
      bundle.group.concepts = published
    }
    return
  }

  const rows = db
    .prepare(
      `SELECT * FROM workbench_concept
       WHERE group_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(bundle.group.id) as unknown as PersonalConceptRow[]

  const publishedIds = new Set(published.map(item => item.id))
  const personal = rows
    .filter(row => !publishedIds.has(row.id))
    .map(row => rowToConcept(bundle, row))

  bundle.group.concepts = [...published, ...personal]
}

export interface ValidatedPersonalConceptInput {
  title: string
  definition: string
  bookId: string
  citations: string[]
  artifactId: string
}

export function validatePersonalConceptInput(
  db: DatabaseSync,
  bundle: ReadingBundle,
  input: {
    title: string
    definition: string
    bookId?: string
    citations?: string[]
    artifactId?: string
  },
): ValidatedPersonalConceptInput {
  const title = input.title.trim()
  if (!title) throw new AgentProblem(422, '词卡标题不能为空。')
  if (title.length > MAX_CONCEPT_TITLE_LENGTH) {
    throw new AgentProblem(422, `词卡标题不能超过 ${MAX_CONCEPT_TITLE_LENGTH} 个字符。`)
  }
  assertNoControlChars(title, '词卡标题包含无效控制字符。')
  assertNoRawSecret(title, '词卡标题')

  const definition = input.definition.trim()
  if (!definition) throw new AgentProblem(422, '词卡释义不能为空。')
  if (definition.length > MAX_CONCEPT_DEFINITION_LENGTH) {
    throw new AgentProblem(422, `词卡释义不能超过 ${MAX_CONCEPT_DEFINITION_LENGTH} 个字符。`)
  }
  assertNoControlChars(definition, '词卡释义包含无效控制字符。')
  assertNoRawSecret(definition, '词卡释义')

  const citations: string[] = []
  const seen = new Set<string>()
  for (const rawCid of input.citations ?? []) {
    const cid = rawCid.trim()
    if (!cid || seen.has(cid)) continue
    if (!isAnchoredCitation(bundle, cid)) {
      throw new AgentProblem(422, `词卡引用了当前书组中无效的出处（${cid}）。`)
    }
    seen.add(cid)
    citations.push(cid)
    if (citations.length > 50) throw new AgentProblem(422, '词卡引文数量过多。')
  }

  let bookId = ''
  if (input.bookId !== undefined && input.bookId.trim() !== '') {
    const candidate = input.bookId.trim()
    if (!bundle.group.books.some(book => book.id === candidate)) {
      throw new AgentProblem(422, '词卡所属书目不在当前书组中。')
    }
    bookId = candidate
  } else {
    const citeBooks = new Set(
      citations
        .map(cid => bundle.group.citations[cid]?.bookId)
        .filter((id): id is string => Boolean(id)),
    )
    if (citeBooks.size === 1) {
      bookId = [...citeBooks][0]
    } else if (bundle.group.books.length === 1) {
      bookId = bundle.group.books[0].id
    }
  }

  let artifactId = ''
  if (input.artifactId !== undefined && input.artifactId.trim() !== '') {
    const candidate = input.artifactId.trim()
    const found =
      hasTable(db, 'agent_artifact') &&
      db
        .prepare('SELECT 1 FROM agent_artifact WHERE group_id = ? AND id = ?')
        .get(bundle.group.id, candidate)
    if (!found) {
      throw new AgentProblem(404, '关联的展示对象不存在于当前书组。')
    }
    artifactId = candidate
  }

  return { title, definition, bookId, citations, artifactId }
}

export function insertPersonalConceptRow(
  db: DatabaseSync,
  groupId: string,
  validated: ValidatedPersonalConceptInput,
): PersonalConceptRow {
  const id = `pc-${randomUUID()}`
  const now = Date.now()
  db.prepare(
    `INSERT INTO workbench_concept
      (group_id, id, title, definition, book_id, citations_json, artifact_id, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    groupId,
    id,
    validated.title,
    validated.definition,
    validated.bookId,
    JSON.stringify(validated.citations),
    validated.artifactId,
    now,
    now,
  )
  return {
    group_id: groupId,
    id,
    title: validated.title,
    definition: validated.definition,
    book_id: validated.bookId,
    citations_json: JSON.stringify(validated.citations),
    artifact_id: validated.artifactId,
    revision: 1,
    created_at: now,
    updated_at: now,
  }
}

export function deletePersonalConceptRow(
  db: DatabaseSync,
  groupId: string,
  conceptId: string,
  expectedRevision: number,
): void {
  const existing = db
    .prepare('SELECT revision FROM workbench_concept WHERE group_id = ? AND id = ?')
    .get(groupId, conceptId) as { revision: number } | undefined
  if (!existing) {
    throw new AgentProblem(409, '该个人词卡已被移除，无法撤销。')
  }
  if (Number(existing.revision) !== expectedRevision) {
    throw new AgentProblem(409, '该个人词卡已被修改，无法自动撤销。')
  }
  db.prepare('DELETE FROM workbench_concept WHERE group_id = ? AND id = ?').run(groupId, conceptId)
}

export function deleteGroupPersonalConcepts(db: DatabaseSync, groupId: string): void {
  if (!hasTable(db, 'workbench_concept')) return
  db.prepare('DELETE FROM workbench_concept WHERE group_id = ?').run(groupId)
}
