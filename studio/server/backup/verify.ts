import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { validateArchive } from '../library/archive.js'
import type {
  BrowserSettingsSnapshot,
  PausedOnRestoreInfo,
  RestoreDiffSummary,
  UnlocatableAnnotationInfo,
} from '../../shared/backup.js'
import { validRange } from '../../shared/location.js'
import type { Paragraph, ReadingBundle } from '../../shared/types.js'
import { AgentProblem } from '../agent/problem.js'
import { readMemoryFile } from '../agent/project-memory.js'
import { PROJECT_SCHEMA_SQL } from '../agent/project-store.js'
import { sampleBundle } from '../sample.js'
import { parseSavedReadingPosition } from '../reader.js'
import { pauseRestoredActiveJobs, runMigrations } from './migrate.js'
import { replayRewrites } from '../rewrites/index.js'
import { installPersonalConcepts } from '../workbench/concepts.js'
import { browserSettingsSchema } from '../system/reading-preferences.js'
import { classifyAndValidateArchivePath } from './archive.js'
import { FORBIDDEN_TABLES, inspectLibrarySummary } from './snapshot.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

const safeId = z.string().min(1).max(256)
const nonNegInt = z.number().int().nonnegative()

// Legacy-compatible bundle schema (tolerates empty author, missing topics, missing edge citations, missing page)
const compatBundleSchema = z.object({
  group: z.object({
    id: safeId,
    title: z.string().min(1),
    description: z.string(),
    sample: z.boolean(),
    light: z.boolean().optional(),
    format: z.enum(['report', 'reader']).optional(),
    incomplete: z.boolean().optional(),
    gaps: z.array(z.string()).optional(),
    books: z.array(z.object({
      id: safeId,
      title: z.string().min(1),
      author: z.string(), // Compatible with older data that may omit book author
    })).min(1),
    chapters: z.array(z.object({
      id: safeId,
      title: z.string().min(1),
      blocks: z.array(z.object({
        id: safeId,
        kind: z.enum(['p', 'h2', 'h3', 'quote', 'list', 'table']),
        text: z.string(),
        markdown: z.string().optional(),
        terms: z.array(z.object({
          from: nonNegInt,
          to: nonNegInt,
          ids: z.array(safeId).min(1),
        })),
        citations: z.array(safeId),
        revised: z.boolean().optional(),
        edited: z.boolean().optional(),
        annotated: z.boolean().optional(),
      })).min(1),
    })).min(1),
    topics: z.array(z.object({
      chapterId: safeId,
      headingId: safeId,
      argumentIds: z.array(safeId),
    }).passthrough()).optional(),
    concepts: z.array(z.object({
      id: safeId,
      title: z.string().min(1),
      aliases: z.array(z.string()),
      bookId: safeId,
      definition: z.string().min(1),
      example: z.string().optional(),
      distinction: z.string().optional(),
      citations: z.array(safeId),
      links: z.array(z.object({
        to: safeId,
        type: z.string().min(1),
        citations: z.array(safeId).optional(),
        explanation: z.string().optional(),
        directed: z.boolean().optional(),
      })),
    })),
    citations: z.record(safeId, z.object({
      id: safeId,
      bookId: safeId,
      label: z.string().min(1),
      quote: z.string().min(1),
      sourceId: safeId,
      block: nonNegInt,
      offset: nonNegInt,
    })),
  }),
  sources: z.array(z.object({
    id: safeId,
    bookId: safeId,
    title: z.string().min(1),
    blocks: z.array(z.object({
      text: z.string(),
      label: z.string().optional(),
      page: nonNegInt.optional(),
      ocr: z.boolean().optional(),
      cfi: z.string().optional(),
      href: z.string().optional(),
      line: nonNegInt.optional(),
    })).min(1),
  })).min(1),
})

function requireCheck(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AgentProblem(422, message)
}

function uniqueMap<T extends { id: string }>(items: T[], label: string): Map<string, T> {
  const map = new Map<string, T>()
  for (const item of items) {
    requireCheck(!map.has(item.id), `备份书组校验失败：${label}编号重复。`)
    map.set(item.id, item)
  }
  return map
}

function validateBundleCompatible(bundle: ReadingBundle, sourceLabel: string) {
  const parsed = compatBundleSchema.safeParse(bundle)
  if (!parsed.success) {
    throw new AgentProblem(422, `备份中的${sourceLabel}结构无效或字段缺失。`)
  }
  const { group, sources } = bundle
  try { validateArchive(group, bundle.researchArchive) }
  catch { throw new AgentProblem(422, '备份中研究资料的结构或证据关联无效。') }
  const books = uniqueMap(group.books, '书目')
  const originals = uniqueMap(sources, '原著')
  const concepts = uniqueMap(group.concepts, '概念词义')
  const chapters = uniqueMap(group.chapters, '篇章')

  for (const source of sources) {
    requireCheck(books.has(source.bookId), `备份中的${sourceLabel}原著缺少对应书目。`)
  }
  const citations = new Map(Object.entries(group.citations))
  for (const [key, item] of citations) {
    const source = originals.get(item.sourceId)
    const text = source?.blocks[item.block]?.text
    requireCheck(
      key === item.id && source?.bookId === item.bookId &&
      Number.isSafeInteger(item.block) && item.block >= 0 &&
      Number.isSafeInteger(item.offset) && item.offset >= 0 &&
      item.quote.trim().length > 0 &&
      text?.startsWith(item.quote, item.offset),
      `备份中的${sourceLabel}存在无法定位的引文（${key}）。`,
    )
  }
  for (const concept of concepts.values()) {
    requireCheck(books.has(concept.bookId), `备份中的${sourceLabel}词义缺少对应书目。`)
    for (const link of concept.links) {
      const target = concepts.get(link.to)
      requireCheck(link.to !== concept.id && Boolean(target), `备份中的${sourceLabel}词义关系指向不存在的概念。`)
      // Tolerate missing link.citations for legacy libraries & pre-P4 bundles; validate when present.
      if (link.citations?.length) {
        for (const cid of link.citations) {
          requireCheck(citations.has(cid), `备份中的${sourceLabel}关系引文缺失。`)
        }
      }
    }
    for (const cid of concept.citations) {
      requireCheck(citations.get(cid)?.bookId === concept.bookId, `备份中的${sourceLabel}词义引文归属不一致。`)
    }
  }
  for (const chapter of group.chapters) {
    const blocks = uniqueMap(chapter.blocks, '段落')
    for (const block of chapter.blocks) {
      let end = 0
      for (const term of block.terms) {
        requireCheck(
          Number.isSafeInteger(term.from) && Number.isSafeInteger(term.to) &&
          term.from >= end && term.to > term.from && term.to <= block.text.length &&
          term.ids.every(id => concepts.has(id)) &&
          new Set(term.ids).size === term.ids.length,
          `备份中的${sourceLabel}正文词义标注范围越界。`,
        )
        end = term.to
      }
      for (const cid of block.citations) {
        requireCheck(citations.has(cid), `备份中的${sourceLabel}段落引文缺失。`)
      }
    }
    // Validate topics if present, tolerant of omitted topics on legacy bundles
    for (const topic of group.topics ?? []) {
      if (topic.chapterId === chapter.id) {
        requireCheck(blocks.has(topic.headingId), `备份中的${sourceLabel}研究要点标题无法定位。`)
      }
    }
  }
  for (const topic of group.topics ?? []) {
    requireCheck(chapters.has(topic.chapterId), `备份中的${sourceLabel}研究要点指向不存在的篇章。`)
  }
}

function editable(block: Paragraph) {
  return block.kind === 'p' && !block.annotated && !block.citations.length &&
    (!block.markdown || block.markdown === block.text)
}

function replaceText(block: Paragraph, text: string): Paragraph {
  const limit = Math.min(block.text.length, text.length)
  let left = 0
  let right = 0
  while (left < limit && block.text[left] === text[left]) left++
  while (right < limit - left && block.text.at(-1 - right) === text.at(-1 - right)) right++
  const delta = text.length - block.text.length
  const terms = block.terms.flatMap(term => {
    if (term.to < left) return [term]
    if (term.from > block.text.length - right) return [{ ...term, from: term.from + delta, to: term.to + delta }]
    return []
  })
  return { ...block, text, terms, edited: true, markdown: undefined }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map(row => String(row.name)))
}

function verifyNoSmuggledCredentials(db: DatabaseSync) {
  for (const forbidden of FORBIDDEN_TABLES) {
    if (!tableExists(db, forbidden)) continue
    if (forbidden === 'ocr_config') {
      const bad = db.prepare("SELECT 1 FROM ocr_config WHERE mode <> 'off' OR base_url <> '' OR endpoint <> '' LIMIT 1").get()
      if (bad) {
        throw new AgentProblem(422, '备份数据库包含不应导出的 OCR 服务连接配置，已拒绝导入。')
      }
      continue
    }
    const count = Number(db.prepare(`SELECT count(*) AS n FROM "${forbidden}"`).get()?.n ?? 0)
    if (count > 0) {
      throw new AgentProblem(422, '备份数据库包含不应导出的密钥、连接配置或临时网络回复，已拒绝导入。')
    }
  }
}

async function prepareRestoredProjects(db: DatabaseSync, root: string) {
  // A v6 snapshot includes the migration receipt but intentionally omits live writer locks.
  db.exec(PROJECT_SCHEMA_SQL)
  const memoryDir = join(root, 'codex-memory')
  if (existsSync(memoryDir)) {
    requireCheck((await lstat(memoryDir)).isDirectory(), '备份项目偏好目录无效。')
    const project = db.prepare('SELECT 1 FROM agent_project WHERE id=?')
    for (const file of await readdir(memoryDir)) {
      const kind = classifyAndValidateArchivePath('codex-memory/' + file)
      requireCheck(kind === 'memory' && project.get(file.slice(0, -3)), '备份包含无对应项目的偏好。')
      await readMemoryFile(join(memoryDir, file)).catch(() => {
        throw new AgentProblem(422, '备份中的项目偏好文件无效或超过 2000 字。')
      })
    }
  }
  // Bound offline access to the imported rows. Later conversations stay account-scoped.
  const lastArtifact = tableExists(db, 'agent_artifact')
    ? db.prepare('SELECT MAX(rowid) AS last FROM agent_artifact').get()?.last ?? 0 : 0
  db.exec(`
    CREATE TABLE IF NOT EXISTS restored_codex_session (
      session TEXT PRIMARY KEY REFERENCES agent_project_session(id) ON DELETE CASCADE,
      title TEXT NOT NULL, draft TEXT NOT NULL, had_thread INTEGER NOT NULL,
      last_turn INTEGER NOT NULL, last_result INTEGER NOT NULL, last_artifact INTEGER NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0
    );
  `)
  db.prepare(`
    INSERT OR IGNORE INTO restored_codex_session(session, title, draft, had_thread, last_turn, last_result, last_artifact)
      SELECT id, title, draft, thread IS NOT NULL, COALESCE((SELECT MAX(position) FROM agent_project_turn), 0),
        COALESCE((SELECT MAX(rowid) FROM agent_project_operation), 0), ?
      FROM agent_project_session;
  `).run(lastArtifact)
  db.exec(`
    UPDATE agent_project_delivery SET state='interrupted'
      WHERE state='pending' AND session IN (SELECT id FROM agent_project_session WHERE thread IS NULL);
  `)
}

async function verifyManuscriptFiles(db: DatabaseSync, targetDir: string) {
  const expected = new Set<string>()
  if (tableExists(db, 'manuscript')) {
    for (const row of db.prepare('SELECT job, id FROM manuscript').all()) {
      const rel = `${String(row.job)}/${String(row.id)}`
      classifyAndValidateArchivePath(`materials/${rel}`)
      const filePath = join(targetDir, 'materials', String(row.job), String(row.id))
      const info = await lstat(filePath).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isFile()) {
        throw new AgentProblem(422, '备份缺少数据库引用的原稿文件，无法恢复。')
      }
      expected.add(rel.toLowerCase())
    }
  }

  const materialsDir = join(targetDir, 'materials')
  if (!existsSync(materialsDir)) return
  const jobs = await readdir(materialsDir, { withFileTypes: true })
  for (const jobEntry of jobs) {
    if (jobEntry.isSymbolicLink() || !jobEntry.isDirectory()) {
      throw new AgentProblem(422, '备份原稿目录包含非法条目。')
    }
    if (jobEntry.name.toLowerCase() === 'index') {
      throw new AgentProblem(422, '备份包含不应打包的索引目录。')
    }
    const jobDir = join(materialsDir, jobEntry.name)
    const files = await readdir(jobDir, { withFileTypes: true })
    for (const fileEntry of files) {
      if (fileEntry.isSymbolicLink() || !fileEntry.isFile()) {
        throw new AgentProblem(422, '备份原稿目录包含非法子目录或符号链接。')
      }
      const rel = `${jobEntry.name}/${fileEntry.name}`.toLowerCase()
      if (!expected.has(rel)) {
        throw new AgentProblem(422, '备份包含未被数据库引用的多余原稿文件。')
      }
    }
  }
}

function pickCol(cols: Set<string>, candidates: readonly string[]): string | undefined {
  return candidates.find(name => cols.has(name))
}

function blockDigest(block: Paragraph): string {
  return block.markdown ? digest(`${block.text}\0${block.markdown}`) : digest(block.text)
}

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function verifyAnnotations(
  db: DatabaseSync,
  bundles: Map<string, ReadingBundle>,
): UnlocatableAnnotationInfo[] {
  if (!tableExists(db, 'annotation') || !tableExists(db, 'annotation_anchor')) return []
  const annCols = tableColumns(db, 'annotation')
  const ancCols = tableColumns(db, 'annotation_anchor')
  const annGroupCol = pickCol(annCols, ['group_id'])
  const annIdCol = pickCol(annCols, ['id'])
  if (!annGroupCol || !annIdCol) return []

  const annKindCol = pickCol(annCols, ['kind'])
  const annPrivCol = pickCol(annCols, ['private', 'is_private'])
  const annDelCol = pickCol(annCols, ['deleted_at'])

  const ancGroupCol = pickCol(ancCols, ['group_id'])
  const ancAnnIdCol = pickCol(ancCols, ['annotation_id', 'note_id', 'record_id'])
  if (!ancAnnIdCol) return []

  const ancTypeCol = pickCol(ancCols, ['target_kind', 'source_type', 'kind', 'target_type'])
  const ancChapterCol = pickCol(ancCols, ['chapter_id', 'chapter'])
  const ancBlockCol = pickCol(ancCols, ['block_id', 'block'])
  const ancSourceCol = pickCol(ancCols, ['source_id', 'source', 'target_id'])
  const ancSourceBlockCol = pickCol(ancCols, ['source_block'])
  const ancConceptCol = pickCol(ancCols, ['concept_id', 'target_id'])
  const ancFromCol = pickCol(ancCols, ['start_offset', 'from_offset', 'start', 'from_pos', 'from'])
  const ancToCol = pickCol(ancCols, ['end_offset', 'to_offset', 'end', 'to_pos', 'to'])
  const ancExcerptCol = pickCol(ancCols, ['excerpt', 'quote', 'text'])
  const ancHashCol = pickCol(ancCols, ['content_hash'])
  const ancStatusCol = pickCol(ancCols, ['status'])

  const annRows = db.prepare('SELECT * FROM annotation').all()
  const annMap = new Map<string, Record<string, unknown>>()
  for (const row of annRows) {
    if (annDelCol && row[annDelCol] !== null && row[annDelCol] !== undefined) continue
    const key = `${String(row[annGroupCol])}\0${String(row[annIdCol])}`
    annMap.set(key, row)
  }

  const unlocatable: UnlocatableAnnotationInfo[] = []
  const anchorRows = db.prepare('SELECT * FROM annotation_anchor').all()
  for (const anchor of anchorRows) {
    const annId = String(anchor[ancAnnIdCol] ?? '')
    const groupId = ancGroupCol ? String(anchor[ancGroupCol] ?? '') : ''
    let ann = groupId ? annMap.get(`${groupId}\0${annId}`) : undefined
    if (!ann && !groupId) {
      for (const candidate of annMap.values()) {
        if (String(candidate[annIdCol]) === annId) { ann = candidate; break }
      }
    }
    if (!ann) continue

    const anchorStatus = ancStatusCol && typeof anchor[ancStatusCol] === 'string'
      ? String(anchor[ancStatusCol]) : 'attached'
    // Explicitly detached anchors are intentionally unlinked while preserving excerpt.
    if (anchorStatus === 'detached') continue

    const effectiveGroupId = String(ann[annGroupCol])
    const isPrivate = Boolean(annPrivCol && Number(ann[annPrivCol]) === 1)
    const kind = annKindCol ? String(ann[annKindCol] ?? 'note') : 'note'
    const rawExcerpt = ancExcerptCol && typeof anchor[ancExcerptCol] === 'string' ? String(anchor[ancExcerptCol]) : ''
    const safeExcerpt = isPrivate ? undefined : (rawExcerpt ? rawExcerpt.slice(0, 120) : undefined)
    const contentHash = ancHashCol && typeof anchor[ancHashCol] === 'string' ? String(anchor[ancHashCol]) : ''
    const bundle = bundles.get(effectiveGroupId)
    const groupTitle = bundle?.group.title || '未知书组'

    const report = (reason: string) => {
      unlocatable.push({
        id: annId,
        groupId: effectiveGroupId,
        groupTitle,
        kind,
        private: isPrivate,
        ...(safeExcerpt ? { excerpt: safeExcerpt } : {}),
        reason,
      })
    }

    if (anchorStatus === 'stale') {
      report('原锚点已失效，已保留原摘录，需重新关联。')
      continue
    }

    if (!bundle) {
      report('对应书组不在备份中，已保留原摘录，需重新关联。')
      continue
    }

    const targetType = ancTypeCol ? String(anchor[ancTypeCol] ?? '') : ''
    const chapterId = ancChapterCol && anchor[ancChapterCol] != null ? String(anchor[ancChapterCol]) : ''
    const blockId = ancBlockCol && anchor[ancBlockCol] != null ? String(anchor[ancBlockCol]) : ''
    const fromVal = ancFromCol ? asNumber(anchor[ancFromCol]) : null
    const toVal = ancToCol ? asNumber(anchor[ancToCol]) : null

    if (targetType === 'concept') {
      const conceptId = ancConceptCol && anchor[ancConceptCol] != null ? String(anchor[ancConceptCol]) : ''
      const concept = bundle.group.concepts.find(c => c.id === conceptId)
      if (!concept) {
        report('对应概念词义已不存在，已保留笔记内容。')
      } else if (contentHash && digest(`${concept.id}\0${concept.title}\0${concept.definition}`) !== contentHash) {
        report('对应概念词义内容已变化，需重新核对。')
      }
      continue
    }

    if (targetType === 'source') {
      const sourceId = ancSourceCol && anchor[ancSourceCol] != null ? String(anchor[ancSourceCol]) : ''
      const doc = bundle.sources.find(s => s.id === sourceId)
      const sourceBlockIdx = ancSourceBlockCol
        ? asNumber(anchor[ancSourceBlockCol])
        : (ancBlockCol ? asNumber(anchor[ancBlockCol]) : null)
      const srcBlock = sourceBlockIdx !== null && Number.isInteger(sourceBlockIdx) && sourceBlockIdx >= 0
        ? doc?.blocks[sourceBlockIdx] : undefined
      if (!srcBlock) {
        report('对应原著段落不存在，已保留原摘录。')
        continue
      }
      if (fromVal === null || toVal === null) {
        report('原著定位区间缺失，已保留原摘录，需重新定位。')
        continue
      }
      if (!validRange(srcBlock.text, fromVal, toVal, rawExcerpt) ||
          (contentHash && digest(srcBlock.text) !== contentHash)) {
        report('原著对应区间的文字与原摘录不一致，需重新定位。')
      }
      continue
    }

    if (targetType === 'block') {
      const block = bundle.group.chapters.find(ch => ch.id === chapterId)?.blocks.find(b => b.id === blockId)
      if (!block) {
        report('对应正文段落已不存在，已保留笔记内容。')
      } else if (contentHash && blockDigest(block) !== contentHash) {
        report('对应正文段落内容已变化，整段批注需重新核对。')
      }
      continue
    }

    if (targetType === 'reader' || (chapterId && blockId)) {
      const block = bundle.group.chapters.find(ch => ch.id === chapterId)?.blocks.find(b => b.id === blockId)
      if (!block) {
        report('对应正文段落已不存在，已保留原摘录。')
        continue
      }
      if (fromVal === null || toVal === null) {
        report('正文定位区间缺失，已保留原摘录，需重新定位。')
        continue
      }
      if (!validRange(block.text, fromVal, toVal, rawExcerpt) ||
          (contentHash && digest(block.text) !== contentHash)) {
        report('正文该段已变化，原摘录区间无法精确挂载，需重新定位。')
      }
    }
  }
  return unlocatable
}

export interface VerifyRestoredResult {
  warnings: string[]
  unlocatableAnnotations: UnlocatableAnnotationInfo[]
  unappliedEdits: number
  invalidPositions: number
  pausedOnRestore: PausedOnRestoreInfo[]
  browserSettings: BrowserSettingsSnapshot | null
  diff: RestoreDiffSummary
}

/**
 * Full verification pipeline executed on an extracted isolated library directory:
 * 1. DB integrity & FK check & zero smuggled credentials
 * 2. Idempotent migrations & pausing any active commissions
 * 3. Manuscript disk <-> DB reconciliation
 * 4. Separate validation of sample, legacy.json, and published bundles
 * 5. In-memory application of paragraph_edit replacements
 * 6. Annotation anchor validation against post-edit text (private excerpts redacted)
 * 7. Reading position validation
 * 8. Optional browser settings validation & diff vs current live library
 */
export async function verifyAndPrepareRestoredDir(
  targetDir: string,
  currentContext?: { db: DatabaseSync; dataDir: string },
): Promise<VerifyRestoredResult> {
  const root = resolve(targetDir)
  const dbPath = join(root, 'studio.sqlite3')
  if (!existsSync(dbPath)) {
    throw new AgentProblem(422, '解压目录缺少数据库文件（studio.sqlite3）。')
  }

  let db: DatabaseSync | undefined
  const warnings: string[] = []

  try {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys=ON;')
    const integrity = db.prepare('PRAGMA integrity_check').get()
    if (String(integrity?.integrity_check) !== 'ok') {
      throw new AgentProblem(422, '备份内的 SQLite 数据库已损坏，未通过完整性检查。')
    }
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all()
    if (fkErrors.length > 0) {
      throw new AgentProblem(422, '备份数据库存在损坏的外键引用，已拒绝恢复。')
    }

    verifyNoSmuggledCredentials(db)

    // Run idempotent migrations & pause any active/unconfirmed tasks
    runMigrations(db)
    await prepareRestoredProjects(db, root)
    if (db.prepare('SELECT 1 FROM reading_preferences LIMIT 1').get()) {
      throw new AgentProblem(422, '备份中的阅读偏好应存放于独立设置文件，已拒绝导入此数据库。')
    }
    const pausedOnRestore = pauseRestoredActiveJobs(db)

    // Re-check FK and integrity after migrations
    const postFk = db.prepare('PRAGMA foreign_key_check').all()
    if (postFk.length > 0) {
      throw new AgentProblem(422, '迁移后数据库引用关系校验失败。')
    }

    // Reconcile manuscripts on disk with manuscript table
    await verifyManuscriptFiles(db, root)

    // Load & verify 3 bundle sources separately: sample, legacy.json, published
    const bundles = new Map<string, ReadingBundle>()
    const register = (bundle: ReadingBundle, label: string) => {
      if (bundles.has(bundle.group.id)) {
        throw new AgentProblem(422, `备份中存在重复的书组编号（${label}）。`)
      }
      bundles.set(bundle.group.id, bundle)
    }

    // 1. Sample bundle
    const sample = sampleBundle()
    validateBundleCompatible(sample, '内置试读卷')
    register(sample, '内置试读卷')

    // 2. Optional legacy.json
    const legacyPath = join(root, 'legacy.json')
    if (existsSync(legacyPath)) {
      let parsedLegacy: unknown
      try {
        parsedLegacy = JSON.parse(await readFile(legacyPath, 'utf8'))
      } catch {
        throw new AgentProblem(422, '备份中的 legacy.json 不是有效的 JSON 文件。')
      }
      if (!Array.isArray(parsedLegacy)) {
        throw new AgentProblem(422, '备份中的 legacy.json 必须为书组数组。')
      }
      for (const item of parsedLegacy as ReadingBundle[]) {
        validateBundleCompatible(item, '旧书库（legacy.json）')
        register(item, '旧书库')
      }
    }

    // 3. Published commissions
    if (tableExists(db, 'publication')) {
      for (const row of db.prepare('SELECT job, bundle FROM publication ORDER BY rowid').all()) {
        let parsed: ReadingBundle
        try {
          parsed = JSON.parse(String(row.bundle)) as ReadingBundle
        } catch {
          throw new AgentProblem(422, '备份中的已发布读本 JSON 已损坏。')
        }
        validateBundleCompatible(parsed, '已发布读本')
        if (parsed.group.id !== String(row.job)) {
          throw new AgentProblem(422, '备份中已发布读本的编号与委托记录不符。')
        }
        register(parsed, '已发布读本')
      }
    }

    // Apply shelf_setting titles (only for display in diff/unlocatable report)
    if (tableExists(db, 'shelf_setting')) {
      for (const row of db.prepare('SELECT id, title FROM shelf_setting').all()) {
        const target = bundles.get(String(row.id))
        if (target && row.title) target.group.title = String(row.title)
      }
    }

    // 4. Apply paragraph_edit local replacements BEFORE verifying annotations
    let unappliedEdits = 0
    if (tableExists(db, 'paragraph_edit')) {
      for (const row of db.prepare('SELECT volume, chapter, block, base, replacement FROM paragraph_edit').all()) {
        const bundle = bundles.get(String(row.volume))
        const chapter = bundle?.group.chapters.find(ch => ch.id === String(row.chapter))
        const index = chapter?.blocks.findIndex(b => b.id === String(row.block)) ?? -1
        if (!chapter || index < 0) {
          unappliedEdits++
          continue
        }
        const block = chapter.blocks[index]
        if (!editable(block) || digest(block.text) !== String(row.base)) {
          unappliedEdits++
          continue
        }
        chapter.blocks[index] = replaceText(block, String(row.replacement))
      }
      if (unappliedEdits > 0) {
        warnings.push(`有 ${unappliedEdits} 条本地段落改写因原段已变化未能自动套用（原记录已保留）。`)
      }
    }

    // Reconstruct the same edition used by the reader, including anchors on personal cards.
    for (const bundle of bundles.values()) {
      installPersonalConcepts(db, bundle)
      replayRewrites(db, bundle)
    }

    // 5. Verify annotations against post-edit text
    const unlocatableAnnotations = verifyAnnotations(db, bundles)
    if (unlocatableAnnotations.length > 0) {
      warnings.push(`有 ${unlocatableAnnotations.length} 条划线或笔记的原位置未能精确重挂，已保留原摘录，恢复后可重新关联。`)
    }

    // 6. Verify reading_position
    let invalidPositions = 0
    if (tableExists(db, 'reading_position')) {
      for (const row of db.prepare('SELECT volume, location FROM reading_position').all()) {
        const pos = parseSavedReadingPosition(String(row.location))
        if (!pos) {
          invalidPositions++
          continue
        }
        const bundle = bundles.get(String(row.volume))
        const block = bundle?.group.chapters.find(ch => ch.id === pos.chapterId)?.blocks.find(b => b.id === pos.blockId)
        if (!block || pos.offset > block.text.length) {
          invalidPositions++
        }
      }
      if (invalidPositions > 0) {
        warnings.push(`有 ${invalidPositions} 条阅读进度偏移超出当前段落范围，打开时将自动回退到可用位置。`)
      }
    }

    // 7. Validate optional browser-settings.json
    let browserSettings: BrowserSettingsSnapshot | null = null
    const settingsPath = join(root, 'browser-settings.json')
    if (existsSync(settingsPath)) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(await readFile(settingsPath, 'utf8'))
      } catch {
        throw new AgentProblem(422, '备份中的浏览器阅读偏好文件已损坏。')
      }
      const parsedSettings = browserSettingsSchema.safeParse(parsedJson)
      if (!parsedSettings.success) {
        throw new AgentProblem(422, '备份中的浏览器阅读偏好格式无效。')
      }
      browserSettings = parsedSettings.data
    }

    // 8. Compute diff against current live library
    const backupSummary = inspectLibrarySummary(db, root)
    const currentSummary = currentContext
      ? inspectLibrarySummary(currentContext.db, currentContext.dataDir)
      : {
          stats: {
            groups: 0, publishedGroups: 0, legacyGroups: 0, sampleHidden: false,
            annotations: 0, privateAnnotations: 0, trashedAnnotations: 0,
            threads: 0, turns: 0, paragraphEdits: 0, readingPositions: 0,
            commissions: 0, activeCommissions: 0, pausedCommissions: 0,
            manuscripts: 0, manuscriptBytes: 0, legacyBytes: 0, databaseBytes: 0, totalEstimatedBytes: 0,
          },
          groupSummaries: [],
          activeTasks: [],
        }

    const currentVisibleIds = new Set(currentSummary.groupSummaries.filter(g => !g.hidden).map(g => g.id))
    const backupVisibleIds = new Set(backupSummary.groupSummaries.filter(g => !g.hidden).map(g => g.id))

    const addedTitles = backupSummary.groupSummaries
      .filter(g => !g.hidden && !currentVisibleIds.has(g.id))
      .map(g => g.title)
    const keptTitles = backupSummary.groupSummaries
      .filter(g => !g.hidden && currentVisibleIds.has(g.id))
      .map(g => g.title)
    const onlyInCurrentTitles = currentSummary.groupSummaries
      .filter(g => !g.hidden && !backupVisibleIds.has(g.id))
      .map(g => g.title)

    const diff: RestoreDiffSummary = {
      currentGroups: currentSummary.stats.groups,
      backupGroups: backupSummary.stats.groups,
      addedTitles,
      keptTitles,
      onlyInCurrentTitles,
      currentAnnotations: currentSummary.stats.annotations,
      backupAnnotations: backupSummary.stats.annotations,
      currentThreads: currentSummary.stats.threads,
      backupThreads: backupSummary.stats.threads,
      currentCommissions: currentSummary.stats.commissions,
      backupCommissions: backupSummary.stats.commissions,
    }

    return {
      warnings,
      unlocatableAnnotations,
      unappliedEdits,
      invalidPositions,
      pausedOnRestore,
      browserSettings,
      diff,
    }
  } catch (error) {
    if (error instanceof AgentProblem) throw error
    throw new AgentProblem(422, '备份数据库无法打开或已损坏，请检查备份文件。')
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}
