import type { DatabaseSync } from 'node:sqlite'
import { defineTool, type AgentToolResult, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { arr, bool, int, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema'
import { safeSliceText } from '../../shared/annotations.js'
import { validRange, type NoteTarget, type ReadingTarget } from '../../shared/location.js'
import type { Commission } from '../../shared/commission.js'
import type { ResearchCoverage, ResearchTask } from '../../shared/research.js'
import type { AgentEvent, Citation, ReadingBundle } from '../../shared/types.js'
import type {
  AgentAction,
  AppDestination,
  Artifact,
  ArtifactContent,
  EvidenceLink,
  PassageRange,
  PersonalChange,
  RewriteCandidate,
  RewritePreview,
} from '../../shared/workbench.js'
import type { Workbench } from '../contract.js'
import type { SearchEngine } from '../search/engine.js'
import { validateAndBuildArtifact, validateReadingTarget } from './artifacts.js'
import type { GroupMapCache } from './map.js'
import {
  hasSqlTable,
  isLiveOrdinaryNote,
  loadLiveOrdinaryNotes,
  type PrivacyTurnTracker,
  type TurnNotePermission,
} from './privacy.js'
import {
  listLocalSourceImages,
  readSourceContextWindow,
  searchAllSources,
  verifyCitationInBundle,
} from './search.js'
import {
  rangeToReaderTargets,
  validateReadingSelection,
  type TurnIntentAnalysis,
  type ValidatedSelection,
} from './selection.js'
import { researchReadingTools } from './research.js'
import { loadReadingSkills, READING_SKILL_NAMES } from './skills.js'

const ok = (value: unknown): AgentToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: undefined,
})

const fail = (message: string): AgentToolResult => ({
  content: [{ type: 'text', text: message }],
  details: undefined,
  isError: true,
})

const snippet = (text: string, index = 0, size = 650) => {
  const start = Math.max(0, index - Math.floor(size / 4))
  const end = Math.min(start + size, text.length)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function scrub(text: string, key: string): string {
  return key ? text.replaceAll(key, '〔凭据已隐藏〕') : text
}

export function readGroupTaskStatus(db: DatabaseSync, groupId: string) {
  if (!hasSqlTable(db, 'commission')) {
    return { hasTask: false, groupId, detail: '当前书组没有进行中的编书任务。' }
  }
  const row = db.prepare('SELECT state FROM commission WHERE id = ?').get(groupId) as { state: string } | undefined
  if (!row) {
    return { hasTask: false, groupId, detail: '当前书组没有进行中的编书任务。' }
  }
  try {
    const job = JSON.parse(String(row.state)) as Commission & { work?: { taskId?: string } }
    const taskId = job.work?.taskId
    const counts: Record<string, number> = {}
    const activeTasks: { label: string; stage: string; role: string; status: string }[] = []
    if (taskId && hasSqlTable(db, 'research_unit')) {
      const statRows = db
        .prepare("SELECT json_extract(task, '$.status') AS status, count(*) AS n FROM research_unit WHERE job = ? AND work = ? GROUP BY status")
        .all(groupId, taskId) as { status: string; n: number }[]
      for (const s of statRows) counts[String(s.status)] = Number(s.n)
      const activeRows = db
        .prepare("SELECT task FROM research_unit WHERE job = ? AND work = ? AND json_extract(task, '$.status') IN ('running', 'paused', 'failed') ORDER BY rowid DESC LIMIT 5")
        .all(groupId, taskId) as { task: string }[]
      for (const r of activeRows) {
        try {
          const t = JSON.parse(String(r.task)) as ResearchTask
          activeTasks.push({
            label: t.label,
            stage: t.stage,
            role: t.role,
            status: t.status,
          })
        } catch {
          // ignore malformed task row
        }
      }
    }
    let coverageSummary: { incomplete: boolean; books: { title: string; scope: string; claims: number; covered: number; gaps: string[] }[]; gaps: string[] } | undefined
    if (taskId && hasSqlTable(db, 'research_coverage')) {
      const covRow = db
        .prepare('SELECT coverage FROM research_coverage WHERE job = ? AND work = ?')
        .get(groupId, taskId) as { coverage: string } | undefined
      if (covRow) {
        try {
          const cov = JSON.parse(String(covRow.coverage)) as ResearchCoverage
          coverageSummary = {
            incomplete: cov.incomplete,
            books: (cov.books ?? []).slice(0, 12).map(b => ({
              title: b.title,
              scope: b.scope,
              claims: b.claims,
              covered: b.covered,
              gaps: (b.gaps ?? []).slice(0, 4),
            })),
            gaps: (cov.gaps ?? []).slice(0, 8),
          }
        } catch {
          // ignore malformed coverage row
        }
      }
    }
    return {
      hasTask: true,
      groupId,
      title: job.title,
      mode: job.mode,
      format: job.format,
      status: job.status,
      stage: job.stage,
      completed: job.completed,
      total: job.total,
      ...(job.incomplete ? { incomplete: true } : {}),
      ...(job.gaps?.length ? { gaps: job.gaps.slice(0, 8) } : {}),
      ...(Object.keys(counts).length ? { taskCounts: counts } : {}),
      ...(activeTasks.length ? { activeTasks } : {}),
      ...(coverageSummary ? { coverage: coverageSummary } : {}),
    }
  } catch {
    return { hasTask: false, groupId, detail: '无法读取当前书组的任务状态。' }
  }
}

export interface P6ReadingToolsInput {
  db: DatabaseSync
  dataDir: string
  bundle: ReadingBundle
  getBundle: (groupId: string) => ReadingBundle | undefined
  threadId: string
  assistantMessageId: string
  requestId: string
  secretKey: string
  selection: ValidatedSelection
  intents: TurnIntentAnalysis
  effectiveLookup: boolean
  includePosition: boolean
  includeMap?: boolean
  includePreferences: boolean
  lookupEnabled(): boolean
  notePermission: TurnNotePermission
  privacyTracker: PrivacyTurnTracker
  workbench?: Workbench
  preview?: (groupId: string, candidate: RewriteCandidate) => RewritePreview
  searchEngine: SearchEngine
  mapCache: GroupMapCache
  refs: (ids: string[]) => { citationId: string; label: string; quote: string }[]
  offered: Set<string>
  send: (event: AgentEvent) => void
}

export interface P6ReadingToolsResult {
  tools: ToolDefinition[]
  artifacts: Artifact[]
  actions: AgentAction[]
  evidence: EvidenceLink[]
  verifiedCitations: Map<string, Citation>
  getPreview(): RewritePreview | undefined
  getDestination(): AppDestination | undefined
  addEvidence(link: EvidenceLink): void
}

export function buildP6ReadingTools(input: P6ReadingToolsInput): P6ReadingToolsResult {
  const {
    db,
    dataDir,
    bundle,
    getBundle,
    threadId,
    assistantMessageId,
    requestId,
    secretKey,
    selection,
    intents,
    effectiveLookup,
    includePosition,
    includeMap,
    includePreferences,
    lookupEnabled,
    notePermission,
    privacyTracker,
    workbench,
    preview,
    searchEngine,
    mapCache,
    refs,
    offered,
    send,
  } = input

  const groupId = bundle.group.id
  const { group } = bundle
  const tools: ToolDefinition[] = []
  const artifacts: Artifact[] = []
  const actions: AgentAction[] = []
  const evidence: EvidenceLink[] = []
  const evidenceKeys = new Set<string>()
  const verifiedCitations = new Map<string, Citation>()
  let latestPreview: RewritePreview | undefined
  let latestCandidate: RewriteCandidate | undefined
  let destination: AppDestination | undefined
  let opSeq = 0
  let navSeq = 0
  const artifactFailures = new Map<ArtifactContent['kind'], number>()
  const completedChanges = new Set<PersonalChange['kind']>()
  const existingActions = intents.explicitWrite ? workbench?.actions(groupId, requestId) ?? [] : []
  for (const action of existingActions) {
    actions.push(action)
    send({ type: 'action', action })
  }

  function publishPreview(value: RewritePreview) {
    latestPreview = value
    send({ type: 'rewrite_preview', preview: value })
  }

  function persistChange(change: PersonalChange) {
    const opId = `${requestId}:${++opSeq}`
    const action = workbench!.change(groupId, opId, change)
    completedChanges.add(change.kind)
    actions.push(action)
    send({ type: 'action', action })
    if (action.status === 'applied' && preview && latestCandidate && latestPreview &&
      (change.kind === 'create_note' || change.kind === 'append_note' || change.kind === 'organize_notes' || change.kind === 'save_concept')) {
      try {
        publishPreview(preview(groupId, latestCandidate))
      } catch {
        publishPreview({ ...latestPreview, citationIssues: undefined, blocked: '改写预览已过期，请重新生成。' })
      }
    }
    return { opId, action }
  }

  const addEvidence = (link: EvidenceLink) => {
    const clean: EvidenceLink = { label: scrub(link.label, secretKey), target: link.target }
    const key = JSON.stringify(clean.target)
    if (evidenceKeys.has(key)) return
    evidenceKeys.add(key)
    evidence.push(clean)
    send({ type: 'evidence', evidence: clean })
  }

  // Ordinary questions keep the reading tools without loading a workflow guide.
  if (workbench && (intents.explicitRewrite || intents.explicitCharts || intents.explicitWrite)) {
    tools.push(defineTool({
      name: 'read_skill',
      label: '正在读取精读技能',
      description: '按需读取知墨内置精读技能（close-reading、reader-rewrite、knowledge-capture）的完整操作规范。',
      parameters: obj({
        name: oneOf(READING_SKILL_NAMES),
        reference: opt(str({ minLength: 1, maxLength: 64 })),
      }),
      async execute(_id, { name, reference }, signal) {
        signal?.throwIfAborted()
        const skills = loadReadingSkills()
        const skill = skills.get(name)
        if (!skill) return fail(`未找到内置技能 ${name}。`)
        if (reference) {
          const guide = skill.references[reference]
          if (!guide) {
            return fail(`技能 ${name} 没有参考指南 ${reference}。可用参考：${Object.keys(skill.references).join('、') || '无'}。`)
          }
          return ok({ name: skill.name, reference, body: guide })
        }
        return ok({
          name: skill.name,
          description: skill.description,
          body: skill.body,
          references: Object.keys(skill.references),
        })
      },
    }))
  }

  // Research notes stay inside the current group and are never pre-verified.
  if (effectiveLookup && bundle.researchArchive?.version === 1 && group.format !== 'report') {
    tools.push(...researchReadingTools({ groupId, getBundle, lookupEnabled }))
  }

  // 2. Group cognitive map, progress, TOC, multi-paragraph read, full-source search & context, citation verification, concept relations, images, tasks, evidence, navigation
  if (workbench && effectiveLookup) {
    // Also expose find_concept on light reports if personal concepts exist (readingTools skips it when format === 'report')
    if (group.format === 'report' && group.concepts.length > 0) {
      tools.push(defineTool({
        name: 'find_concept',
        label: '正在查找概念',
        description: '在当前书组按术语、别名、概念 ID 或定义查找概念及已核验出处。',
        parameters: obj({ query: str({ minLength: 1, maxLength: 160 }) }),
        async execute(_id, { query }, signal) {
          signal?.throwIfAborted()
          const term = query.trim().toLowerCase()
          if (!term) return ok([])
          const matches = group.concepts.flatMap(concept => {
            const names = [concept.id, concept.title, ...concept.aliases].map(v => v.toLowerCase())
            const score = names.includes(term) ? 3 : names.some(v => v.includes(term)) ? 2 : Number(concept.definition.toLowerCase().includes(term))
            return score ? [{ score, concept }] : []
          }).sort((a, b) => b.score - a.score)
          return ok(matches.slice(0, 4).map(({ concept }) => ({
            id: concept.id,
            title: concept.title,
            bookId: concept.bookId,
            personal: Boolean(concept.personal),
            definition: snippet(concept.definition),
            example: concept.example && snippet(concept.example),
            distinction: concept.distinction && snippet(concept.distinction),
            references: refs(concept.citations),
          })))
        },
      }))
    }

    if (includeMap !== false) tools.push(defineTool({
      name: 'get_group_map',
      label: '正在查阅书组地图',
      description: '查看当前书组的认知地图摘要，或按页查阅书目原稿路径、章节要点、词义、关系与缺口的详细索引。',
      parameters: obj({
        section: opt(oneOf(['summary', 'books', 'chapters', 'concepts', 'relations', 'gaps'])),
        page: opt(int({ minimum: 1, maximum: 500 })),
        pageSize: opt(int({ minimum: 1, maximum: 50 })),
      }),
      async execute(_id, { section = 'summary', page = 1, pageSize = 20 }, signal) {
        signal?.throwIfAborted()
        const current = getBundle(groupId)
        if (!current || current.group.id !== groupId) return fail('当前书组已移除。')
        const detail = mapCache.get(db, current)
        if (section === 'summary') {
          return ok({
            title: detail.map.title,
            summary: detail.map.summary,
            counts: {
              books: detail.map.books.length,
              sources: detail.sources.length,
              chapters: detail.map.chapters.length,
              concepts: detail.map.concepts.length,
              personalConcepts: detail.personalConcepts,
              relations: detail.relations.length,
              gaps: detail.map.gaps.length,
              editedParagraphs: detail.editedParagraphs,
            },
          })
        }
        const list =
          section === 'books'
            ? detail.map.books.map(book => ({
                ...book,
                sources: detail.sources.filter(s => s.bookId === book.id),
              }))
            : section === 'chapters'
              ? detail.map.chapters
              : section === 'concepts'
                ? current.group.concepts.map(concept => ({
                    id: concept.id, title: concept.title, bookId: concept.bookId, definition: safeSliceText(concept.definition, 400),
                  }))
                : section === 'relations'
                  ? detail.relations
                  : detail.map.gaps
        const start = (page - 1) * pageSize
        return ok({
          section,
          page,
          pageSize,
          total: list.length,
          totalPages: Math.max(1, Math.ceil(list.length / pageSize)),
          items: list.slice(start, start + pageSize),
        })
      },
    }))

    if (includePosition) {
      tools.push(defineTool({
        name: 'get_reading_progress',
        label: '正在查看阅读进度',
        description: '查看当前书组已保存的阅读位置、进度百分比以及本轮选区所在章节。',
        parameters: obj({}),
        async execute(_id, _args, signal) {
          signal?.throwIfAborted()
          const pos = group.progress
          const posChapter = pos ? group.chapters.find(ch => ch.id === pos.chapterId) : undefined
          return ok({
            progress: pos ?? null,
            chapterTitle: posChapter?.title,
            progressAdjusted: Boolean(group.progressAdjusted),
            totalChapters: group.chapters.length,
            totalBlocks: group.chapters.reduce((sum, ch) => sum + ch.blocks.length, 0),
            currentChapter: selection.chapter ? { id: selection.chapter.id, title: selection.chapter.title } : undefined,
            selectionParts: selection.parts.length,
          })
        },
      }))
    }

    tools.push(defineTool({
      name: 'get_toc',
      label: '正在查阅读本目录',
      description: '查看当前书组的章节目录、小节标题、研究要点及书目原稿对应关系；可指定 chapterId 查看单章段落索引。',
      parameters: obj({
        chapterId: opt(str({ minLength: 1, maxLength: 256 })),
      }),
      async execute(_id, { chapterId }, signal) {
        signal?.throwIfAborted()
        if (chapterId) {
          const ch = group.chapters.find(c => c.id === chapterId)
          if (!ch) return fail(`在当前书组找不到章节 ${chapterId}。`)
          return ok({
            chapterId: ch.id,
            title: ch.title,
            blockCount: ch.blocks.length,
            topics: (group.topics ?? []).filter(t => t.chapterId === ch.id),
            blocks: ch.blocks.slice(0, 80).map((b, idx) => ({
              index: idx,
              blockId: b.id,
              kind: b.kind,
              preview: snippet(b.text, 0, 90),
              citations: b.citations.length,
              ...(b.edited ? { edited: true } : {}),
            })),
          })
        }
        return ok({
          title: group.title,
          books: group.books.map(b => ({
            ...b,
            sources: bundle.sources.filter(s => s.bookId === b.id).map(s => ({ id: s.id, title: s.title, blocks: s.blocks.length })),
          })),
          chapters: group.chapters.map((ch, idx) => ({
            index: idx,
            chapterId: ch.id,
            title: ch.title,
            blockCount: ch.blocks.length,
            headings: ch.blocks.filter(b => b.kind === 'h2' || b.kind === 'h3').slice(0, 12).map(b => ({ blockId: b.id, kind: b.kind, text: b.text })),
            topics: (group.topics ?? []).filter(t => t.chapterId === ch.id).map(t => ({
              section: t.section,
              question: t.question,
              headingId: t.headingId,
              hasGaps: t.hasGaps,
            })),
          })),
        })
      },
    }))

    const readParagraphsParams = obj({
      targets: opt(arr(obj({
        chapterId: str({ minLength: 1, maxLength: 256 }),
        blockId: str({ minLength: 1, maxLength: 256 }),
      }), { minItems: 1, maxItems: 12 })),
      chapterId: opt(str({ minLength: 1, maxLength: 256 })),
      startBlockId: opt(str({ minLength: 1, maxLength: 256 })),
      offset: opt(int({ minimum: 0, maximum: 10000 })),
      limit: opt(int({ minimum: 1, maximum: 12 })),
    })
    tools.push(defineTool({
      name: 'read_paragraphs',
      label: '正在查阅多段读本正文',
      description: '一次查阅多个指定段落，或按章节与起始位置顺序读取连续多段读本正文、术语与已核验出处（最多 12 段）。',
      parameters: readParagraphsParams,
      async execute(_id, args: Static<typeof readParagraphsParams>, signal) {
        signal?.throwIfAborted()
        const rows: { chapterId: string; chapterTitle: string; blockId: string; kind: string; text: string; edited?: boolean; revised?: boolean; references: ReturnType<typeof refs>; terms: string[] }[] = []
        if (args.targets?.length) {
          for (const item of args.targets.slice(0, 12)) {
            const ch = group.chapters.find(c => c.id === item.chapterId)
            const blk = ch?.blocks.find(b => b.id === item.blockId)
            if (!ch || !blk) continue
            rows.push({
              chapterId: ch.id,
              chapterTitle: ch.title,
              blockId: blk.id,
              kind: blk.kind,
              text: snippet(blk.text, 0, 2400),
              ...(blk.edited ? { edited: true } : {}),
              ...(blk.revised ? { revised: true } : {}),
              references: refs(blk.citations),
              terms: [...new Set(blk.terms.flatMap(t => t.ids))],
            })
          }
          return ok({ count: rows.length, paragraphs: rows })
        }
        if (!args.chapterId) return fail('请提供 targets 列表，或指定 chapterId 按顺序读取段落。')
        const ch = group.chapters.find(c => c.id === args.chapterId)
        if (!ch) return fail(`在当前书组找不到章节 ${args.chapterId}。`)
        let start = args.offset ?? 0
        if (args.startBlockId) {
          const found = ch.blocks.findIndex(b => b.id === args.startBlockId)
          if (found < 0) return fail(`在章节 ${ch.title} 中找不到段落 ${args.startBlockId}。`)
          start = found
        }
        const max = Math.max(1, Math.min(12, args.limit ?? 6))
        for (const blk of ch.blocks.slice(start, start + max)) {
          rows.push({
            chapterId: ch.id,
            chapterTitle: ch.title,
            blockId: blk.id,
            kind: blk.kind,
            text: snippet(blk.text, 0, 2400),
            ...(blk.edited ? { edited: true } : {}),
            ...(blk.revised ? { revised: true } : {}),
            references: refs(blk.citations),
            terms: [...new Set(blk.terms.flatMap(t => t.ids))],
          })
        }
        return ok({
          chapterId: ch.id,
          chapterTitle: ch.title,
          start,
          totalBlocks: ch.blocks.length,
          count: rows.length,
          paragraphs: rows,
        })
      },
    }))

    const searchSourcesParams = obj({
      query: str({ minLength: 1, maxLength: 200 }),
      bookId: opt(str({ minLength: 1, maxLength: 256 })),
      sourceId: opt(str({ minLength: 1, maxLength: 256 })),
      ignoreCase: opt(bool()),
      zhVariant: opt(bool()),
      limit: opt(int({ minimum: 1, maximum: 10 })),
    })
    tools.push(defineTool({
      name: 'search_sources',
      label: '正在检索全书原著',
      description: '在当前书组的全部原著全文中搜索词句（包含读本未引用的原稿段落），可按 bookId 或 sourceId 筛选。',
      parameters: searchSourcesParams,
      async execute(_id, args: Static<typeof searchSourcesParams>, signal) {
        signal?.throwIfAborted()
        const hits = await searchAllSources({
          engine: searchEngine,
          bundle,
          dataDir,
          query: args.query,
          bookId: args.bookId,
          sourceId: args.sourceId,
          ignoreCase: args.ignoreCase,
          zhVariant: args.zhVariant,
          limit: args.limit,
          signal,
        })
        for (const hit of hits) {
          if (hit.citedByIds.length) refs(hit.citedByIds)
        }
        return ok({ query: args.query, count: hits.length, hits })
      },
    }))

    tools.push(defineTool({
      name: 'read_source_context',
      label: '正在核查原著上下文',
      description: '按 sourceId 和段落索引 block 查看原著该段及其前后上下文（含未被引用的原稿段落）。',
      parameters: obj({
        sourceId: str({ minLength: 1, maxLength: 256 }),
        block: int({ minimum: 0, maximum: 500000 }),
        before: opt(int({ minimum: 0, maximum: 6 })),
        after: opt(int({ minimum: 0, maximum: 6 })),
      }),
      async execute(_id, { sourceId, block, before = 2, after = 2 }, signal) {
        signal?.throwIfAborted()
        const window = readSourceContextWindow(bundle, sourceId, block, before, after)
        if (!window) return fail(`在当前书组找不到原著 ${sourceId} 的第 ${block} 段。`)
        for (const blk of window.blocks) {
          if (blk.citedByIds.length) refs(blk.citedByIds)
        }
        return ok(window)
      },
    }))

    const verifyCitationParams = obj({
      citationId: opt(str({ minLength: 1, maxLength: 256 })),
      sourceId: opt(str({ minLength: 1, maxLength: 256 })),
      bookId: opt(str({ minLength: 1, maxLength: 256 })),
      block: opt(int({ minimum: 0, maximum: 500000 })),
      offset: opt(int({ minimum: 0, maximum: 500000 })),
      quote: opt(str({ minLength: 1, maxLength: 2000 })),
      label: opt(str({ minLength: 1, maxLength: 200 })),
    })
    tools.push(defineTool({
      name: 'verify_citation',
      label: '正在核验原著引文',
      description: '核验已有 citationId，或将一条原著直接引语精确锚定到当前书组原稿的 UTF-16 偏移，返回可用于查证链接和改写预览证据的 Citation。',
      parameters: verifyCitationParams,
      async execute(_id, args: Static<typeof verifyCitationParams>, signal) {
        signal?.throwIfAborted()
        const verified = verifyCitationInBundle(bundle, args)
        if (!verified.verified || !verified.citation) {
          return fail(verified.reason || '引文未能通过原著核验。')
        }
        verifiedCitations.set(verified.citation.id, verified.citation)
        if (Object.hasOwn(group.citations, verified.citation.id)) offered.add(verified.citation.id)
        if (verified.evidence) addEvidence(verified.evidence)
        return ok(verified)
      },
    }))

    if (group.format !== 'report' || group.concepts.length > 0) {
      tools.push(defineTool({
        name: 'find_concept_relations',
        label: '正在分析概念关系',
        description: '查看当前书组概念词卡（含个人词卡）的释义、辨析以及指向与被指向的关系边和出处。',
        parameters: obj({
          conceptId: opt(str({ minLength: 1, maxLength: 256 })),
          query: opt(str({ minLength: 1, maxLength: 160 })),
          bookId: opt(str({ minLength: 1, maxLength: 256 })),
          limit: opt(int({ minimum: 1, maximum: 20 })),
        }),
        async execute(_id, { conceptId, query, bookId, limit = 8 }, signal) {
          signal?.throwIfAborted()
          const byId = new Map(group.concepts.map(c => [c.id, c]))
          const bookTitleById = new Map(group.books.map(b => [b.id, b.title]))
          let selected = group.concepts
          if (conceptId) {
            const single = byId.get(conceptId)
            selected = single ? [single] : []
          } else {
            if (bookId) selected = selected.filter(c => c.bookId === bookId)
            if (query?.trim()) {
              const q = query.trim().toLowerCase()
              selected = selected.filter(c =>
                c.id.toLowerCase() === q ||
                c.title.toLowerCase().includes(q) ||
                c.aliases.some(a => a.toLowerCase().includes(q)) ||
                c.definition.toLowerCase().includes(q),
              )
            }
          }
          const incomingById = new Map<string, { from: string; fromTitle: string; fromBookId: string; type: string; directed?: boolean; explanation?: string; references: ReturnType<typeof refs> }[]>()
          for (const concept of group.concepts) {
            for (const link of concept.links) {
              const list = incomingById.get(link.to) ?? []
              list.push({
                from: concept.id,
                fromTitle: concept.title,
                fromBookId: concept.bookId,
                type: link.type,
                ...(link.directed ? { directed: true } : {}),
                ...(link.explanation ? { explanation: link.explanation } : {}),
                references: refs(link.citations ?? []),
              })
              incomingById.set(link.to, list)
            }
          }
          return ok({
            count: selected.length,
            concepts: selected.slice(0, limit).map(c => ({
              id: c.id,
              title: c.title,
              aliases: c.aliases,
              bookId: c.bookId,
              bookTitle: bookTitleById.get(c.bookId),
              ...(c.personal ? { personal: true } : {}),
              definition: snippet(c.definition, 0, 500),
              ...(c.example ? { example: snippet(c.example, 0, 300) } : {}),
              ...(c.distinction ? { distinction: snippet(c.distinction, 0, 300) } : {}),
              references: refs(c.citations),
              outgoing: c.links.map(link => ({
                to: link.to,
                toTitle: byId.get(link.to)?.title ?? link.to,
                toBookId: byId.get(link.to)?.bookId,
                type: link.type,
                ...(link.directed ? { directed: true } : {}),
                ...(link.explanation ? { explanation: link.explanation } : {}),
                references: refs(link.citations ?? []),
              })),
              incoming: incomingById.get(c.id) ?? [],
            })),
          })
        },
      }))
    }

    tools.push(defineTool({
      name: 'list_source_images',
      label: '正在查找本地原页与插图',
      description: '查询当前书组指定原著可用的本地 PDF 页码或 EPUB 章节插图索引（只返回本地 sourceId、page 或 block/image 索引）。',
      parameters: obj({
        sourceId: str({ minLength: 1, maxLength: 256 }),
        page: opt(int({ minimum: 1, maximum: 50000 })),
        block: opt(int({ minimum: 0, maximum: 500000 })),
      }),
      async execute(_id, { sourceId, page, block }, signal) {
        signal?.throwIfAborted()
        const listing = await listLocalSourceImages(db, dataDir, bundle, sourceId, { page, block }, signal)
        if (!listing) return fail(`在当前书组找不到原著 ${sourceId}。`)
        return ok(listing)
      },
    }))

    tools.push(defineTool({
      name: 'get_task_status',
      label: '正在查看本组任务状态',
      description: '查看当前书组的编书或研究任务精简状态、阶段进度、活跃步骤和已知缺口（仅限当前书组）。',
      parameters: obj({}),
      async execute(_id, _args, signal) {
        signal?.throwIfAborted()
        return ok(readGroupTaskStatus(db, groupId))
      },
    }))

    const recordEvidenceParams = obj({
      label: str({ minLength: 1, maxLength: 160 }),
      citationId: opt(str({ minLength: 1, maxLength: 256 })),
      sourceId: opt(str({ minLength: 1, maxLength: 256 })),
      block: opt(int({ minimum: 0, maximum: 500000 })),
      quote: opt(str({ minLength: 1, maxLength: 1000 })),
      chapterId: opt(str({ minLength: 1, maxLength: 256 })),
      blockId: opt(str({ minLength: 1, maxLength: 256 })),
      conceptId: opt(str({ minLength: 1, maxLength: 256 })),
    })
    tools.push(defineTool({
      name: 'record_evidence',
      label: '正在整理查证出处',
      description: '把已核验的读本段落、原著原句或概念词卡登记为可点击查证的 EvidenceLink。',
      parameters: recordEvidenceParams,
      async execute(_id, args: Static<typeof recordEvidenceParams>, signal) {
        signal?.throwIfAborted()
        let target: ReadingTarget | undefined
        if (args.citationId) {
          const verified = verifiedCitations.get(args.citationId) ??
            (Object.hasOwn(group.citations, args.citationId) ? verifyCitationInBundle(bundle, { citationId: args.citationId }).citation : undefined)
          if (!verified) return fail(`找不到已核验的引文编号 ${args.citationId}。`)
          target = {
            kind: 'source',
            sourceId: verified.sourceId,
            block: verified.block,
            from: verified.offset,
            to: verified.offset + verified.quote.length,
            text: verified.quote,
          }
        } else if (args.sourceId && args.quote) {
          const res = verifyCitationInBundle(bundle, { sourceId: args.sourceId, block: args.block, quote: args.quote, label: args.label })
          if (!res.verified || !res.citation) return fail(res.reason || '原著引语未能通过核验。')
          verifiedCitations.set(res.citation.id, res.citation)
          target = {
            kind: 'source',
            sourceId: res.citation.sourceId,
            block: res.citation.block,
            from: res.citation.offset,
            to: res.citation.offset + res.citation.quote.length,
            text: res.citation.quote,
          }
        } else if (args.chapterId && args.blockId) {
          const ch = group.chapters.find(c => c.id === args.chapterId)
          const blk = ch?.blocks.find(b => b.id === args.blockId)
          if (!ch || !blk) return fail('当前书组中找不到指定的读本段落。')
          if (args.quote) {
            const pos = blk.text.indexOf(args.quote)
            if (pos >= 0 && validRange(blk.text, pos, pos + args.quote.length, args.quote)) {
              target = { kind: 'reader', chapterId: ch.id, blockId: blk.id, from: pos, to: pos + args.quote.length, text: args.quote }
            }
          }
          target ??= { kind: 'block', chapterId: ch.id, blockId: blk.id }
        } else if (args.conceptId) {
          if (!group.concepts.some(c => c.id === args.conceptId)) return fail('当前书组中找不到指定的概念词卡。')
          target = { kind: 'concept', conceptId: args.conceptId }
        } else {
          return fail('请提供 citationId、sourceId+quote、chapterId+blockId 或 conceptId。')
        }
        const link: EvidenceLink = { label: scrub(args.label.trim(), secretKey), target }
        addEvidence(link)
        return ok({ recorded: true, evidence: link })
      },
    }))

    const openLocationParams = obj({
      label: str({ minLength: 1, maxLength: 120 }),
      description: opt(str({ minLength: 1, maxLength: 240 })),
      kind: oneOf(['block', 'reader', 'source', 'concept', 'note']),
      chapterId: opt(str({ minLength: 1, maxLength: 256 })),
      blockId: opt(str({ minLength: 1, maxLength: 256 })),
      quote: opt(str({ minLength: 1, maxLength: 1000 })),
      citationId: opt(str({ minLength: 1, maxLength: 256 })),
      sourceId: opt(str({ minLength: 1, maxLength: 256 })),
      block: opt(int({ minimum: 0, maximum: 500000 })),
      conceptId: opt(str({ minLength: 1, maxLength: 256 })),
      noteId: opt(str({ minLength: 1, maxLength: 256 })),
      })
    if (intents.explicitNavigation) tools.push(defineTool({
      name: 'open_location',
      label: '正在定位阅读位置',
      description: '当用户要求跳转、定位或打开某处读本段落、原著引文、概念词卡或已授权普通笔记时，创建一个含精确 target 的导航动作。',
      parameters: openLocationParams,
      async execute(_id, args: Static<typeof openLocationParams>, signal) {
        signal?.throwIfAborted()
        let target: ReadingTarget | undefined
        if (args.kind === 'block' || args.kind === 'reader') {
          if (!args.chapterId || !args.blockId) return fail('定位读本需要提供 chapterId 和 blockId。')
          const ch = group.chapters.find(c => c.id === args.chapterId)
          const blk = ch?.blocks.find(b => b.id === args.blockId)
          if (!ch || !blk) return fail('当前书组中找不到该读本段落。')
          if (args.kind === 'reader' && args.quote) {
            const idx = blk.text.indexOf(args.quote)
            if (idx >= 0 && validRange(blk.text, idx, idx + args.quote.length, args.quote)) {
              target = { kind: 'reader', chapterId: ch.id, blockId: blk.id, from: idx, to: idx + args.quote.length, text: args.quote }
            }
          }
          target ??= { kind: 'block', chapterId: ch.id, blockId: blk.id }
        } else if (args.kind === 'source') {
          const verified = args.citationId
            ? (verifiedCitations.get(args.citationId) ?? verifyCitationInBundle(bundle, { citationId: args.citationId }).citation)
            : verifyCitationInBundle(bundle, { sourceId: args.sourceId, block: args.block, quote: args.quote }).citation
          if (!verified) return fail('未能定位到当前书组的原著出处，请先核验原著位置。')
          target = {
            kind: 'source',
            sourceId: verified.sourceId,
            block: verified.block,
            from: verified.offset,
            to: verified.offset + verified.quote.length,
            text: verified.quote,
          }
        } else if (args.kind === 'concept') {
          if (!args.conceptId || !group.concepts.some(c => c.id === args.conceptId)) {
            return fail('当前书组中找不到该概念词卡。')
          }
          target = { kind: 'concept', conceptId: args.conceptId }
        } else if (args.kind === 'note') {
          if (!args.noteId) return fail('定位笔记需要提供 noteId。')
          const checked = validateReadingTarget(db, bundle, { kind: 'note', id: args.noteId }, notePermission)
          if (!lookupEnabled() || !checked.ok) return fail('该笔记已不可定位。')
          privacyTracker.recordNoteAccess([args.noteId])
          target = { kind: 'note', id: args.noteId }
        }
        if (!target) return fail('无法构建有效的导航目标。')
        const action: AgentAction = {
          id: `nav:${requestId}:${++navSeq}`,
          label: scrub(args.label.trim(), secretKey),
          ...(args.description?.trim() ? { description: scrub(args.description.trim(), secretKey) } : {}),
          status: 'applied',
          canUndo: false,
          target,
        }
        actions.push(action)
        send({ type: 'action', action })
        return ok({ action })
      },
    }))
  }

  // 3. App view destination tool (safe handoff to local UI for settings/backup/commission/tasks/notes/search/graph)
  if (workbench && intents.explicitNavigation) {
    tools.push(defineTool({
      name: 'open_app_view',
      label: '正在准备界面入口',
      description: '当用户要求前往设置、新建委托、任务进度、笔记面板、全文搜索、关系图谱或备份恢复时，返回对应本地应用入口（不直接修改密钥、文件、备份或删除书组）。',
      parameters: obj({
        destination: oneOf(['settings', 'commission', 'tasks', 'notes', 'search', 'graph', 'backup']),
        reason: opt(str({ minLength: 1, maxLength: 200 })),
      }),
      async execute(_id, { destination: dest, reason }, signal) {
        signal?.throwIfAborted()
        destination = dest
        return ok({
          destination: dest,
          reason: reason ? scrub(reason.trim(), secretKey) : undefined,
          status: '已附带对应本地界面入口，用户点击即可进入操作。',
        })
      },
    }))
  }

  // 4. Privacy-gated ordinary notes search/read tool
  if (workbench && !notePermission.disabled && (notePermission.canSearch || notePermission.attachedIds.size > 0)) {
    tools.push(defineTool({
      name: 'search_notes',
      label: '正在查阅普通笔记',
      description: notePermission.canSearch
        ? '在当前书组内检索普通有效笔记（自动排除私密、回收站及跨组笔记），返回 id、正文、摘录、标签与 revision。'
        : '仅查阅本轮用户手动附加的普通有效笔记（不能搜索书组内其他笔记）。',
      parameters: obj({
        query: opt(str({ maxLength: 160 })),
        tag: opt(str({ maxLength: 80 })),
        limit: opt(int({ minimum: 1, maximum: 20 })),
      }),
      async execute(_id, { query, tag, limit = 10 }, signal) {
        signal?.throwIfAborted()
        if (notePermission.disabled || !lookupEnabled()) return fail('当前设置或本轮上下文已禁用笔记查阅。')
        const raw = notePermission.canSearch
          ? loadLiveOrdinaryNotes(db, groupId)
          : loadLiveOrdinaryNotes(db, groupId, notePermission.attachedIds)
        const q = query?.trim().toLowerCase()
        const wantedTag = tag?.trim()
        const matched = raw.filter(note => {
          if (wantedTag && !note.tags.includes(wantedTag)) return false
          if (!q) return true
          return (
            note.body.toLowerCase().includes(q) ||
            note.excerpt.toLowerCase().includes(q) ||
            note.tags.some(t => t.toLowerCase().includes(q))
          )
        })
        // Re-verify live DB right before returning to prevent concurrent privatization/trashing leaks
        const verified = matched
          .slice(0, Math.max(1, Math.min(20, limit)))
          .filter(note => isLiveOrdinaryNote(db, groupId, note.id))
        privacyTracker.recordNoteAccess(verified.map(n => n.id))
        return ok({
          scope: notePermission.canSearch ? 'group_ordinary_notes' : 'attached_notes_only',
          count: verified.length,
          notes: verified.map(({ id, body, excerpt, tags, revision }) => ({
            id,
            body: snippet(body, 0, 1200),
            excerpt: snippet(excerpt, 0, 400),
            tags,
            revision,
          })),
        })
      },
    }))
  }

  // 5. Preferences listing tool (only when preferences are enabled and user asks to inspect/manage them)
  if (workbench && includePreferences && intents.explicitPreferencesManage) {
    tools.push(defineTool({
      name: 'list_preferences',
      label: '正在查看偏好设置',
      description: '查看当前书组与全局已保存的显式对话偏好（含 id、scope、text、enabled、revision），便于在用户要求修改或删除时获取版本号。',
      parameters: obj({}),
      async execute(_id, _args, signal) {
        signal?.throwIfAborted()
        if (!includePreferences) return fail('本轮已关闭偏好上下文。')
        return ok({ preferences: workbench.preferences(groupId).map(entry => entry.enabled ? entry : { ...entry, text: undefined }) })
      },
    }))
  }

  // 6. Artifact creation tool (ONLY when explicitly requested!)
  if (workbench && intents.explicitCharts) {
    const createArtifactParams = obj({
      title: str({ minLength: 1, maxLength: 200 }),
      kind: oneOf(['markdown', 'math', 'mermaid', 'table', 'graph', 'image']),
      text: opt(str({ maxLength: 40000 })),
      columns: opt(arr(str({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 20 })),
      rows: opt(arr(arr(str({ maxLength: 2000 }), { maxItems: 20 }), { minItems: 1, maxItems: 200 })),
      graph: opt(obj({
        nodes: arr(obj({
          id: str({ minLength: 1, maxLength: 80 }),
          label: str({ minLength: 1, maxLength: 200 }),
          citationId: opt(str({ minLength: 1, maxLength: 256 })),
          chapterId: opt(str({ minLength: 1, maxLength: 256 })),
          blockId: opt(str({ minLength: 1, maxLength: 256 })),
          conceptId: opt(str({ minLength: 1, maxLength: 256 })),
        }), { minItems: 1, maxItems: 120 }),
        edges: arr(obj({
          from: str({ minLength: 1, maxLength: 80 }),
          to: str({ minLength: 1, maxLength: 80 }),
          label: opt(str({ maxLength: 120 })),
        }), { maxItems: 300 }),
      })),
      image: opt(obj({
        sourceId: str({ minLength: 1, maxLength: 256 }),
        page: opt(int({ minimum: 1, maximum: 50000 })),
        block: opt(int({ minimum: 0, maximum: 500000 })),
        image: opt(int({ minimum: 0, maximum: 200 })),
      })),
      citations: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 30 })),
    })
    tools.push(defineTool({
      name: 'create_artifact',
      label: '正在生成展示对象',
      description: '仅在用户明确要求展示时调用。每个展示对象单独调用。table 必填 columns 字符串数组和 rows 二维字符串数组，每行长度等于列数。mermaid 在 text 中写完整源码，首行 flowchart TD，节点用 A["中文说明"]，不加代码围栏。markdown 和 math 也写在 text。graph 用 nodes 与 edges。图片只能使用本地 sourceId + page 或 block/image 索引。',
      parameters: createArtifactParams,
      async execute(_id, args: Static<typeof createArtifactParams>, signal) {
        signal?.throwIfAborted()
        if (args.kind === 'image' && !effectiveLookup) return fail('请开启查阅后再定位原著插图。')
        let content: ArtifactContent
        if (args.kind === 'markdown' || args.kind === 'math' || args.kind === 'mermaid') {
          content = { kind: args.kind, text: args.text ?? '' }
        } else if (args.kind === 'table') {
          content = { kind: 'table', columns: args.columns ?? [], rows: args.rows ?? [] }
        } else if (args.kind === 'graph') {
          const rawNodes = args.graph?.nodes ?? []
          const nodes = rawNodes.map(node => {
            let target: ReadingTarget | undefined
            if (node.conceptId) {
              target = { kind: 'concept', conceptId: node.conceptId }
            } else if (node.chapterId && node.blockId) {
              target = { kind: 'block', chapterId: node.chapterId, blockId: node.blockId }
            } else if (node.citationId) {
              const cite = verifiedCitations.get(node.citationId) ?? verifyCitationInBundle(bundle, { citationId: node.citationId }).citation
              if (cite) {
                target = {
                  kind: 'source',
                  sourceId: cite.sourceId,
                  block: cite.block,
                  from: cite.offset,
                  to: cite.offset + cite.quote.length,
                  text: cite.quote,
                }
              }
            }
            return {
              id: node.id,
              label: node.label,
              ...(target ? { target } : {}),
              ...(node.citationId && Object.hasOwn(group.citations, node.citationId) ? { citationId: node.citationId } : {}),
            }
          })
          content = { kind: 'graph', graph: { nodes, edges: args.graph?.edges ?? [] } }
        } else {
          content = { kind: 'image', image: args.image ?? { sourceId: '' } }
        }

        const artifactSyntaxErrors = artifactFailures.get(content.kind) ?? 0
        if (artifactSyntaxErrors >= 2) {
          return fail('图表自主修正次数已用完，请改为纯文本说明。')
        }
        const validated = await validateAndBuildArtifact({
          db,
          dataDir,
          bundle,
          title: args.title,
          content,
          citations: args.citations?.filter(cid => Object.hasOwn(group.citations, cid)),
          range: selection.range,
          verifiedCitations: new Set([...offered, ...verifiedCitations.keys()]),
          notePermission,
          secretKey,
          signal,
        })
        signal?.throwIfAborted()

        if (!validated.ok) {
          artifactFailures.set(content.kind, artifactSyntaxErrors + 1)
          if (artifactSyntaxErrors === 0) {
            return fail(`图表或展示对象校验失败：${validated.reason} 请修正后重新调用 create_artifact（仅允许一次自主修正）。`)
          }
          return fail(`图表或展示对象再次校验失败：${validated.reason} 已用完一次自主修正机会，请改为纯文本说明。`)
        }

        artifactFailures.delete(content.kind)
        const stored = workbench.storeArtifact(groupId, threadId, assistantMessageId, validated.artifact)
        for (const citationId of args.citations ?? []) {
          if (Object.hasOwn(group.citations, citationId)) continue
          const cite = verifiedCitations.get(citationId)
          if (cite) addEvidence({ label: cite.label, target: {
            kind: 'source', sourceId: cite.sourceId, block: cite.block,
            from: cite.offset, to: cite.offset + cite.quote.length, text: cite.quote,
          } })
        }
        artifacts.push(stored)
        send({ type: 'artifact', artifact: stored })
        let noteStatus: string | undefined
        if (intents.saveArtifactAsNote && !existingActions.length && !completedChanges.has('create_note')) {
          try {
            const { action } = persistChange({
              kind: 'create_note', body: '', artifactId: stored.id, targets: rangeToReaderTargets(selection.range),
            })
            noteStatus = action.label
          } catch {
            noteStatus = '已保存展示对象，笔记保存失败。可在本轮用 save_personal_change 重试。'
          }
        }
        return ok({
          artifactId: stored.id,
          title: stored.title,
          kind: stored.content.kind,
          status: '展示对象已保存并显示在工作台画布中。',
          noteStatus,
        })
      },
    }))
  }

  // 7. Structured rewrite preview tool (ONLY when context.preview is injected AND rewrite intent is explicit!)
  if (preview && intents.explicitRewrite && (selection.range || effectiveLookup)) {
    const proposeRewriteParams = obj({
      paragraphs: arr(obj({
        text: str({ minLength: 1, maxLength: 20000 }),
        citations: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 64 })),
      }), { minItems: 1, maxItems: 64 }),
      evidence: opt(arr(obj({
        id: opt(str({ minLength: 1, maxLength: 256 })),
        sourceId: str({ minLength: 1, maxLength: 256 }),
        block: int({ minimum: 0, maximum: 500000 }),
        quote: str({ minLength: 1, maxLength: 2000 }),
        label: opt(str({ minLength: 1, maxLength: 200 })),
        offset: opt(int({ minimum: 0, maximum: 500000 })),
      }), { maxItems: 64 })),
      targetBlocks: opt(arr(obj({
        chapterId: str({ minLength: 1, maxLength: 256 }),
        blockId: str({ minLength: 1, maxLength: 256 }),
      }), { minItems: 1, maxItems: 64 })),
    })
    tools.push(defineTool({
      name: 'propose_rewrite',
      label: '正在生成改写预览',
      description: '为选中正文生成结构化改写预览。每段 citations 填已核验的原著编号。引号内只放该段出处中逐字一致的原话，解释、类比和强调词不用引号。若返回 citationIssues，修正后重新提交完整预览。绝不直接采纳写回。',
      parameters: proposeRewriteParams,
      async execute(_id, args: Static<typeof proposeRewriteParams>, signal) {
        signal?.throwIfAborted()
        const latestBundle = getBundle(groupId)
        if (!latestBundle || latestBundle.group.id !== groupId) return fail('当前书组已移除。')
        if (!effectiveLookup && args.evidence?.length) return fail('当前轮次已关闭原著查阅，无法加入新引文。')

        let range: PassageRange | undefined = selection.range
        if (!range && args.targetBlocks?.length) {
          const parts: PassageRange['parts'] = []
          for (const ref of args.targetBlocks) {
            const ch = latestBundle.group.chapters.find(c => c.id === ref.chapterId)
            const blk = ch?.blocks.find(b => b.id === ref.blockId)
            if (!ch || !blk) return fail(`找不到目标段落 ${ref.chapterId}/${ref.blockId}。`)
            parts.push({ chapterId: ch.id, blockId: blk.id, from: 0, to: blk.text.length, text: blk.text })
          }
          range = { parts }
        }
        if (!range?.parts.length) {
          return fail('缺少要改写的选区，请先请用户划选正文或在 targetBlocks 中指定段落。')
        }

        try {
          validateReadingSelection(latestBundle, { intent: 'rewrite', question: '', range }, { allowStructuredRewrite: true })
        } catch (error) {
          return fail(error instanceof Error ? error.message : '改写范围已变化，请重新划选。')
        }

        // Revalidate every supplied new primary-source evidence item against latestBundle.sources
        const evidenceMap = new Map<string, Citation>()
        for (const rawCite of args.evidence ?? []) {
          const verified = verifyCitationInBundle(latestBundle, {
            citationId: rawCite.id,
            sourceId: rawCite.sourceId,
            block: rawCite.block,
            offset: rawCite.offset,
            quote: rawCite.quote,
            label: rawCite.label,
          })
          if (!verified.verified || !verified.citation) {
            return fail(`新原文证据核验失败（${rawCite.quote.slice(0, 30)}）：${verified.reason || '原著中未找到一致引语。'}`)
          }
          const requestedId = rawCite.id?.trim()
          if (requestedId && Object.hasOwn(latestBundle.group.citations, requestedId) && requestedId !== verified.citation.id) {
            return fail(`新原文证据编号 ${requestedId} 与读本已有引文冲突，请更换编号或省略 id。`)
          }
          const finalCitation: Citation = requestedId
            ? { ...verified.citation, id: requestedId }
            : verified.citation
          evidenceMap.set(finalCitation.id, finalCitation)
          verifiedCitations.set(finalCitation.id, finalCitation)
          if (verified.evidence) addEvidence(verified.evidence)
        }

        // Validate paragraphs & their citations; auto-attach turn-verified Citations if referenced by ID
        const paragraphs: RewriteCandidate['paragraphs'] = []
        for (const [idx, p] of args.paragraphs.entries()) {
          const cleanText = scrub(p.text.trim(), secretKey)
          if (!cleanText) return fail(`第 ${idx + 1} 段改写文本不能为空。`)
          const cites: string[] = []
          for (const cid of p.citations ?? []) {
            if (Object.hasOwn(latestBundle.group.citations, cid)) {
              const verifiedExisting = verifyCitationInBundle(latestBundle, { citationId: cid })
              if (!verifiedExisting.verified) return fail(`引文编号 ${cid} 无法在原著中核验，请先核实。`)
              if (!cites.includes(cid)) cites.push(cid)
            } else if (evidenceMap.has(cid)) {
              if (!cites.includes(cid)) cites.push(cid)
            } else if (verifiedCitations.has(cid)) {
              const turnCite = verifiedCitations.get(cid)!
              evidenceMap.set(turnCite.id, turnCite)
              if (!cites.includes(cid)) cites.push(cid)
            } else {
              return fail(`第 ${idx + 1} 段引用了未核验的出处编号 ${cid}。请先用 verify_citation 核实原句或将其加入 evidence。`)
            }
          }
          paragraphs.push({ text: cleanText, citations: cites })
        }

        const candidate: RewriteCandidate = {
          range,
          paragraphs,
          ...(evidenceMap.size ? { evidence: [...evidenceMap.values()] } : {}),
        }

        try {
          const generated = preview(groupId, candidate)
          latestCandidate = candidate
          publishPreview(generated)
          return ok({
            previewId: generated.id,
            notes: generated.notes,
            highlights: generated.highlights,
            terms: generated.terms,
            ...(generated.blocked ? { blocked: generated.blocked } : {}),
            ...(generated.citationIssues ? { citationIssues: generated.citationIssues } : {}),
            status: generated.citationIssues
              ? '引文待修正。按段号检查原话和出处，改用已核验的逐字原句，转述请明确归为解释。保留各段原著依据，重新调用 propose_rewrite。'
              : generated.blocked
                ? '已生成只读改写预览（当前选区不可直接写回正文，可查看或存为笔记）。'
                : '已生成改写预览，等待用户在界面点击「采纳替换」。',
          })
        } catch (error) {
          const detail = error instanceof Error ? error.message : '生成改写预览失败'
          return fail(`无法生成改写预览：${detail}`)
        }
      },
    }))
  }

  // 8. Personal write / preference tool (ONLY when workbench is injected AND user explicitly requests write/preference!)
  if (workbench && intents.explicitWrite) {
    const savePersonalChangeParams = obj({
      kind: oneOf(['create_note', 'append_note', 'organize_notes', 'save_concept', 'save_preference', 'manage_preferences']),
      body: opt(str({ maxLength: 50000 })),
      tags: opt(arr(str({ maxLength: 80 }), { maxItems: 20 })),
      attachSelection: opt(bool()),
      conceptIds: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 10 })),
      blockRefs: opt(arr(obj({
        chapterId: str({ minLength: 1, maxLength: 256 }),
        blockId: str({ minLength: 1, maxLength: 256 }),
      }), { maxItems: 10 })),
      citationIds: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 10 })),
      artifactId: opt(str({ minLength: 1, maxLength: 256 })),
      noteId: opt(str({ minLength: 1, maxLength: 256 })),
      revision: opt(int({ minimum: 1, maximum: 1000000 })),
      notes: opt(arr(obj({
        id: str({ minLength: 1, maxLength: 256 }),
        revision: int({ minimum: 1, maximum: 1000000 }),
      }), { minItems: 1, maxItems: 50 })),
      trash: opt(bool()),
      title: opt(str({ minLength: 1, maxLength: 200 })),
      definition: opt(str({ minLength: 1, maxLength: 4000 })),
      bookId: opt(str({ minLength: 1, maxLength: 256 })),
      text: opt(str({ minLength: 1, maxLength: 1000 })),
      scope: opt(oneOf(['group', 'global'])),
      preferenceId: opt(str({ minLength: 1, maxLength: 256 })),
      enabled: opt(bool()),
      remove: opt(bool()),
    })
    tools.push(defineTool({
      name: 'save_personal_change',
      label: '正在保存个人记录',
      description: '仅在用户明确要求时写入个人记录：单条新建笔记（create_note，自动关联当前选区，不手抄坐标）、追加笔记（append_note）、整理/覆盖/删除笔记（organize_notes，由工作台建 pending 确认）、补充个人词卡（save_concept）、保存偏好（save_preference，默认 group，仅用户明确要求全部书组才用 global）或管理偏好（manage_preferences，建 pending）。',
      parameters: savePersonalChangeParams,
      async execute(_id, args: Static<typeof savePersonalChangeParams>, signal) {
        signal?.throwIfAborted()
        if (existingActions.length) {
          return ok({ actions: existingActions.map(({ id, label, status }) => ({ id, label, status })),
            status: '本请求已有操作回执。请依据回执答复。' })
        }
        if (!intents.allowedChanges.has(args.kind)) return fail('本轮未明确要求这类个人记录操作。')
        if (completedChanges.has(args.kind)) return fail('本轮已完成这项个人记录操作。')

        const resolveArtifactId = (id?: string): string | undefined => {
          if (!id) return undefined
          if (artifacts.some(a => a.id === id)) return id
          if (workbench.artifact(groupId, id)) return id
          return undefined
        }

        let change: PersonalChange
        if (args.kind === 'create_note') {
          const body = scrub((args.body ?? '').trim(), secretKey)
          const targets: NoteTarget[] = []
          if (args.attachSelection !== false && selection.range?.parts.length) {
            targets.push(...rangeToReaderTargets(selection.range))
          }
          if (effectiveLookup) {
            for (const cid of args.conceptIds ?? []) {
              if (group.concepts.some(c => c.id === cid)) targets.push({ kind: 'concept', conceptId: cid })
            }
            for (const ref of args.blockRefs ?? []) {
              const ch = group.chapters.find(c => c.id === ref.chapterId)
              if (ch?.blocks.some(b => b.id === ref.blockId)) {
                targets.push({ kind: 'block', chapterId: ref.chapterId, blockId: ref.blockId })
              }
            }
            for (const citeId of args.citationIds ?? []) {
              const cite = verifiedCitations.get(citeId) ??
                (Object.hasOwn(group.citations, citeId) ? verifyCitationInBundle(bundle, { citationId: citeId }).citation : undefined)
              if (cite) {
                targets.push({
                  kind: 'source',
                  sourceId: cite.sourceId,
                  block: cite.block,
                  from: cite.offset,
                  to: cite.offset + cite.quote.length,
                  text: cite.quote,
                })
              }
            }
          }
          const artifactId = resolveArtifactId(args.artifactId)
          if (args.artifactId && !artifactId) return fail(`找不到当前书组的展示对象 ${args.artifactId}。`)
          if (!body && !targets.length && !artifactId) return fail('新建笔记需要提供非空正文内容。')
          change = {
            kind: 'create_note',
            body,
            ...(args.tags?.length ? { tags: args.tags.map(t => scrub(t, secretKey)) } : {}),
            ...(targets.length ? { targets } : {}),
            ...(artifactId ? { artifactId } : {}),
          }
        } else if (args.kind === 'append_note') {
          if (!args.noteId || args.revision === undefined || !args.body?.trim()) {
            return fail('追加笔记必须提供 noteId、revision 和追加正文 body。')
          }
          if (notePermission.disabled || !lookupEnabled() || (!notePermission.canSearch && !notePermission.attachedIds.has(args.noteId))) {
            return fail('当前未授权操作该笔记。')
          }
          if (!isLiveOrdinaryNote(db, groupId, args.noteId)) {
            return fail('目标笔记不存在、属于其他书组，或已设为私密/移入回收站，不能追加。')
          }
          const artifactId = resolveArtifactId(args.artifactId)
          if (args.artifactId && !artifactId) return fail(`找不到当前书组的展示对象 ${args.artifactId}。`)
          change = {
            kind: 'append_note',
            noteId: args.noteId,
            revision: args.revision,
            body: scrub(args.body.trim(), secretKey),
            ...(artifactId ? { artifactId } : {}),
          }
        } else if (args.kind === 'organize_notes') {
          if (!args.notes?.length) return fail('整理或批量操作笔记必须提供 notes（含 id 与 revision）。')
          if (args.tags === undefined && args.body === undefined && args.trash === undefined) {
            return fail('请指定整理操作内容（tags、body 或 trash）。')
          }
          if (notePermission.disabled || !lookupEnabled()) return fail('当前未开启笔记权限，不能整理笔记。')
          for (const target of args.notes) {
            if (!notePermission.canSearch && !notePermission.attachedIds.has(target.id)) {
              return fail(`笔记 ${target.id} 未获本轮授权。`)
            }
            if (!isLiveOrdinaryNote(db, groupId, target.id)) {
              return fail(`笔记 ${target.id} 不存在、属于其他书组，或已设为私密/移入回收站。`)
            }
          }
          change = {
            kind: 'organize_notes',
            notes: args.notes,
            ...(args.tags ? { tags: args.tags.map(t => scrub(t, secretKey)) } : {}),
            ...(args.body !== undefined ? { body: scrub(args.body, secretKey) } : {}),
            ...(args.trash !== undefined ? { trash: args.trash } : {}),
          }
        } else if (args.kind === 'save_concept') {
          if (!effectiveLookup) return fail('当前已关闭书组查阅，无法补充概念词卡。')
          if (!args.title?.trim() || !args.definition?.trim()) {
            return fail('补充个人词卡必须提供 title 和 definition。')
          }
          if (args.bookId && !group.books.some(b => b.id === args.bookId)) {
            return fail(`当前书组找不到书目 ${args.bookId}。`)
          }
          const validCites = (args.citationIds ?? []).filter(cid => Object.hasOwn(group.citations, cid) && verifyCitationInBundle(bundle, { citationId: cid }).verified)
          const artifactId = resolveArtifactId(args.artifactId)
          if (args.artifactId && !artifactId) return fail(`找不到当前书组的展示对象 ${args.artifactId}。`)
          change = {
            kind: 'save_concept',
            title: scrub(args.title.trim(), secretKey),
            definition: scrub(args.definition.trim(), secretKey),
            ...(args.bookId ? { bookId: args.bookId } : {}),
            ...(validCites.length ? { citations: validCites } : {}),
            ...(artifactId ? { artifactId } : {}),
          }
        } else if (args.kind === 'save_preference') {
          if (!args.text?.trim()) return fail('保存偏好必须提供偏好内容 text。')
          change = {
            kind: 'save_preference',
            text: scrub(args.text.trim(), secretKey),
            scope: intents.globalPreference ? 'global' : 'group',
          }
        } else {
          // manage_preferences
          if (!includePreferences) return fail('本轮已关闭偏好上下文，无法修改已有偏好。')
          if (!args.preferenceId || args.revision === undefined) {
            return fail('管理已有偏好必须提供 preferenceId 和 revision（可先调用 list_preferences 获取）。')
          }
          if (args.text === undefined && args.enabled === undefined && args.remove === undefined) {
            return fail('请指定要调整的偏好字段（text、enabled 或 remove）。')
          }
          change = {
            kind: 'manage_preferences',
            id: args.preferenceId,
            revision: args.revision,
            ...(args.text !== undefined ? { text: scrub(args.text.trim(), secretKey) } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.remove !== undefined ? { remove: args.remove } : {}),
          }
        }

        try {
          const { opId, action } = persistChange(change)
          if (change.kind === 'append_note') privacyTracker.recordNoteAccess([change.noteId])
          if (change.kind === 'organize_notes') privacyTracker.recordNoteAccess(change.notes.map(note => note.id))
          return ok({
            opId,
            action: { id: action.id, label: action.label, status: action.status, canUndo: action.canUndo },
            status: action.status === 'pending'
              ? '已创建待确认操作，请在界面确认后执行。'
              : '已保存个人记录，支持随时撤销。',
          })
        } catch (error) {
          const detail = error instanceof Error ? error.message : '保存个人记录失败'
          return fail(`保存失败：${detail}`)
        }
      },
    }))
  }

  return {
    tools,
    artifacts,
    actions,
    evidence,
    verifiedCitations,
    getPreview: () => latestPreview,
    getDestination: () => destination,
    addEvidence,
  }
}
