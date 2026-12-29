import { z } from 'zod'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { arr, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema'
import type { CompositionContext, Outline } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, evidenceRow, fit, InvalidReply, modelBooks, modelOutline, paragraph, provenance, resolveQuotation, sectionBooks, value } from './schema.js'
import type { DraftParagraph, Evidence, SectionDraft } from './schema.js'
import { inlineCitation, printedQuotation, quotedText } from './inline.js'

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
type Citations = ReturnType<typeof citationIndex>
type Row = Exclude<DraftParagraph, { kind: 'notice' }>

/** Only an anchored span can be typeset as a literal quotation. Let the reviewer
 * judge whether a remaining paraphrase is faithful, including attribution and scope. */
export function prepareReview(ctx: CompositionContext, evidence: Evidence[], draft: SectionDraft): SectionDraft {
  const indexed = citationIndex(ctx, evidence)
  const paraphrases: NonNullable<SectionDraft['paraphrases']> = []
  const paragraphs = draft.paragraphs.map(row => {
    if (row.kind === 'quote' || row.kind === 'notice') return row
    const phrases: string[] = []
    const text = row.text.replace(quotedText(), (whole, a, b, c, d, offset: number) => {
      const phrase: string = a ?? b ?? c ?? d
      const printed = printedQuotation(ctx, indexed, row.refs, phrase)
      if (printed) return '“' + printed + '”'
      phrases.push(phrase)
      return (offset && /[”」』"]/.test(row.text[offset - 1]) ? '、' : '') + phrase
    })
    if (phrases.length) paraphrases.push({ id: row.id, phrases: distinct(phrases) })
    return { ...row, text }
  })
  return { ...draft, paragraphs, paraphrases: paraphrases.length ? paraphrases : undefined }
}

function paragraphProblems(ctx: CompositionContext, row: Row, indexed: Citations) {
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
    if (!inlineCitation(ctx, indexed, row.refs, literal)) {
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
  for (const row of paragraphs) problems.push(...paragraphProblems(ctx, row, indexed))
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
        const issues = paragraphProblems(ctx, candidate, indexed).map(readGap)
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

export async function review(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft,
  revision?: { targets: string[]; previous: string[] }): Promise<string[]> {
  const local = revision ? [] : checkDraft(ctx, outline, evidence, section, draft)
  if (draft.section !== section || !outline.sections[section]) return local
  const indexed = citationIndex(ctx, evidence)
  const rows = reviewEntries(draft).filter(row => !revision || revision.targets.includes(row.id))
  if (revision && !rows.length) return []
  const used = distinct(rows.flatMap(row => row.refs)).flatMap(id => {
    const cite = indexed.get(id)
    return cite ? [cite] : []
  })
  const input = {
    question: outline.question, subject: modelOutline(ctx, outline).sections[section], books: modelBooks(ctx), rows,
    paraphrases: revision ? undefined : draft.paraphrases,
    previous: revision?.previous.map(readGap).filter(issue => revision.targets.includes(issue.target))
      .map(({ target, reason }) => ({ target, reason: reason.slice(0, 150) })),
  }
  const size = budget(ctx) - JSON.stringify(input).length - 1400
  const full = fit(used.map(cite => evidenceRow(ctx, cite, 120)), size)
  const passages = full.length === used.length ? full : fit(used.map(cite => evidenceRow(ctx, cite, 0)), size)
  if (passages.length !== used.length || size < 0) throw new Error('核验材料超出模型上下文。请调大上下文窗口后恢复委托。')
  const result = await complete(ctx, [
    '审查研究报告本节的论证和出处。返回 {issues:[{target,code,reason}]}，逐项报告问题，无问题时 issues 为空。',
    toolHint,
    'target 必须是 rows 内的 id。code 为 support（证据不足或范围扩大）、attribution（观点或原话归属错误）、quality（推理跳步、例子误导、局限或分歧不清）。',
    '逐句拆开核查事实、人物判断、因果和建议。先找一个与原文相容但能推翻本段断言的情形。原文批评某种取舍，不能据此认定它反对其中一项。分清谁应当行动、在什么条件下做什么，严防把一方的建议强加给另一方。',
    '依据 quote、prefix、suffix 核对论证。若转为实际建议，检查是否明确标为本文的推论、是否与前提相容。逐项指出如何修正，无需抄录原段落。',
    revision ? '这是编辑处理后的待核段。请独立检验原疑点是否解决，并检查新增的说法。即使引文完全准确也要判断解释是否反转、夸大或误读。仅评估 rows。' : '',
    'paraphrases 列出初稿加过引号但缺乏逐字依据的表达，已按普通叙述排版。判断它们是否只是术语、强调或合理概括。若冒充原话、歪曲原意或归属有误，必须标出对应段落。',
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

/** The editor can rewrite a sentence, supply missing reasoning, or contest
 * the first review. None of those decisions constitute a second opinion. */
export function revisionTargets(before: SectionDraft, after: SectionDraft, issues: string[], unresolved: string[]) {
  const previous = new Map(reviewEntries(before).map(row => [row.id, row]))
  const contested = new Set(issues.map(message => readGap(message).target))
  const pending = new Set(unresolved.map(message => readGap(message).target))
  return reviewEntries(after).flatMap(row => {
    if (pending.has(row.id)) return []
    const prior = previous.get(row.id)
    return contested.has(row.id) || !prior || prior.text !== row.text || prior.kind !== row.kind ||
      JSON.stringify(prior.refs) !== JSON.stringify(row.refs) ? [row.id] : []
  })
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
    section, question: outline.question, subject: modelOutline(ctx, outline).sections[section], books: modelBooks(ctx),
    issues: targets.map((target, n) => ({ ...target, previousFailure: draft.repairNotes?.[items[n]] })), touched,
    neighbors: distinct(nearby).filter(row => !touched.includes(row as Row)).map(row => ({ id: row.id, text: row.text.slice(0, 150) })),
  }
  const used = distinct(touched.flatMap(row => row.refs))
  const required = new Set(sectionBooks(outline, section))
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
    '引用原句时，paragraph 填 {"kind":"quote","refs":["原句编号"]}，系统插入原句。refs 是 passages 或工具返回的证据编号数组。无需另写说明或摘录。',
  ].join('\n'), { ...input, passages }, patchList, editorialTools(ctx, touched, indexed, offered))
  if (!result) throw new InvalidReply('无法读取本次修补结果。原稿已保留，这次请求已计入次数。')
  const next: SectionDraft = { ...unchanged, paragraphs: [...draft.paragraphs] }
  delete next.alternatives
  const edited = new Set<string>()
  const omit = new Set<string>()
  const failures = new Map<string, string>()
  const alternatives = new Map<string, NonNullable<SectionDraft['alternatives']>[number]>()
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
    const row: Row = resolveQuotation({ ...change.paragraph, id: previous?.id ?? assignedId() }, indexed)
    // An editor may put emphasis marks back around a previously reviewed
    // paraphrase. Keep it as prose unless the original supports the marks.
    if (previous && row.kind !== 'quote') {
      row.text = row.text.replace(quotedText(), (whole, a, b, c, d) => {
        const phrase: string = a ?? b ?? c ?? d
        const printed = printedQuotation(ctx, indexed, row.refs, phrase)
        if (printed) return '“' + printed + '”'
        return previous.text.includes(phrase) ? phrase : whole
      })
    }
    if (!targets.some(target => compatible(target, row, previous, ctx, indexed))) continue
    const invalid = (previous?.refs.length && !row.refs.length) || row.refs.some(id => !offered.has(id))
    const problems = invalid ? [] : paragraphProblems(ctx, row, indexed).map(readGap)
    const problem = invalid ? '改稿缺少有效出处。请从给出的原文中选择对应的证据编号。'
      : problems[0]?.reason
    if (problem) {
      // The editor may have fixed the reasoning but added emphasis around
      // a paraphrase. Never silently accept it as either a quote or prose.
      if (!invalid && previous && row.kind !== 'quote' && row.refs.length && problems.every(p => p.code === 'quote')) {
        const prepared = prepareReview(ctx, evidence, { section, paragraphs: [row] })
        const prose = prepared.paragraphs[0]
        if (prose.kind !== 'notice' && prepared.paraphrases?.length && !paragraphProblems(ctx, prose, indexed).length) {
          alternatives.set(row.id, { row: prose, phrases: prepared.paraphrases[0].phrases })
        }
      }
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
  const candidates = [...alternatives.values()].filter(({ row }) => !edited.has(row.id))
  if (candidates.length) clean.alternatives = candidates
  delete clean.repairNotes
  for (const message of unresolved) {
    clean.repairNotes ??= {}
    clean.repairNotes[message] = failures.get(readGap(message).target) ?? '请按段落编号改写、保留或撤下。'
  }
  return clean
}

const decisions = z.object({
  approved: z.array(z.object({ id: value, refs: z.array(value).min(1) }).nullable().catch(null)),
})

/** A read-only verdict, with no text or rewrite operation in the response.
 * A citation may be restored only from this section, for a book already
 * referenced by that paragraph. A missing or ambiguous verdict declines it. */
export async function reviewAlternatives(ctx: CompositionContext, outline: Outline, evidence: Evidence[], draft: SectionDraft) {
  const { alternatives, ...original } = draft
  if (!alternatives?.length) return original
  const indexed = citationIndex(ctx, evidence)
  const ids = distinct([...alternatives.map(a => a.row), ...reviewEntries(draft)].flatMap(row => row.refs))
  const candidates = alternatives.map(({ row, phrases }) => ({ ...row, phrases,
    issues: draft.pending?.map(readGap).filter(issue => issue.target === row.id).map(issue => issue.reason) }))
  const input = { question: outline.question, subject: modelOutline(ctx, outline).sections[draft.section], books: modelBooks(ctx), proposals: candidates }
  const passages = fit(ids.flatMap(ref => {
    const citation = indexed.get(ref)
    return citation ? [evidenceRow(ctx, citation, 90)] : []
  }), budget(ctx) - JSON.stringify(input).length - 900)
  const offered = new Set(passages.map(p => p.ref))
  if (!candidates.some(row => row.refs.every(id => offered.has(id)))) return original
  const verdict = await complete(ctx, [
    '你只核验候选段的意思，不能改写。phrases 中的文字按转述排印。逐段对照原著、语境和原审校疑点。',
    '只批准有充分依据、没有冒充原话、已消除原疑点的段落。若张冠李戴、擅加动机、改变原意、依据不足或有疑问，留在批准名单之外。',
    '只返回 {approved:[{id,refs}]}，无通过项时 approved 为空。refs 列出实际支持这一段的全部原文编号，保留该段已有编号，可补本节同一部书的编号。',
  ].join('\n'), { ...input, passages }, decisions)
  const approved = verdict?.approved.flatMap(item => item ?? []) ?? []
  const accepted = new Map<string, Row>()
  for (const { row } of alternatives) {
    const matches = approved.filter(item => item.id === row.id)
    if (matches.length !== 1) continue
    const refs = distinct(matches[0].refs)
    const books = provenance(row.refs, indexed)
    if (!row.refs.every(id => refs.includes(id)) || refs.some(id => !offered.has(id) || !books.includes(indexed.get(id)!.bookId))) continue
    const confirmed = { ...row, refs }
    if (!paragraphProblems(ctx, confirmed, indexed).length) accepted.set(row.id, confirmed)
  }
  if (!accepted.size) return original
  return { ...original, paragraphs: original.paragraphs.map(row => accepted.get(row.id) ?? row),
    pending: original.pending?.filter(message => !accepted.has(readGap(message).target)) }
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
