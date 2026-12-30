import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { safeSliceText } from '../../shared/annotations.js'
import { validRange, type NoteTarget, type ReadingTarget } from '../../shared/location.js'
import type { Message, Passage, ReadingBundle, SourceDocument } from '../../shared/types.js'
import type { Artifact, ArtifactContent, ArtifactGraph, PassageRange, SourceImageRef } from '../../shared/workbench.js'
import { AgentProblem } from '../agent/problem.js'
import { AnnotationProblem, validateAndBuildAnchor } from '../annotations/verify.js'
import { isAnchoredCitation } from './concepts.js'
import {
  assertNoControlChars,
  assertNoRawSecret,
  containsRawSecret,
  hasTable,
  stableJson,
  withTransaction,
} from './schema.js'

const MAX_ARTIFACT_ID_LEN = 128
const MAX_ARTIFACT_TITLE_LEN = 200
const MAX_TEXT_ARTIFACT_LEN = 200_000
const MAX_TABLE_COLUMNS = 50
const MAX_TABLE_ROWS = 2000
const MAX_TABLE_CELL_LEN = 10_000
const MAX_GRAPH_NODES = 500
const MAX_GRAPH_EDGES = 2000
const MAX_RANGE_PARTS = 200
const MAX_RANGE_CHARS = 12_000
const MAX_CITATIONS = 200

const idSchema = z.string().trim().min(1).max(256)

const passageSchema = z
  .object({
    chapterId: idSchema,
    blockId: idSchema,
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    text: z.string().min(1).max(MAX_RANGE_CHARS),
  })
  .strict()

export const passageRangeSchema = z
  .object({
    parts: z.array(passageSchema).min(1).max(MAX_RANGE_PARTS),
  })
  .strict()

const readerTargetSchema = z
  .object({
    kind: z.literal('reader'),
    chapterId: idSchema,
    blockId: idSchema,
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    text: z.string().min(1).max(MAX_RANGE_CHARS),
  })
  .strict()

const sourceTargetSchema = z
  .object({
    kind: z.literal('source'),
    sourceId: idSchema,
    block: z.number().int().nonnegative(),
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    text: z.string().min(1).max(MAX_RANGE_CHARS),
  })
  .strict()

const conceptTargetSchema = z
  .object({
    kind: z.literal('concept'),
    conceptId: idSchema,
  })
  .strict()

const blockTargetSchema = z
  .object({
    kind: z.literal('block'),
    chapterId: idSchema,
    blockId: idSchema,
  })
  .strict()

const noteTargetRefSchema = z
  .object({
    kind: z.literal('note'),
    id: idSchema,
  })
  .strict()

export const noteTargetSchema = z.discriminatedUnion('kind', [
  readerTargetSchema,
  sourceTargetSchema,
  conceptTargetSchema,
  blockTargetSchema,
])

const readingTargetSchema = z.discriminatedUnion('kind', [
  readerTargetSchema,
  sourceTargetSchema,
  conceptTargetSchema,
  blockTargetSchema,
  noteTargetRefSchema,
  z.object({
    kind: z.literal('research'),
    entryId: idSchema,
    researchKind: z.enum(['book', 'concept', 'topic', 'overview']),
  }).strict(),
])

const sourceImageRefSchema = z
  .object({
    sourceId: idSchema,
    page: z.number().int().positive().optional(),
    block: z.number().int().nonnegative().optional(),
    image: z.number().int().nonnegative().max(10_000).optional(),
  })
  .strict()

const graphNodeSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(300),
    target: readingTargetSchema.optional(),
    citationId: idSchema.optional(),
  })
  .strict()

const graphEdgeSchema = z
  .object({
    from: z.string().trim().min(1).max(128),
    to: z.string().trim().min(1).max(128),
    label: z.string().trim().max(200).optional(),
  })
  .strict()

const artifactGraphSchema = z
  .object({
    nodes: z.array(graphNodeSchema).min(1).max(MAX_GRAPH_NODES),
    edges: z.array(graphEdgeSchema).max(MAX_GRAPH_EDGES),
  })
  .strict()

const artifactContentSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.enum(['markdown', 'math', 'mermaid']),
      text: z.string().min(1).max(MAX_TEXT_ARTIFACT_LEN),
    })
    .strict(),
  z
    .object({
      kind: z.literal('table'),
      columns: z.array(z.string().trim().min(1).max(200)).min(1).max(MAX_TABLE_COLUMNS),
      rows: z.array(z.array(z.string().max(MAX_TABLE_CELL_LEN))).max(MAX_TABLE_ROWS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('graph'),
      graph: artifactGraphSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('image'),
      image: sourceImageRefSchema,
    })
    .strict(),
])

const artifactSchema = z
  .object({
    id: z.string().trim().min(1).max(MAX_ARTIFACT_ID_LEN),
    title: z.string().trim().min(1).max(MAX_ARTIFACT_TITLE_LEN),
    content: artifactContentSchema,
    citations: z.array(idSchema).max(MAX_CITATIONS),
    range: passageRangeSchema.optional(),
  })
  .strict()

interface ArtifactRow {
  group_id: string
  id: string
  thread_id: string
  message_id: string
  title: string
  kind: ArtifactContent['kind']
  value: string
  created_at: number
}

export function isOrdinaryActiveNote(db: DatabaseSync, groupId: string, noteId: string): boolean {
  if (!hasTable(db, 'annotation')) return false
  const row = db
    .prepare(
      `SELECT 1 FROM annotation
       WHERE group_id = ? AND id = ? AND kind = 'note' AND private = 0 AND deleted_at IS NULL`,
    )
    .get(groupId, noteId)
  return Boolean(row)
}

function validateReadingTarget(db: DatabaseSync, bundle: ReadingBundle, target: ReadingTarget): void {
  if (target.kind === 'research') {
    if (!bundle.researchArchive?.entries.some(entry => entry.id === target.entryId && entry.kind === target.researchKind)) {
      throw new AgentProblem(422, '展示对象引用的研究资料不在当前书组。')
    }
    return
  }
  if (target.kind === 'note') {
    if (!isOrdinaryActiveNote(db, bundle.group.id, target.id)) {
      throw new AgentProblem(422, '展示对象节点引用了当前书组中不可访问的笔记。')
    }
    return
  }
  try {
    validateAndBuildAnchor(bundle, target)
  } catch (error) {
    if (error instanceof AnnotationProblem) {
      throw new AgentProblem(422, error.message)
    }
    throw error
  }
}

function resolveMaxPdfPage(db: DatabaseSync, groupId: string, source: SourceDocument): number {
  let maxPage = 0
  for (const block of source.blocks) {
    if (typeof block.page === 'number' && Number.isSafeInteger(block.page) && block.page > maxPage) {
      maxPage = block.page
    }
  }
  if (hasTable(db, 'commission')) {
    const row = db.prepare('SELECT state FROM commission WHERE id = ?').get(groupId) as
      | { state: string }
      | undefined
    if (row) {
      try {
        const job = JSON.parse(String(row.state)) as {
          materials?: { id?: string; format?: string; pages?: number }[]
        }
        const match = job.materials?.find(
          item => item.format === 'pdf' && (item.id === source.id || item.id === source.bookId),
        )
        if (match && typeof match.pages === 'number' && match.pages > maxPage) {
          maxPage = match.pages
        }
      } catch {
        // Ignore malformed commission JSON; rely on source blocks.
      }
    }
  }
  return maxPage
}

function validateSourceImageRef(db: DatabaseSync, bundle: ReadingBundle, image: SourceImageRef): SourceImageRef {
  const source = bundle.sources.find(item => item.id === image.sourceId)
  if (!source) {
    throw new AgentProblem(422, '展示对象引用的原著资源不存在于当前书组。')
  }

  const hasPage = image.page !== undefined
  const hasBlock = image.block !== undefined
  const hasImage = image.image !== undefined

  if (hasPage && !hasBlock && !hasImage) {
    const maxPage = resolveMaxPdfPage(db, bundle.group.id, source)
    if (maxPage < 1 || image.page! < 1 || image.page! > maxPage) {
      throw new AgentProblem(422, '展示对象引用的 PDF 原页超出有效页码范围。')
    }
    return { sourceId: source.id, page: image.page }
  }

  if (!hasPage && hasBlock && hasImage) {
    if (image.block! < 0 || image.block! >= source.blocks.length) {
      throw new AgentProblem(422, '展示对象引用的 EPUB 段落位置超出范围。')
    }
    const block = source.blocks[image.block!]
    if (!block.href && !block.cfi) {
      throw new AgentProblem(422, '该原著段落不包含可定位的 EPUB 插图章节信息。')
    }
    return { sourceId: source.id, block: image.block, image: image.image }
  }

  throw new AgentProblem(422, '展示对象图片引用必须指定有效的 PDF 页码，或指定 EPUB 段落与插图序号。')
}

export function validatePassageRange(bundle: ReadingBundle, range: PassageRange): PassageRange {
  const blockMap = new Map<string, { cIdx: number; bIdx: number; text: string }>()
  bundle.group.chapters.forEach((chapter, cIdx) => {
    chapter.blocks.forEach((block, bIdx) => {
      blockMap.set(`${chapter.id}\0${block.id}`, { cIdx, bIdx, text: block.text })
    })
  })

  let totalChars = 0
  let prev: { cIdx: number; bIdx: number; to: number } | undefined
  const normalizedParts: Passage[] = []

  for (const part of range.parts) {
    const loc = blockMap.get(`${part.chapterId}\0${part.blockId}`)
    if (!loc) {
      throw new AgentProblem(422, '展示对象选区引用了当前书组中不存在的章节或段落。')
    }
    if (!part.text.trim() || !validRange(loc.text, part.from, part.to, part.text)) {
      throw new AgentProblem(422, '展示对象选区范围与当前正文内容不符。')
    }
    totalChars += part.text.length
    if (totalChars > MAX_RANGE_CHARS) {
      throw new AgentProblem(422, `展示对象选区总长度不能超过 ${MAX_RANGE_CHARS} 个字符。`)
    }
    if (prev) {
      const ordered =
        loc.cIdx > prev.cIdx ||
        (loc.cIdx === prev.cIdx && loc.bIdx > prev.bIdx) ||
        (loc.cIdx === prev.cIdx && loc.bIdx === prev.bIdx && part.from >= prev.to)
      if (!ordered) {
        throw new AgentProblem(422, '展示对象选区必须按文档先后顺序排列且不可重叠。')
      }
    }
    prev = { cIdx: loc.cIdx, bIdx: loc.bIdx, to: part.to }
    normalizedParts.push({
      chapterId: part.chapterId,
      blockId: part.blockId,
      from: part.from,
      to: part.to,
      text: part.text,
    })
  }

  return { parts: normalizedParts }
}

function validateGraph(db: DatabaseSync, bundle: ReadingBundle, graph: ArtifactGraph): ArtifactGraph {
  const nodeIds = new Set<string>()
  const nodes: ArtifactGraph['nodes'] = []
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      throw new AgentProblem(422, `展示图谱存在重复节点编号（${node.id}）。`)
    }
    assertNoControlChars(node.id, '图谱节点编号包含无效字符。')
    assertNoControlChars(node.label, '图谱节点名称包含无效字符。')
    assertNoRawSecret(node.label, '图谱节点')
    if (node.citationId !== undefined && !isAnchoredCitation(bundle, node.citationId)) {
      throw new AgentProblem(422, `图谱节点引用了当前书组中无效的出处（${node.citationId}）。`)
    }
    if (node.target !== undefined) {
      validateReadingTarget(db, bundle, node.target)
    }
    nodeIds.add(node.id)
    nodes.push({
      id: node.id,
      label: node.label,
      ...(node.target ? { target: node.target } : {}),
      ...(node.citationId ? { citationId: node.citationId } : {}),
    })
  }

  const edges: ArtifactGraph['edges'] = []
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      throw new AgentProblem(422, '展示图谱连线引用了不存在的节点。')
    }
    if (edge.label !== undefined) {
      assertNoControlChars(edge.label, '图谱连线说明包含无效字符。')
      assertNoRawSecret(edge.label, '图谱连线')
    }
    edges.push({
      from: edge.from,
      to: edge.to,
      ...(edge.label ? { label: edge.label } : {}),
    })
  }

  return { nodes, edges }
}

export function validateArtifact(db: DatabaseSync, bundle: ReadingBundle, raw: unknown): Artifact {
  const parsed = artifactSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AgentProblem(422, '展示对象格式无效或缺少必填字段。')
  }
  const value = parsed.data
  assertNoRawSecret(JSON.stringify(value), '展示对象')
  assertNoControlChars(value.id, '展示对象编号包含无效控制字符。')
  assertNoControlChars(value.title, '展示对象标题包含无效控制字符。')
  assertNoRawSecret(value.title, '展示对象标题')

  const citations: string[] = []
  const seenCitations = new Set<string>()
  for (const cid of value.citations) {
    if (seenCitations.has(cid)) continue
    if (!isAnchoredCitation(bundle, cid)) {
      throw new AgentProblem(422, `展示对象包含当前书组中无效的引文（${cid}）。`)
    }
    seenCitations.add(cid)
    citations.push(cid)
  }

  let content: ArtifactContent
  if (value.content.kind === 'markdown' || value.content.kind === 'math' || value.content.kind === 'mermaid') {
    if (!value.content.text.trim()) {
      throw new AgentProblem(422, '展示对象正文内容不能为空。')
    }
    assertNoControlChars(value.content.text, '展示对象正文包含无效控制字符。')
    assertNoRawSecret(value.content.text, '展示对象正文')
    content = { kind: value.content.kind, text: value.content.text }
  } else if (value.content.kind === 'table') {
    const colCount = value.content.columns.length
    for (const col of value.content.columns) {
      assertNoControlChars(col, '表格列名包含无效控制字符。')
      assertNoRawSecret(col, '表格列名')
    }
    for (const row of value.content.rows) {
      if (row.length !== colCount) {
        throw new AgentProblem(422, '展示表格每一行的列数必须与表头一致。')
      }
      for (const cell of row) {
        assertNoControlChars(cell, '表格单元格包含无效控制字符。')
        assertNoRawSecret(cell, '表格单元格')
      }
    }
    content = {
      kind: 'table',
      columns: value.content.columns,
      rows: value.content.rows,
    }
  } else if (value.content.kind === 'graph') {
    content = {
      kind: 'graph',
      graph: validateGraph(db, bundle, value.content.graph),
    }
  } else if (value.content.kind === 'image') {
    content = {
      kind: 'image',
      image: validateSourceImageRef(db, bundle, value.content.image),
    }
  } else {
    throw new AgentProblem(422, '不支持的展示对象类型。')
  }

  const range = value.range ? validatePassageRange(bundle, value.range) : undefined

  return {
    id: value.id,
    title: value.title,
    content,
    citations,
    ...(range ? { range } : {}),
  }
}

export function scrubArtifactOnRead(db: DatabaseSync, groupId: string, artifact: Artifact): Artifact {
  if (artifact.content.kind !== 'graph') return artifact
  const graph = artifact.content.graph
  const hidden = new Set(graph.nodes.flatMap(node =>
    node.target?.kind === 'note' && !isOrdinaryActiveNote(db, groupId, node.target.id) ? [node.id] : []))
  if (!hidden.size) return artifact
  return {
    ...artifact,
    content: {
      kind: 'graph',
      graph: {
        nodes: graph.nodes.filter(node => !hidden.has(node.id)),
        edges: graph.edges.filter(edge => !hidden.has(edge.from) && !hidden.has(edge.to)),
      },
    },
  }
}

export function storeArtifact(
  db: DatabaseSync,
  bundle: ReadingBundle,
  threadId: string,
  messageId: string,
  value: Artifact,
): Artifact {
  const cleanThreadId = threadId.trim()
  const cleanMessageId = messageId.trim()
  if (!cleanThreadId || cleanThreadId.length > 256 || !cleanMessageId || cleanMessageId.length > 256) {
    throw new AgentProblem(422, '展示对象缺少有效的会话或消息归属编号。')
  }
  assertNoControlChars(cleanThreadId, '会话编号包含无效字符。')
  assertNoControlChars(cleanMessageId, '消息编号包含无效字符。')
  assertNoRawSecret(cleanThreadId, '会话编号')
  assertNoRawSecret(cleanMessageId, '消息编号')

  const validated = validateArtifact(db, bundle, value)
  const serialized = JSON.stringify(validated)
  const canonical = stableJson(validated)

  return withTransaction(db, () => {
    const existing = db
      .prepare('SELECT * FROM agent_artifact WHERE group_id = ? AND id = ?')
      .get(bundle.group.id, validated.id) as ArtifactRow | undefined
    if (existing) {
      let existingCanonical = ''
      try {
        existingCanonical = stableJson(JSON.parse(existing.value))
      } catch {
        existingCanonical = existing.value
      }
      if (
        existing.thread_id === cleanThreadId &&
        existing.message_id === cleanMessageId &&
        existingCanonical === canonical
      ) {
        return scrubArtifactOnRead(db, bundle.group.id, JSON.parse(existing.value) as Artifact)
      }
      throw new AgentProblem(409, '展示对象编号已被其他内容占用。')
    }

    const now = Date.now()
    db.prepare(
      `INSERT INTO agent_artifact
        (group_id, id, thread_id, message_id, title, kind, value, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      bundle.group.id,
      validated.id,
      cleanThreadId,
      cleanMessageId,
      validated.title,
      validated.content.kind,
      serialized,
      now,
    )
    return validated
  })
}

export function getArtifact(db: DatabaseSync, groupId: string, id: string): Artifact | undefined {
  if (!hasTable(db, 'agent_artifact')) return undefined
  const row = db
    .prepare('SELECT value FROM agent_artifact WHERE group_id = ? AND id = ?')
    .get(groupId, id) as { value: string } | undefined
  if (!row) return undefined
  try {
    return scrubArtifactOnRead(db, groupId, JSON.parse(row.value) as Artifact)
  } catch {
    return undefined
  }
}

function deriveMessageTitle(assistantText: string, userText?: string): string {
  for (const rawLine of assistantText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const heading = line.match(/^#{1,6}\s+(.+)$/)
    if (heading) {
      const cleaned = heading[1].replace(/[*_`~[\]]/g, '').replace(/\s+/g, ' ').trim()
      if (cleaned) return safeSliceText(cleaned, 60)
    }
    break
  }
  const fallbackSource = (userText || assistantText)
    .replace(/[`*_#>\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (fallbackSource) return safeSliceText(fallbackSource, 60)
  return '问答摘录'
}

export function createArtifactFromMessage(
  db: DatabaseSync,
  bundle: ReadingBundle,
  threadId: string,
  messageId: string,
): { artifact: Artifact; created: boolean } {
  const cleanThreadId = threadId.trim()
  const cleanMessageId = messageId.trim()
  if (!cleanThreadId || cleanThreadId.length > 256 || !cleanMessageId || cleanMessageId.length > 256) {
    throw new AgentProblem(422, '请提供有效的会话与消息编号。')
  }
  if (!hasTable(db, 'agent_turn')) {
    throw new AgentProblem(404, '在当前书组找不到该已完成回答。')
  }

  const turns = db
    .prepare(
      `SELECT user, assistant FROM agent_turn
       WHERE group_id = ? AND thread_id = ? AND assistant IS NOT NULL
       ORDER BY id ASC`,
    )
    .all(bundle.group.id, cleanThreadId) as unknown as { user: string; assistant: string }[]

  let matchedUser: Message | undefined
  let matchedAssistant: Message | undefined
  for (const turn of turns) {
    try {
      const assistant = JSON.parse(turn.assistant) as Message
      if (assistant.role === 'assistant' && assistant.id === cleanMessageId) {
        matchedAssistant = assistant
        matchedUser = JSON.parse(turn.user) as Message
        break
      }
    } catch {
      continue
    }
  }

  if (!matchedAssistant) {
    throw new AgentProblem(404, '在当前书组找不到该已完成回答。')
  }
  const responseText = matchedAssistant.text?.trim() ?? ''
  const preview = matchedAssistant.preview
  const draft = preview?.paragraphs.map(row => row.text).join('\n\n')
  const text = draft && !responseText.includes(draft)
    ? [responseText, '## 改写稿', draft].filter(Boolean).join('\n\n')
    : responseText
  if (!text) {
    throw new AgentProblem(422, '该回答没有可保存的正文内容。')
  }
  assertNoRawSecret(text, '回答内容')

  const deterministicId = `msg-${createHash('sha256')
    .update(`${bundle.group.id}\0${cleanThreadId}\0${cleanMessageId}`)
    .digest('hex')
    .slice(0, 24)}`

  const existing = getArtifact(db, bundle.group.id, deterministicId)
  if (existing) {
    return { artifact: existing, created: false }
  }

  const question = matchedUser?.text
  let title = deriveMessageTitle(text, question && !containsRawSecret(question) ? question : undefined)
  try {
    assertNoRawSecret(title, '标题')
  } catch {
    title = '问答摘录'
  }

  const citationIds = [...(matchedAssistant.citations ?? []), ...(preview?.paragraphs.flatMap(row => row.citations) ?? [])]
  const citations = [...new Set(citationIds.filter(cid => isAnchoredCitation(bundle, cid)))]

  let range: PassageRange | undefined
  const candidateRange = preview?.range ?? matchedUser?.range ??
    (matchedUser?.passage ? { parts: [matchedUser.passage] } : undefined)
  if (candidateRange) {
    try {
      range = validatePassageRange(bundle, candidateRange)
    } catch {
      // Paragraph edits after the turn should not block saving the assistant's Markdown reply.
      range = undefined
    }
  }

  const artifact = storeArtifact(db, bundle, cleanThreadId, cleanMessageId, {
    id: deterministicId,
    title,
    content: { kind: 'markdown', text },
    citations,
    ...(range ? { range } : {}),
  })
  return { artifact, created: true }
}

function escapeTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function collectArtifactCitations(bundle: ReadingBundle, artifact: Artifact): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  const push = (cid: string | undefined) => {
    if (!cid || seen.has(cid) || !isAnchoredCitation(bundle, cid)) return
    seen.add(cid)
    ids.push(cid)
  }
  for (const cid of artifact.citations) push(cid)
  if (artifact.content.kind === 'graph') {
    for (const node of artifact.content.graph.nodes) push(node.citationId)
  }
  return ids
}

function formatImageDescription(bundle: ReadingBundle, image: SourceImageRef): string {
  const source = bundle.sources.find(item => item.id === image.sourceId)
  const book = source ? bundle.group.books.find(item => item.id === source.bookId) : undefined
  const prefix = [book ? `《${book.title}》` : '', source?.title && source.title !== book?.title ? source.title : '']
    .filter(Boolean)
    .join(' · ')
  if (image.page !== undefined) {
    return `原著页图：${prefix ? `${prefix} · ` : ''}第 ${image.page} 页`
  }
  const blockInfo = source && image.block !== undefined ? source.blocks[image.block] : undefined
  const blockLabel = blockInfo?.label || (image.block !== undefined ? `第 ${image.block + 1} 段` : '')
  const imageLabel = image.image !== undefined ? `插图 ${image.image + 1}` : '插图'
  return `原著插图：${[prefix, blockLabel, imageLabel].filter(Boolean).join(' · ')}`
}

/**
 * Formats an Artifact as a self-contained Markdown copy with verified citations
 * so saved notes remain fully readable offline.
 */
export function formatArtifactForNote(
  bundle: ReadingBundle,
  artifact: Artifact,
  titleOverride?: string,
): string {
  const heading = titleOverride?.trim() || artifact.title
  const sections: string[] = []

  if (artifact.content.kind === 'markdown') {
    const body = artifact.content.text.trim()
    if (titleOverride?.trim() || !/^#{1,6}\s+/.test(body)) {
      sections.push(`### ${heading}`, body)
    } else {
      sections.push(body)
    }
  } else if (artifact.content.kind === 'math') {
    sections.push(`### ${heading}`, `$$\n${artifact.content.text.trim()}\n$$`)
  } else if (artifact.content.kind === 'mermaid') {
    sections.push(`### ${heading}`, `\`\`\`mermaid\n${artifact.content.text.trim()}\n\`\`\``)
  } else if (artifact.content.kind === 'table') {
    const header = `| ${artifact.content.columns.map(escapeTableCell).join(' | ')} |`
    const sep = `| ${artifact.content.columns.map(() => '---').join(' | ')} |`
    const bodyRows = artifact.content.rows.map(row => `| ${row.map(escapeTableCell).join(' | ')} |`)
    sections.push(`### ${heading}`, [header, sep, ...bodyRows].join('\n'))
  } else if (artifact.content.kind === 'graph') {
    const nodeLabel = new Map(artifact.content.graph.nodes.map(node => [node.id, node.label]))
    const nodeLines = artifact.content.graph.nodes.map(node => {
      const cite = node.citationId ? bundle.group.citations[node.citationId] : undefined
      return cite ? `- **${node.label}**（${cite.label}）` : `- **${node.label}**`
    })
    const edgeLines = artifact.content.graph.edges.map(edge => {
      const from = nodeLabel.get(edge.from) || edge.from
      const to = nodeLabel.get(edge.to) || edge.to
      return edge.label ? `- ${from} → ${to}：${edge.label}` : `- ${from} → ${to}`
    })
    const graphParts = [nodeLines.join('\n')]
    if (edgeLines.length) graphParts.push('**关系**\n' + edgeLines.join('\n'))
    sections.push(`### ${heading}`, graphParts.join('\n\n'))
  } else if (artifact.content.kind === 'image') {
    sections.push(`### ${heading}`, formatImageDescription(bundle, artifact.content.image))
  }

  const citeIds = collectArtifactCitations(bundle, artifact)
  if (citeIds.length) {
    const citeLines = citeIds.map(cid => {
      const cite = bundle.group.citations[cid]!
      return `- ${cite.label}：「${cite.quote}」`
    })
    sections.push(`**出处引文**\n${citeLines.join('\n')}`)
  }

  return safeSliceText(sections.join('\n\n'), 50_000)
}

export function formatArtifactForConcept(bundle: ReadingBundle, artifact: Artifact): string {
  let raw = ''
  if (artifact.content.kind === 'markdown' || artifact.content.kind === 'math' || artifact.content.kind === 'mermaid') {
    raw = artifact.content.text.trim()
  } else if (artifact.content.kind === 'table') {
    const head = artifact.content.columns.join(' / ')
    const rows = artifact.content.rows.slice(0, 12).map(row => row.join(' | '))
    raw = rows.length ? `${head}\n${rows.join('\n')}` : head
  } else if (artifact.content.kind === 'graph') {
    const labels = artifact.content.graph.nodes.map(node => node.label)
    const nodeLabel = new Map(artifact.content.graph.nodes.map(node => [node.id, node.label]))
    const edges = artifact.content.graph.edges.map(edge => {
      const from = nodeLabel.get(edge.from) || edge.from
      const to = nodeLabel.get(edge.to) || edge.to
      return edge.label ? `${from}→${to}（${edge.label}）` : `${from}→${to}`
    })
    raw = [labels.join('、'), ...edges].filter(Boolean).join('；')
  } else if (artifact.content.kind === 'image') {
    raw = formatImageDescription(bundle, artifact.content.image)
  }
  return safeSliceText(raw.trim() || artifact.title, 4000)
}

export function extractValidRangeTargets(bundle: ReadingBundle, artifact: Artifact): NoteTarget[] {
  if (!artifact.range?.parts.length) return []
  const targets: NoteTarget[] = []
  for (const part of artifact.range.parts) {
    const target: NoteTarget = {
      kind: 'reader',
      chapterId: part.chapterId,
      blockId: part.blockId,
      from: part.from,
      to: part.to,
      text: part.text,
    }
    try {
      validateAndBuildAnchor(bundle, target)
      targets.push(target)
    } catch {
      // Skip parts invalidated by subsequent reader edits.
    }
  }
  return targets
}

export function deleteGroupArtifacts(db: DatabaseSync, groupId: string): void {
  if (!hasTable(db, 'agent_artifact')) return
  db.prepare('DELETE FROM agent_artifact WHERE group_id = ?').run(groupId)
}
