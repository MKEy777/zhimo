import { z } from 'zod'
import type { CompositionContext, Outline } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, evidenceRow, fit, modelBooks, paragraph, provenance, requiredBooks, value } from './schema.js'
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
const compact = (text: string) => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}\s]/gu, '').toLowerCase()
const quotedText = () => /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/gu
type Citations = ReturnType<typeof citationIndex>
type Row = Exclude<DraftParagraph, { kind: 'notice' }>

function validRefs(ids: string[], indexed: Citations) {
  return ids.length > 0 && ids.every(id => indexed.has(id))
}

/** A report section is checked against the manuscript and the durable draft only. */
export function checkDraft(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft): string[] {
  const subject = outline.sections[section]
  if (!subject || draft.section !== section) return [gap('s', 'section', '正文与当前节索引不一致，请核对成书检查点。')]
  const indexed = citationIndex(ctx, evidence)
  const problems = [...(draft.pending ?? [])]
  const structural: string[] = []
  const paragraphs = draft.paragraphs.filter((row): row is Row => row.kind !== 'notice')
  if (distinct(draft.paragraphs.map(row => row.id)).length !== draft.paragraphs.length) {
    problems.push(gap('s', 'identity', '段落编号重复。'))
  }
  if (!paragraphs.some(row => row.kind === 'analysis')) structural.push(gap('s', 'reasoning', '补出从原文依据到本节结论的推理和限定。'))
  for (const row of paragraphs) {
    const sourceIds = provenance(row.refs, indexed)
    if (row.refs.some(id => !indexed.has(id)) ||
        (!row.refs.length && ['quote', 'source', 'analysis'].includes(row.kind))) {
      problems.push(gap(row.id, 'refs', '给本段使用的原著观点绑定有效的证据编号。'))
    }
    if (row.kind === 'quote') {
      if (row.refs.length !== 1 || indexed.get(row.refs[0])?.quote !== row.text) {
        problems.push(gap(row.id, 'quote', '引号内文字需与唯一出处逐字一致。'))
      }
      continue
    }
    if (compact(row.text).length < 12) problems.push(gap(row.id, 'detail', '展开本段，给出能独立理解的陈述。'))
    if (row.kind === 'source' && sourceIds.length !== 1) {
      problems.push(gap(row.id, 'attribution', '转述段只归于一部原著。比较请放在分析段。'))
    }
    for (const quoted of row.text.matchAll(quotedText())) {
      const literal = quoted.slice(1).find(Boolean)!
      if (!row.refs.some(id => indexed.get(id)?.quote.includes(literal))) {
        problems.push(gap(row.id, 'quote', '括引内容无法逐字定位，请核对引文或改写为转述。', literal))
      }
    }
  }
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
  excerpt: value.max(300).optional(),
})
const verdict = z.union([
  z.array(modelIssue),
  z.object({ issues: z.array(modelIssue) }).transform(result => result.issues),
  z.object({ gaps: z.array(modelIssue) }).transform(result => result.gaps),
])

function reviewEntries(draft: SectionDraft): Row[] {
  return draft.paragraphs.filter((row): row is Row => row.kind !== 'notice')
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
    '审查研究报告本节的论证和出处。返回 {issues:[{target,code,reason,excerpt?}]}，逐项报告问题，无问题时 issues 为空。',
    'target 必须是 rows 内的 id。code 为 support（证据不足或范围扩大）、attribution（观点或原话归属错误）、quality（推理跳步、例子误导、局限或分歧不清）。',
    '核查引文所在上下文是否支持观点，而非只看原句出现过。核对每条 ref 的书籍归属，区分作者原意与编者分析。analysis 段允许有依据的推断，只在推断冒充作者观点或缺少依据时报错。',
    '对照 quote、prefix、suffix 逐一检查否定词、必要条件和因果方向。尤其留意分析段自行补出的前提是否与原文冲突，能否从原文直接推出。',
    '只报告会误导读者的实质问题，不追究措辞偏好。逐项指出如何修正；excerpt 若提供，须逐字复制出错部分。',
  ].join('\n'), { ...input, passages }, verdict)
  // An unreadable verdict is a failed verification step, not evidence that
  // every paragraph is wrong. Keep the original draft and wait for a retry.
  if (!result) throw new Error('无法读取模型的核验结果。初稿已保留，未发起修补。恢复委托将重新核验本节。')
  const targets = new Map(rows.map(row => [row.id, row]))
  const semantic = result.flatMap(issue => {
    const row = targets.get(issue.target)
    if (!row) throw new Error('模型标记的位置不在本节中。初稿已保留，未发起修补。恢复委托将重新核验本节。')
    if (issue.excerpt && !row.text.includes(issue.excerpt)) return [gap(row.id, issue.code, issue.reason)]
    return [gap(row.id, issue.code, issue.reason, issue.excerpt)]
  })
  return distinct([...local, ...semantic])
}

const proof = z.object({
  excerpt: value,
  reason: value.min(6).max(500),
  basis: z.array(z.object({ ref: value, quote: value })).default([]),
})
const issueNumbers = z.preprocess(input => {
  if (typeof input === 'string' && /^\d+(?:\s*,\s*\d+)*$/.test(input)) return input.split(',').map(Number)
  return input
}, z.array(z.number().int().nonnegative()).min(1))
const patchBase = z.object({ id: value, resolves: issueNumbers, proof })
const patch = patchBase.extend({ paragraph })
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

function substantiated(row: Row, patch: z.infer<typeof proof>, offered: Map<string, string>, previous?: Row) {
  // The model may drop quotation marks when pointing to its own edited sentence.
  // Only normalize this pointer. The source text and evidence still match verbatim.
  const withoutQuotes = (value: string) => value.replace(/["“”「」『』]/gu, '')
  if (compact(patch.excerpt).length < Math.min(8, compact(row.text).length)) return false
  if (!withoutQuotes(row.text).includes(withoutQuotes(patch.excerpt))) return false
  if (previous?.refs.length && !row.refs.length) return false
  if (['quote', 'source', 'analysis'].includes(row.kind) && !row.refs.length) return false
  return row.refs.every(id => patch.basis.some(item => {
    const quote = offered.get(id)
    return item.ref === id && quote?.includes(item.quote) && item.quote.length >= Math.min(8, quote.length)
  })) && patch.basis.every(item => row.refs.includes(item.ref))
}

function semanticProblem(previous: Row, row: Row, issue: ReturnType<typeof readGap>, offered: Map<string, string>) {
  const before = compact(previous.text)
  const after = compact(row.text)
  const disputed = issue.excerpt
  if (before === after) {
    // A missing citation can be repaired without rewriting a verbatim assertion.
    const added = row.refs.filter(ref => !previous.refs.includes(ref))
    if (issue.code === 'support' && disputed && compact(disputed).length >= 4 && row.kind === previous.kind &&
        previous.refs.every(ref => row.refs.includes(ref)) &&
        added.length && added.every(ref => offered.get(ref)?.includes(disputed))) return
    return '原表述未改，新增出处也不能逐字证明有争议的内容。请依据原文改写相关句子。'
  }
  if (disputed && compact(disputed).length >= 4 && after.includes(compact(disputed))) return '改稿仍保留待核对的表述。请改写这部分内容。'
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
    issues: targets.map((target, n) => ({ n, ...target, previousFailure: draft.repairNotes?.[items[n]] })), touched,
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
  const result = await complete(ctx, [
    '只修 issues 指定的问题，不重写整节。返回 {patches:[{id,resolves,paragraph,proof:{excerpt,reason,basis:[{ref,quote}]}}]}。',
    'id 为已有段落编号；只有缺少分析段或书目依据时才新增段落，id 用 new-p1、new-p2。resolves 是 issues 的 n 组成的整数数组，从 0 开始。同一个 id 的全部问题合成一项。',
    'paragraph 为完整改后段落 {kind,text,refs}，kind 可为 quote/source/analysis/example。',
    'proof.excerpt 逐字复制改后段落中最能说明修正的一句，至少 8 个实字。basis 为每条 refs 照抄对应的完整 passages.quote。reason 说明修正依据。',
    '用简洁的中文，转述和强调不用引号，证据编号只填入 refs。区分作者原意、转述和编者推断，推断写明依据及适用前提。已被判定为有问题的措辞必须改掉。',
    '核验意见也可能有误。若原句已有充分依据，可补上能逐字支持争议内容的出处。修不好的项留空，禁止猜测。',
  ].join('\n'), { ...input, passages }, patchList)
  if (!result) throw new Error('无法读取本次修补结果。原稿已保留，这次请求已计入次数。')
  const offered = new Map(passages.map(row => [row.ref, row.quote]))
  const next: SectionDraft = { ...unchanged, paragraphs: [...draft.paragraphs] }
  const accepted = new Set<number>()
  const failures = new Map<number, string>()
  const edited = new Set<string>()
  let additions = 0
  const assignedId = () => {
    let number = next.paragraphs.length + 1
    while (next.paragraphs.some(row => row.id === 'p' + number)) number++
    return 'p' + number
  }
  // A malformed patch cannot discard unrelated valid corrections or resolve its own issue.
  const changes = result.flatMap(item => {
    const parsed = patch.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
  for (const change of changes) {
    if (edited.has(change.id)) continue
    const previous = byId.get(change.id)
    if (!previous && !/^new-p\d+$/.test(change.id)) continue
    if (change.paragraph.kind === 'scene') continue
    const row: Row = { ...change.paragraph, id: previous?.id ?? assignedId() }
    const related = change.resolves.filter(n => targets[n] && compatible(targets[n], row, previous, ctx, indexed))
    if (!related.length) continue
    if (!previous && additions >= 3) continue
    if (!substantiated(row, change.proof, offered, previous)) {
      for (const n of related) failures.set(n, '摘录与改稿不符，或引用缺少逐字原文。请核对摘录和每一条出处。')
      continue
    }
    for (const n of related) {
      if (previous && isSemantic(items[n]) && targets[n].code !== 'audit') {
        const problem = semanticProblem(previous, row, targets[n], offered)
        if (problem) {
          failures.set(n, problem)
          continue
        }
      }
      accepted.add(n)
    }
    if (related.some(n => isSemantic(items[n])) && !related.some(n => accepted.has(n))) continue
    edited.add(change.id)
    if (previous) next.paragraphs[next.paragraphs.findIndex(item => item.id === row.id)] = row
    else {
      placeParagraph(next.paragraphs, row)
      additions++
    }
  }
  next.pending = items.filter((message, n) => isSemantic(message) && !accepted.has(n))
  delete next.repairNotes
  const unresolved = new Set(checkDraft(ctx, outline, evidence, section, next))
  for (const [n, message] of items.entries()) {
    if (!unresolved.has(message)) continue
    next.repairNotes ??= {}
    next.repairNotes[message] = failures.get(n) ?? (accepted.has(n)
      ? '改稿仍未通过本地核对。请检查原文、归属和关联位置。'
      : '模型未提供能对应此问题的有效修改。请按原编号返回完整改稿和证据。')
  }
  return next
}

export function redact(draft: SectionDraft, gaps: string[]): { draft: SectionDraft; paragraphs: string[] } {
  const withheld = distinct([...gaps, ...(draft.pending ?? []), ...(draft.withheld ?? [])])
  if (!withheld.length) return { draft, paragraphs: draft.paragraphs.map(row => row.text) }
  const targets = withheld.map(readGap)
  const disputed = new Set(targets.map(item => item.target))
  const identityConflict = targets.some(item => item.code === 'identity' || item.code === 'section')
  const paragraphs: DraftParagraph[] = draft.paragraphs.map(row =>
    disputed.has(row.id) || identityConflict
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
