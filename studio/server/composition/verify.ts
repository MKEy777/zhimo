import { z } from 'zod'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { arr, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema'
import type { CompositionContext, Outline } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, evidenceRow, fit, InvalidReply, modelBooks, paragraph, provenance, requiredBooks, value } from './schema.js'
import type { DraftParagraph, Evidence, SectionDraft } from './schema.js'

const notice = '此处待核实'

function gap(target: string, code: string, detail: string, excerpt?: string) {
  return `[${target}:${code}] ${excerpt ? JSON.stringify(excerpt) + ' — ' : ''}${detail}`
}

export function readGap(message: string) {
  const match = /^\[([\w-]+):([a-z]+)\] (?:("(?:[^"\\]|\\.)*") — )?/.exec(message)
  return {
    target: match?.[1] ?? 's',
    code: match?.[2] ?? 'audit',
    reason: message.slice(match?.[0].length ?? 0),
    excerpt: match?.[3] ? JSON.parse(match[3]) as string : undefined,
  }
}

const distinct = <T>(items: T[]) => [...new Set(items)]
const quotedText = () => /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/gu
type Citations = ReturnType<typeof citationIndex>
type Row = Exclude<DraftParagraph, { kind: 'notice' }>

function validRefs(ids: string[], indexed: Citations) {
  return ids.length > 0 && ids.every(id => indexed.has(id))
}

function paragraphProblems(row: Row, indexed: Citations) {
  const problems: string[] = []
  const sourceIds = provenance(row.refs, indexed)
  if (row.refs.some(id => !indexed.has(id)) ||
      (!row.refs.length && ['quote', 'source', 'analysis'].includes(row.kind))) {
    problems.push(gap(row.id, 'refs', '给本段使用的原著观点绑定有效的证据编号。'))
  }
  if (row.kind === 'quote') {
    if (row.refs.length !== 1 || indexed.get(row.refs[0])?.quote !== row.text) {
      problems.push(gap(row.id, 'quote', '引号内文字需与唯一出处逐字一致。'))
    }
    return problems
  }
  if (row.kind === 'source' && sourceIds.length !== 1) {
    problems.push(gap(row.id, 'attribution', '转述段只归于一部原著。比较请放在分析段。'))
  }
  for (const quoted of row.text.matchAll(quotedText())) {
    const literal = quoted.slice(1).find(Boolean)!
    if (!row.refs.some(id => indexed.get(id)?.quote.includes(literal))) {
      problems.push(gap(row.id, 'quote', '括引内容无法逐字定位，请核对引文或改写为转述。', literal))
    }
  }
  return problems
}

/** A report section is checked against the manuscript and the durable draft only. */
export function checkDraft(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft): string[] {
  const subject = outline.sections[section]
  if (!subject || draft.section !== section) return [gap('s', 'section', '正文与当前节索引不一致，请核对成书检查点。')]
  const indexed = citationIndex(ctx, evidence)
  const problems = [...(draft.pending ?? [])]
  const structural: string[] = []
  const paragraphs = reviewEntries(draft)
  if (distinct(draft.paragraphs.map(row => row.id)).length !== draft.paragraphs.length) {
    problems.push(gap('s', 'identity', '段落编号重复。'))
  }
  if (!paragraphs.some(row => row.kind === 'analysis')) structural.push(gap('s', 'reasoning', '补出从原文依据到本节结论的推理和限定。'))
  for (const row of paragraphs) problems.push(...paragraphProblems(row, indexed))
  for (const id of requiredBooks(outline, section)) {
    const title = ctx.books.find(book => book.id === id)?.title ?? id
    const cited = paragraphs.some(row => validRefs(row.refs, indexed) && provenance(row.refs, indexed).includes(id))
    if (!cited) structural.push(gap(bookKey(ctx, id), 'coverage', `为《${title}》补足有出处的原著依据，或明确标出证据缺口。`))
  }
  const accepted = draft.withheld?.length && draft.paragraphs.some(row => row.kind === 'notice' && row.text === notice)
  return distinct([...problems, ...(accepted ? [] : structural)])
}

const modelIssue = z.object({
  target: value,
  code: z.enum(['support', 'attribution', 'quality']),
  reason: value.max(350),
})
const verdict = z.union([
  z.array(modelIssue),
  z.object({ issues: z.array(modelIssue) }).transform(result => result.issues),
  z.object({ gaps: z.array(modelIssue) }).transform(result => result.gaps),
])

function reviewEntries(draft: SectionDraft): Row[] {
  return draft.paragraphs.filter((row): row is Row => row.kind !== 'notice')
}

const toolHint = '可按需调用 check_paragraph 核对段落或试改稿，调用 find_source 查原句和前后文。可在同一轮并列查多项。工具只查材料，观点是否成立由你判断。'

/** Each editor sees only this section and the commission's locally anchored evidence. */
function editorialTools(ctx: CompositionContext, rows: Row[], indexed: Citations, offered?: Set<string>) {
  const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: undefined })
  function sources(ids: string[]) {
    return distinct(ids).slice(0, 3).flatMap(id => {
      const citation = indexed.get(id)
      if (!citation) return []
      offered?.add(id)
      return [{ ...evidenceRow(ctx, citation, 180), label: citation.label }]
    })
  }
  const id = str({ minLength: 1, maxLength: 80 })
  const parameters = obj({ id, text: opt(str({ minLength: 1, maxLength: 1200 })), refs: opt(arr(id, { maxItems: 12 })),
    kind: opt(oneOf(['scene', 'quote', 'source', 'analysis', 'example'])) })
  return [
    defineTool({
      name: 'check_paragraph', label: '核对段落',
      description: '按段落 id 核查原稿。可提供 text、refs 或 kind 试改，返回引文、出处问题和原著上下文，不会写入改稿。',
      parameters,
      async execute(_call, input: Static<typeof parameters>, signal) {
        signal?.throwIfAborted()
        const current = rows.find(row => row.id === input.id)
        if (!current) return reply({ error: '本节没有这个段落。' })
        const candidate = { ...current, ...input }
        const issues = paragraphProblems(candidate, indexed).map(readGap)
        return reply({ id: candidate.id, issues, passages: sources(candidate.refs) })
      },
    }),
    defineTool({
      name: 'find_source', label: '查找原著依据',
      description: '用证据编号或关键词查本次研究已定位的原文及上下文，返回最多三处可引用的证据。',
      parameters: obj({ query: str({ minLength: 1, maxLength: 160 }) }),
      async execute(_call, { query }, signal) {
        signal?.throwIfAborted()
        const term = query.trim()
        if (!term) return reply([])
        return reply(sources(indexed.has(term) ? [term] : [...indexed.values()]
          .filter(cite => cite.quote.includes(term) || cite.label.includes(term)).map(cite => cite.id)))
      },
    }),
  ]
}

export async function review(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft): Promise<string[]> {
  const local = checkDraft(ctx, outline, evidence, section, draft)
  if (draft.section !== section || !outline.sections[section]) return local
  const indexed = citationIndex(ctx, evidence)
  const rows = reviewEntries(draft)
  const used = distinct(rows.flatMap(row => row.refs)).flatMap(id => {
    const cite = indexed.get(id)
    return cite ? [cite] : []
  })
  const input = { question: outline.question, subject: outline.sections[section], books: modelBooks(ctx), rows }
  const size = budget(ctx) - JSON.stringify(input).length - 1400
  const full = fit(used.map(cite => evidenceRow(ctx, cite, 120)), size)
  const passages = full.length === used.length ? full : fit(used.map(cite => evidenceRow(ctx, cite, 0)), size)
  if (passages.length !== used.length || size < 0) throw new Error('核验材料超出模型上下文。请调大上下文窗口后恢复委托。')
  const result = await complete(ctx, [
    '审查研究报告本节的论证和出处。返回 {issues:[{target,code,reason}]}，逐项报告问题，无问题时 issues 为空。',
    toolHint,
    'target 必须是 rows 内的 id。code 为 support（证据不足或范围扩大）、attribution（观点或原话归属错误）、quality（推理跳步、例子误导、局限或分歧不清）。',
    '核查引文所在上下文是否支持观点，而非只看原句出现过。核对每条 ref 的书籍归属，区分作者原意与编者分析。analysis 段允许有依据的推断，只在推断冒充作者观点或缺少依据时报错。',
    '对照 quote、prefix、suffix 逐一检查否定词、必要条件和因果方向。尤其留意分析段自行补出的前提是否与原文冲突，能否从原文直接推出。',
    '只报告会误导读者的实质问题，不追究措辞偏好。逐项指出如何修正，无需抄录原段落。',
  ].join('\n'), { ...input, passages }, verdict, editorialTools(ctx, rows, indexed))
  // Let the scheduler retry an unreadable verdict without rewriting the draft.
  if (!result) throw new InvalidReply('无法读取模型的核验结果。初稿已保留，未发起修补。')
  const targets = new Set(rows.map(row => row.id))
  const semantic = result.map(issue => {
    if (!targets.has(issue.target)) throw new InvalidReply('模型标记的位置不在本节中。初稿已保留，未发起修补。')
    return gap(issue.target, issue.code, issue.reason)
  })
  return distinct([...local, ...semantic])
}

const patch = z.union([
  z.object({ id: value, action: z.enum(['keep', 'omit']) }),
  z.object({ id: value, paragraph }),
])
const patchList = z.union([
  z.array(z.unknown()),
  z.object({ patches: z.array(z.unknown()) }).transform(result => result.patches),
])

function isSemantic(message: string) {
  return ['support', 'attribution', 'quality', 'audit'].includes(readGap(message).code)
}

function compatible(target: ReturnType<typeof readGap>, row: Row, previous: Row | undefined, ctx: CompositionContext, indexed: Citations) {
  if (previous && target.target === previous.id) return true
  if (target.code === 'coverage' && /^b\d+$/.test(target.target)) {
    return provenance(row.refs, indexed).some(id => bookKey(ctx, id) === target.target) &&
      (!previous || previous.kind === row.kind)
  }
  return target.target === 's' && target.code === 'reasoning' && row.kind === 'analysis' && !previous
}

function placeParagraph(paragraphs: DraftParagraph[], row: DraftParagraph) {
  const at = paragraphs.findIndex(item => item.kind === 'notice')
  paragraphs.splice(at < 0 ? paragraphs.length : at, 0, row)
}

export async function repair(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft, gaps: string[]): Promise<SectionDraft> {
  const items = distinct([...gaps, ...checkDraft(ctx, outline, evidence, section, draft)])
  if (!items.length) return draft
  const pending = items.filter(isSemantic)
  const unchanged = { ...draft, pending }
  if (!outline.sections[section] || draft.section !== section) return unchanged
  const indexed = citationIndex(ctx, evidence)
  const targets = items.map(readGap)
  const byId = new Map(reviewEntries(draft).map(row => [row.id, row]))
  const touched = distinct(targets.flatMap(target => {
    const row = byId.get(target.target)
    return row ? [row] : []
  }))
  const nearby = draft.paragraphs.flatMap((row, index) => touched.includes(row as Row)
    ? [draft.paragraphs[index - 1], draft.paragraphs[index + 1]] : []).filter(Boolean)
  const input = {
    section, question: outline.question, subject: outline.sections[section], books: modelBooks(ctx),
    issues: targets.map((target, n) => ({ ...target, previousFailure: draft.repairNotes?.[items[n]] })), touched,
    neighbors: distinct(nearby).filter(row => !touched.includes(row as Row)).map(row => ({ id: row.id, text: row.text.slice(0, 150) })),
  }
  const used = distinct(touched.flatMap(row => row.refs))
  const required = new Set(requiredBooks(outline, section))
  const available = [...indexed.values()].sort((a, b) =>
    Number(used.includes(b.id)) - Number(used.includes(a.id)) ||
    Number(required.has(b.bookId)) - Number(required.has(a.bookId)))
  const space = budget(ctx) - JSON.stringify(input).length - 1600
  const passages = fit(available.map(citation => evidenceRow(ctx, citation, 70)), space)
  if (space < 0) throw new Error('本次待修补的问题和定位资料超出模型上下文预算')
  const offered = new Set(passages.map(row => row.ref))
  const result = await complete(ctx, [
    '你是研究报告编辑。根据原著独立判断 issues 是否成立，只处理涉及的段落。返回 {patches:[{id,paragraph}]}，每段一项。',
    toolHint,
    '需要改写时，paragraph 为完整改后段落 {kind,text,refs}，kind 为 quote/source/analysis/example。仅在缺少分析或书目依据时可用 new-p1 等编号补段。',
    '原稿有充分依据且意见有误时可返回 {id,action:"keep"}。缺乏可靠依据且无法修正时返回 {id,action:"omit"} 撤下该段。不得猜测。',
    '引语逐字来自对应的 quote，转述和强调不用引号。refs 只填 passages 或工具返回的证据编号。区分作者原意和编者推断，写明适用前提。无需另写说明或摘录。',
  ].join('\n'), { ...input, passages }, patchList, editorialTools(ctx, touched, indexed, offered))
  if (!result) throw new InvalidReply('无法读取本次修补结果。原稿已保留，这次请求已计入次数。')
  const next: SectionDraft = { ...unchanged, paragraphs: [...draft.paragraphs] }
  const edited = new Set<string>()
  const omit = new Set<string>()
  const failures = new Map<string, string>()
  let additions = 0
  const assignedId = () => {
    let number = next.paragraphs.length + 1
    while (next.paragraphs.some(row => row.id === 'p' + number)) number++
    return 'p' + number
  }
  // A malformed edit must not invalidate independent changes in the same response.
  for (const item of result) {
    const parsed = patch.safeParse(item)
    if (!parsed.success) continue
    const change = parsed.data
    if (edited.has(change.id)) continue
    const previous = byId.get(change.id)
    if ('action' in change) {
      if (!previous || !touched.includes(previous)) continue
      if (change.action === 'omit') omit.add(change.id)
      edited.add(change.id)
      continue
    }
    if (!previous && (!/^new-p\d+$/.test(change.id) || additions >= 3)) continue
    if (change.paragraph.kind === 'scene') continue
    const row: Row = { ...change.paragraph, id: previous?.id ?? assignedId() }
    if (!targets.some(target => compatible(target, row, previous, ctx, indexed))) continue
    const invalid = (previous?.refs.length && !row.refs.length) || row.refs.some(id => !offered.has(id))
    const problem = invalid ? '改稿缺少有效出处。请从给出的原文中选择对应的证据编号。'
      : paragraphProblems(row, indexed).map(item => readGap(item).reason)[0]
    if (problem) {
      failures.set(change.id, problem)
      continue
    }
    edited.add(change.id)
    if (previous) next.paragraphs[next.paragraphs.findIndex(item => item.id === row.id)] = row
    else {
      placeParagraph(next.paragraphs, row)
      additions++
    }
  }
  const unresolved = pending.filter(message => !edited.has(readGap(message).target))
  const clean = omit.size ? redact({ ...next, pending: [] }, items.filter(message => omit.has(readGap(message).target))).draft : next
  clean.pending = unresolved
  delete clean.repairNotes
  for (const message of unresolved) {
    clean.repairNotes ??= {}
    clean.repairNotes[message] = failures.get(readGap(message).target) ?? '请按段落编号改写、保留或撤下。'
  }
  return clean
}

export function redact(draft: SectionDraft, gaps: string[]): { draft: SectionDraft; paragraphs: string[] } {
  const withheld = distinct([...gaps, ...(draft.pending ?? []), ...(draft.withheld ?? [])])
  if (!withheld.length) return { draft, paragraphs: draft.paragraphs.map(row => row.text) }
  const targets = withheld.map(readGap)
  if (targets.some(item => item.target === 's' && item.code === 'audit')) {
    const paragraphs: DraftParagraph[] = [{ id: 'withheld', kind: 'notice', text: notice, refs: [] }]
    return { draft: { section: draft.section, paragraphs, withheld }, paragraphs: [notice] }
  }
  const disputed = new Set(targets.map(item => item.target))
  const identityConflict = targets.some(item => item.code === 'identity' || item.code === 'section')
  const paragraphs: DraftParagraph[] = draft.paragraphs.map(row =>
    row.kind !== 'notice' && (disputed.has(row.id) || identityConflict)
      ? { id: row.id, kind: 'notice', text: notice, refs: [], clues: row.refs } : { ...row })
  if (identityConflict) paragraphs.forEach((row, index) => { row.id = `p${index + 1}` })
  if (targets.some(item => !draft.paragraphs.some(row => row.id === item.target)) &&
      !paragraphs.some(row => row.id === 'withheld')) {
    paragraphs.push({ id: 'withheld', kind: 'notice', text: notice, refs: [] })
  }
  return {
    draft: { ...draft, paragraphs, pending: [], withheld },
    paragraphs: paragraphs.map(row => row.text),
  }
}

/** Drafts saved before reports dropped concept cards keep only paragraph-level work. */
export function reportDraft(draft: SectionDraft, gaps: string[]) {
  const ids = new Set(draft.paragraphs.map(row => row.id))
  const keep = (message: string) => {
    const { target, code } = readGap(message)
    if (target === 's') return ['reasoning', 'identity', 'section', 'audit'].includes(code)
    if (/^b\d+$/.test(target)) return code === 'coverage'
    return ids.has(target) || target === 'withheld'
  }
  const legacy = draft as SectionDraft & Record<string, unknown>
  const { concepts: _c, links: _l, earlier: _e, ...rest } = legacy
  const notes = Object.fromEntries(Object.entries(draft.repairNotes ?? {}).filter(([gap]) => keep(gap)))
  const clean: SectionDraft = {
    ...rest as unknown as SectionDraft,
    pending: draft.pending?.filter(keep),
    withheld: draft.withheld?.filter(keep),
    repairNotes: Object.keys(notes).length ? notes : undefined,
  }
  return { draft: clean, gaps: gaps.filter(keep) }
}
