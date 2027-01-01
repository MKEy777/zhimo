import type { DatabaseSync } from 'node:sqlite'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import type { AgentContext } from '../../contract.js'
import type { ProjectResult } from '../../../shared/agent-provider.js'
import type { Commission } from '../../../shared/commission.js'
import type { Citation, ReadingBundle } from '../../../shared/types.js'
import type { AgentAction, Artifact, EvidenceLink, RewritePreview } from '../../../shared/workbench.js'
import type { SearchEngine } from '../../search/engine.js'
import type { GroupMapCache } from '../../reading-agent/map.js'
import { RESEARCH_TOOL_NAMES } from '../../reading-agent/research.js'
import { buildP6ReadingTools, readGroupTaskStatus } from '../../reading-agent/tools.js'
import { verifyCitationInBundle } from '../../reading-agent/search.js'
import { createPrivacyTracker } from '../../reading-agent/privacy.js'
import { analyzeTurnIntents } from '../../reading-agent/selection.js'
import type { ReadingTurnPlan } from '../reading-turn.js'
import { loadReadingSkills } from '../../reading-agent/skills.js'
import { loadResearchSkill, pinnedSkill } from '../../skills.js'
import { readingTools } from '../reading-tools.js'
import { AgentProblem } from '../problem.js'
import type { Conversation } from '../project-store.js'
import type { StudioTool } from './gateway.js'

export interface ProjectLibrary extends AgentContext {
  mapCache: GroupMapCache
  searchEngine: SearchEngine
  lookup(): boolean
}
type ReadingUpdate =
  | { type: 'evidence'; evidence: EvidenceLink }
  | { type: 'action'; action: AgentAction }
  | { type: 'rewrite_preview'; preview: RewritePreview }
  | { type: 'artifact'; artifact: Artifact }

interface ToolContext {
  db: DatabaseSync
  library: ProjectLibrary
  session: Conversation
  request: string
  save(tool: string, value: Omit<ProjectResult, 'id'>): ProjectResult
  publish?(event: ReadingUpdate): void
}

function invalid(message: string): never { throw new AgentProblem(422, message) }

const identifier = str({ minLength: 1, maxLength: 256 })
const exposed = new Set(['get_group_map', 'get_reading_progress', 'get_toc', 'read_paragraphs', 'find_source',
  'search_reader', 'read_paragraph', 'find_concept', 'find_concept_relations', 'search_sources',
  'read_source_context', 'list_source_images', 'get_task_status', ...RESEARCH_TOOL_NAMES])

export function adapt(tool: ToolDefinition): StudioTool {
  return {
    name: tool.name, description: tool.description, parameters: tool.parameters,
    async execute(args, signal) {
      // The allow-listed reading functions use their bound Studio context only.
      const result = await tool.execute(tool.name, args, signal, undefined, {} as never)
      const text = result.content.find(part => part.type === 'text')?.text
      if (!text || result.isError) invalid(text || '未找到可读取的内容。')
      return JSON.parse(text)
    },
  }
}

interface Guide { name: string; body: string; references: Record<string, string> }

function skillTool(skills: Guide[]): StudioTool {
  return {
    name: 'read_skill', description: '按名称读取本次任务授权的知墨技能。reference 可填返回的参考指南名称。',
    parameters: obj({ name: oneOf(skills.map(skill => skill.name)), reference: opt(identifier) }),
    async execute({ name, reference }) {
      const skill = skills.find(item => item.name === name)
      if (!skill) invalid('当前会话未授权该技能。')
      if (typeof reference === 'string') {
        if (!Object.hasOwn(skill.references, reference)) invalid('参考指南不存在。请从技能列出的名称选择。')
        return { name, reference, body: skill.references[reference] }
      }
      return { name, body: skill.body, references: Object.keys(skill.references) }
    },
  }
}

function sourceEvidence(cite: Citation): EvidenceLink {
  return {
    label: cite.label,
    target: {
      kind: 'source', sourceId: cite.sourceId, block: cite.block,
      from: cite.offset, to: cite.offset + cite.quote.length, text: cite.quote,
    },
  }
}

function evidenceTools(bundle: ReadingBundle, save: ToolContext['save'], publish?: ToolContext['publish']): StudioTool[] {
  const verified = new Map<string, Citation>()
  function citations(ids: string[]) {
    return [...new Set(ids)].map(id => {
      const cite = verified.get(id)
      if (!cite) invalid('请先用 verify_citation 核对本轮的每条原著引文。')
      const book = bundle.group.books.find(row => row.id === cite.bookId)
      const source = bundle.sources.find(row => row.id === cite.sourceId)
      if (!book || !source || source.bookId !== cite.bookId ||
        !source.blocks[cite.block]?.text.startsWith(cite.quote, cite.offset)) invalid('引文已失效，请重新核对原著。')
      return { ...cite, book: book.title }
    })
  }
  function submit(name: string, value: Omit<ProjectResult, 'id'>) {
    const result = save(name, value)
    return { recorded: true, receipt: result.id, citations: result.citations.map(item => item.id) }
  }
  return [
    {
      name: 'verify_citation',
      description: '核对引文编号 citationId，或用 sourceId、block 和原文 quote 核对原句。返回本轮可提交的 citation.id。',
      parameters: obj({ citationId: opt(identifier), sourceId: opt(identifier), block: opt(int({ minimum: 0 })),
        offset: opt(int({ minimum: 0 })), quote: opt(str({ minLength: 1, maxLength: 2000 })) }),
      async execute(input) {
        if (input.citationId ? Object.keys(input).length !== 1 :
          !input.sourceId || input.block === undefined || !input.quote) invalid('请单独提供引文编号，或提供来源、段号和原句。')
        const result = verifyCitationInBundle(bundle, input)
        const cite = result.citation
        if (!result.verified || !cite) invalid(result.reason || '无法核验原句。')
        verified.set(cite.id, cite)
        publish?.({ type: 'evidence', evidence: result.evidence ?? sourceEvidence(cite) })
        return result
      },
    },
    {
      name: 'record_evidence', records: true,
      description: '保存一条用 verify_citation 核对过的原句到本次精读会话。使用返回的 citation.id。',
      parameters: obj({ citationId: identifier }),
      async execute({ citationId }) {
        const rows = citations([String(citationId)])
        publish?.({ type: 'evidence', evidence: sourceEvidence(rows[0]) })
        return submit('record_evidence', { title: rows[0].label, citations: rows })
      },
    },
    {
      name: 'submit_research_result', records: true,
      description: '提交一份精读取证小结，附本轮已核实的原句编号。仅保存到当前会话，引用和小结分开显示。',
      parameters: obj({ title: str({ minLength: 1, maxLength: 120 }), summary: str({ minLength: 1, maxLength: 3000 }),
        citationIds: arr(identifier, { minItems: 1, maxItems: 12 }) }),
      async execute(input) {
        const title = String(input.title).trim()
        const summary = String(input.summary).trim()
        if (!title || !summary) invalid('请提供标题和小结。')
        return submit('submit_research_result', { title, summary, citations: citations(input.citationIds as string[]) })
      },
    },
  ]
}

function reading(context: ToolContext, original: ReadingBundle, turn?: ReadingTurnPlan) {
  const { db, library, session, request, save } = context
  const group = original.group
  const personal = new Set(group.concepts.filter(concept => concept.personal).map(concept => concept.id))
  const bundle = {
    ...original,
    group: { ...group, concepts: group.concepts.filter(concept => !personal.has(concept.id))
      .map(concept => ({ ...concept, links: concept.links?.filter(link => !personal.has(link.to)) })) },
  }
  const basic = readingTools(bundle, library.dataDir)
  const notePermission = turn?.notePermission ?? { disabled: true, canSearch: false, attachedIds: new Set<string>(), attachedNotes: [] }
  const extra = buildP6ReadingTools({
    db, dataDir: library.dataDir, bundle, getBundle: id => id === group.id && library.getBundle(id) === original ? bundle : undefined,
    threadId: session.id, assistantMessageId: request, requestId: request, secretKey: '',
    selection: turn?.selection ?? { parts: [] }, intents: turn?.intents ?? analyzeTurnIntents({ question: '', intent: 'ask' }),
    effectiveLookup: true, includePosition: true, includePreferences: false, lookupEnabled: library.lookup,
    notePermission, privacyTracker: createPrivacyTracker([...notePermission.attachedIds]),
    workbench: library.workbench, preview: turn?.intents.explicitRewrite ? library.preview : undefined,
    searchEngine: library.searchEngine,
    mapCache: library.mapCache, refs: basic.refs, offered: basic.offered,
    send(event) {
      if (event.type === 'evidence' || event.type === 'action' || event.type === 'rewrite_preview' || event.type === 'artifact') {
        context.publish?.(event)
      }
    },
  })
  const names = new Set(exposed)
  if (!notePermission.disabled && (notePermission.canSearch || notePermission.attachedIds.size > 0)) names.add('search_notes')
  if (turn?.intents.explicitNavigation) names.add('open_location')
  if (turn?.intents.explicitRewrite && library.preview) names.add('propose_rewrite')
  if (turn?.intents.explicitCharts && library.workbench) names.add('create_artifact')
  if (turn?.intents.explicitWrite && library.workbench) names.add('save_personal_change')
  const map = new Map([...basic.tools, ...extra.tools].filter(tool => names.has(tool.name)).map(tool => [tool.name, adapt(tool)]))
  const relations = map.get('find_concept_relations')
  if (relations) relations.description = '查看当前书组的概念释义、辨析、关系和出处。'
  const guides = !turn || extra.tools.some(tool => tool.name === 'read_skill')
    ? [skillTool([...loadReadingSkills().values()])]
    : []
  return [...guides, ...map.values(), ...evidenceTools(bundle, save, context.publish)]
}

export function projectCommission(db: DatabaseSync, scope: string, workspace?: string) {
  const row = db.prepare('SELECT state FROM commission WHERE id = ?').get(scope)
  if (!row) return
  const job = JSON.parse(String(row.state)) as Commission & { work?: { workspace?: string } }
  if (job.work?.workspace && job.work.workspace !== workspace) return
  return job
}

function commission(context: ToolContext) {
  const { db, session: { scope } } = context
  function inspect() {
    const job = projectCommission(db, scope, context.session.workspace)
    if (!job) throw new AgentProblem(409, '委托已移除或当前项目无访问权限，请打开其他会话。')
    return job
  }
  const job = inspect()
  const skill = job.skill ? pinnedSkill(db, scope, job.skill) : loadResearchSkill(job.mode ?? 'light')
  const tools: StudioTool[] = [
    skillTool([{ name: skill.info.name, body: skill.body, references: skill.guides }]),
    { name: 'get_task_status', description: '查看本次委托的进度和缺口。', parameters: obj({}),
      async execute() {
        const { question, outline, outlineVersion, usage, usageIncomplete, status, format } = inspect()
        return { ...readGroupTaskStatus(db, scope), question, outline, outlineVersion, usage, usageIncomplete,
          publication: status === 'published' ? { id: scope, format } : undefined }
      } },
    { name: 'get_research_coverage', description: '查看当前委托已记录的通读覆盖和研究缺口。', parameters: obj({}),
      async execute() {
        const result = readGroupTaskStatus(db, scope)
        return 'coverage' in result && result.coverage ? result.coverage : { available: false }
      } },
    { name: 'get_material_overview', description: '查看本次委托的书目及正文规模。', parameters: obj({}),
      async execute() {
        return inspect().materials.map(({ title, author, format, pages, characters, status }) =>
          ({ title, author, format, pages, characters, status }))
      } },
    { name: 'inspect_materials', description: '查看当前委托的体检结果和需要处理的书稿问题。', parameters: obj({}),
      async execute() {
        return inspect().materials.map(({ title, issues }) => ({
          title, count: issues.length, issues: issues.slice(0, 20).map(({ kind, page, decision }) => ({ kind, page, decision })),
        }))
      } },
  ]
  return { tools, temporary: false, check() {
    const current = inspect()
    if (current.mode !== job.mode || current.skill?.version !== job.skill?.version) {
      throw new AgentProblem(409, '委托使用的研究方法已变化，请重新发送。')
    }
  }, instructions: '你正在讨论本次委托，可以读取体检、进度和覆盖记录。可通过 read_skill 读取 ' + skill.info.name + '。' }
}

export function projectTools(context: ToolContext, turn?: ReadingTurnPlan) {
  const { session, library } = context
  if (!library.lookup()) return { tools: [], temporary: false, check() {}, instructions: '用户已关闭查阅，仅根据本轮问题回答。' }
  if (session.kind === 'commission') return commission(context)
  if (session.kind === 'shelf') {
    const list: StudioTool = {
      name: 'list_groups', description: '列出当前书架可见的读本标题。', parameters: obj({}),
      async execute() { return (library.listGroups?.() ?? []).map(({ title }) => ({ title })) },
    }
    return { tools: [list], temporary: false, check() {}, instructions: '这是书架对话。只有用户询问书架内容时才查阅书目。要查原著，请引导用户进入对应精读会话。' }
  }
  const bundle = library.getBundle(session.scope)
  if (!bundle || bundle.group.id !== session.scope) throw new AgentProblem(409, '当前书组已不可用，请重新选择。')
  const tools = reading(context, bundle, turn)
  return {
    tools,
    temporary: Boolean(turn?.temporary),
    check() {
      if (library.getBundle(session.scope) !== bundle) throw new AgentProblem(409, '书组发生变化，请重新打开会话。')
    },
    instructions: [
      '你正在当前书组的精读对话中。',
      tools.some(tool => tool.name === 'read_skill') && '仅为用户本轮明确要求的流程调用 read_skill。',
      '涉及原著时先用 get_group_map 认路，再检索、回查。引文须调用 verify_citation 逐字核验。',
      bundle.researchArchive && '仅在本书组分页查阅研究资料。可用 search_research、read_book_note、read_concept_synthesis、read_topic_synthesis 和 trace_finding。返回的编号必须再经 verify_citation 才能写入证据。',
      '用户要求保存原句时调用 record_evidence，要求提交查证小结时调用 submit_research_result。以工具回执为准。',
      turn ? '选区、笔记和历史范围以本轮知墨核对结果为准。笔记只在授权的临时回合可读。' :
        '当前工具只能在本轮登记证据和小结。用户笔记、读本正文与研究进度由其他专用入口管理。',
      turn?.intents.explicitNavigation ? '用户要求打开出处、章节或概念时调用 open_location。跳转由知墨完成。' : '',
      turn?.intents.explicitRewrite ? '用户要求改写。调用 propose_rewrite 提交预览，等待用户采纳。不要直接改写正文。' : '',
      turn?.intents.explicitCharts ? '用户要求表格、关系图、流程图、公式或原书插图时调用 create_artifact。每个对象单独提交。' : '',
      turn?.intents.explicitWrite ? '只按本轮明确要求调用 save_personal_change。重复请求沿用已有回执。' : '',
      ...(turn?.lines ?? []),
    ].filter(Boolean).join('\n'),
  }
}
