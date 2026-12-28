import { z } from 'zod'
import type { CompositionContext, Outline } from '../../shared/commission.js'
import { bookKey, budget, citationIndex, complete, concept, evidenceRow, fit, link, modelBooks, paragraph, provenance, requiredBooks, sectionKey, value } from './schema.js'
import type { DraftConcept, DraftLink, DraftParagraph, Evidence, SectionDraft } from './schema.js'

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
type Entry = DraftParagraph | DraftConcept | DraftLink
type Citations = ReturnType<typeof citationIndex>

function asText(row: Entry) {
  if ('kind' in row) return row.text
  if ('term' in row) return [row.term, row.definition, row.example, row.distinction].filter(Boolean).join('\n')
  return row.relation
}

function validRefs(ids: string[], indexed: Citations) {
  return ids.length > 0 && ids.every(id => indexed.has(id))
}

function endpoints(draft: SectionDraft) {
  return new Map([...draft.earlier, ...draft.concepts].map(node => [node.id, node]))
}

/** This path is synchronous and relies exclusively on the manuscript and durable draft. */
export function checkDraft(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft): string[] {
  const subject = outline.sections[section]
  if (!subject || draft.section !== section) return [gap('s', 'section', '正文与当前节索引不一致，请核对成书检查点。')]
  const indexed = citationIndex(ctx, evidence)
  const problems = [...(draft.pending ?? [])]
  const paragraphs = draft.paragraphs.filter(row => row.kind !== 'notice')
  const rows = [...draft.paragraphs, ...draft.concepts, ...draft.links, ...draft.earlier]
  const structural: string[] = []
  const visible = paragraphs.map(row => row.text).join('\n')
  const nodes = endpoints(draft)
  const terms = new Set([...nodes.values()].flatMap(node => [node.term, ...node.aliases]))
  if (distinct(rows.map(row => row.id)).length !== rows.length) {
    problems.push(gap('s', 'identity', '段落、词义或图关系的目标编号重复。'))
  }
  if (paragraphs[0]?.kind !== 'scene' || compact(paragraphs[0]?.text ?? '').length < 12) {
    structural.push(gap('s', 'opening', '用一个具体情境开场，写清动作、选择或困境。'))
  }
  if (!paragraphs.some(row => row.kind === 'example')) structural.push(gap('s', 'example', '补一个具体例子检验推理。'))
  if (!paragraphs.some(row => row.kind === 'analysis')) structural.push(gap('s', 'reasoning', '补出从原著观点到本节结论所需的推理和限定。'))
  if (!paragraphs.some(row => row.kind === 'quote')) structural.push(gap('s', 'original', '补一段可逐字定位的作者原话。'))
  if (!paragraphs.some(row => row.kind === 'source')) structural.push(gap('s', 'paraphrase', '补一段有出处的原著转述。'))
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
    } else {
      if (compact(row.text).length < 12) {
        problems.push(gap(row.id, 'detail', '展开本段，给出能独立理解的陈述。'))
      }
      if (row.kind === 'source' && sourceIds.length !== 1) {
        problems.push(gap(row.id, 'attribution', '转述段只归于一部原著。比较请放在综合段。'))
      }
      for (const quoted of row.text.matchAll(quotedText())) {
        const literal = quoted.slice(1).find(Boolean)!
        if (!terms.has(literal) && !row.refs.some(id => indexed.get(id)?.quote.includes(literal))) {
          problems.push(gap(row.id, 'quote', '括引内容无法逐字定位，请核对引文或改写为转述。', literal))
        }
      }
    }
  }
  for (const row of draft.concepts) {
    if (!validRefs(row.refs, indexed) || provenance(row.refs, indexed).length !== 1) {
      problems.push(gap(row.id, 'refs', '词义须归于同一部原著，并绑定可核对的出处。'))
    }
    if (!visible.includes(row.term) || compact(row.definition).length < 8 || !row.example || !row.distinction) {
      problems.push(gap(row.id, 'concept', '保留正文中出现的词语，补足可读词义、例子和适用边界。'))
    }
  }
  const books = requiredBooks(outline, section)
  const crossBook = new Set<string>()
  const earlierIds = new Set(draft.earlier.map(node => node.id))
  let connectsEarlier = false
  for (const edge of draft.links) {
    const from = nodes.get(edge.from)
    const to = nodes.get(edge.to)
    const fromBook = from ? provenance(from.refs, indexed) : []
    const toBook = to ? provenance(to.refs, indexed) : []
    const relatedBooks = provenance(edge.refs, indexed)
    const exactEndpoints = from?.refs.some(id => edge.refs.includes(id)) && to?.refs.some(id => edge.refs.includes(id))
    if (!from || !to || from === to || (earlierIds.has(edge.from) && earlierIds.has(edge.to)) ||
        fromBook.length !== 1 || toBook.length !== 1 ||
        !validRefs(edge.refs, indexed) || !exactEndpoints ||
        relatedBooks.some(id => id !== fromBook[0] && id !== toBook[0]) || compact(edge.relation).length < 2) {
      problems.push(gap(edge.id, 'link', '图关系需要两个不同的已定义词语、明确关系和两个端点各自的证据。'))
    } else if (fromBook[0] !== toBook[0]) {
      crossBook.add(fromBook[0])
      crossBook.add(toBook[0])
      if (earlierIds.has(edge.from) !== earlierIds.has(edge.to)) connectsEarlier = true
    }
  }
  for (const id of books) {
    const title = ctx.books.find(book => book.id === id)?.title ?? id
    const attributed = paragraphs.some(row => (row.kind === 'source' || row.kind === 'quote') &&
      validRefs(row.refs, indexed) && provenance(row.refs, indexed).length === 1 && provenance(row.refs, indexed)[0] === id)
    const defined = draft.concepts.some(row => validRefs(row.refs, indexed) &&
      provenance(row.refs, indexed).length === 1 && provenance(row.refs, indexed)[0] === id)
    if (!attributed || !defined) {
      structural.push(gap(bookKey(ctx, id), 'coverage', `为《${title}》补足有出处的原著观点和词义，或明确标出证据缺口。`))
    }
  }
  const canConnectEarlier = draft.earlier.some(node => provenance(node.refs, indexed).some(id => books.some(book => book !== id)))
  if ((books.length > 1 && books.some(id => !crossBook.has(id))) || (canConnectEarlier && !connectsEarlier)) {
    structural.push(gap('s', 'graph', '让本节每本必写原著参与跨书联系；前节有异书词语时，将本节概念接到前节。每端复用原有出处。'))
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

function reviewEntries(draft: SectionDraft): Entry[] {
  return [...draft.paragraphs.filter(row => row.kind !== 'notice'), ...draft.concepts, ...draft.links]
}

export async function review(ctx: CompositionContext, outline: Outline, evidence: Evidence[], section: number, draft: SectionDraft): Promise<string[]> {
  const local = checkDraft(ctx, outline, evidence, section, draft)
  if (draft.section !== section || !outline.sections[section]) return local
  const indexed = citationIndex(ctx, evidence)
  const rows = reviewEntries(draft)
  const used = distinct([...rows, ...draft.earlier].flatMap(row => row.refs)).flatMap(id => {
    const cite = indexed.get(id)
    return cite ? [cite] : []
  })
  const input = {
    question: outline.question, subject: outline.sections[section], books: modelBooks(ctx), rows, earlier: draft.earlier,
  }
  const size = budget(ctx) - JSON.stringify(input).length - 1600
  const full = fit(used.map(cite => evidenceRow(ctx, cite, 120)), size)
  const passages = full.length === used.length ? full : fit(used.map(cite => evidenceRow(ctx, cite, 0)), size)
  if (passages.length !== used.length || size < 0) throw new Error('核验材料超出模型上下文。请调大上下文窗口后恢复委托。')
  const result = await complete(ctx, [
    '审查本节语义和可读性。返回 {issues:[{target,code,reason,excerpt?}]}，逐项报告问题，无问题时 issues 为空。',
    'target 必须是 rows 内的 id。code 为 support（证据不足或范围扩大）、attribution（观点或原话归属错误）、quality（不具体、推理跳步、例子误导、局限/跨书异同不清、词义或关系空泛）。',
    '核查引文所在上下文是否支持观点，而非只看原句出现过。核对每条 ref 的书籍与段落归属，区分原著、举例和编者综合判断。词义及图关系也要核查。',
    '词卡 refs 只归术语所属的原著。若词卡提到异书对照且正文或图关系已准确表达、绑定双边出处，别因词卡未添加异书 ref 而报错；对照缺乏出处时，建议移到有两端证据的图关系，或把词卡改为本书内的区分。',
    '查首段具体情境、例子、推理、前提、结论，及本节能否承接原问题。逐项指出如何修正；excerpt 若提供，须逐字复制出错部分，避免遗漏不受支持的观点。',
  ].join('\n'), { ...input, passages }, verdict)
  // An unreadable verdict is a failed verification step, not evidence that
  // every paragraph is wrong. Keep the original draft and wait for a retry.
  if (!result) throw new Error('无法读取模型的核验结果。初稿已保留，未发起修补。恢复委托将重新核验本节。')
  const targets = new Map(rows.map(row => [row.id, row]))
  const semantic = result.flatMap(issue => {
    const row = targets.get(issue.target)
    if (!row) throw new Error('模型标记的位置不在本节中。初稿已保留，未发起修补。恢复委托将重新核验本节。')
    if (issue.excerpt && !asText(row).includes(issue.excerpt)) {
      return [gap(row.id, issue.code, issue.reason)]
    }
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
const patch = z.union([
  patchBase.extend({ paragraph }),
  patchBase.extend({ concept }),
  patchBase.extend({ link }),
])
const patchList = z.union([
  z.array(z.unknown()),
  z.object({ patches: z.array(z.unknown()) }).transform(result => result.patches),
])

function isSemantic(message: string) {
  // Local attribution and inline quote issues may be found again after repair.
  // Any initial attribution issue also requires an attested correction.
  return ['support', 'attribution', 'quality', 'audit'].includes(readGap(message).code)
}

function compatible(target: ReturnType<typeof readGap>, row: Entry, previous: Entry | undefined, ctx: CompositionContext, indexed: Citations) {
  if (previous && target.target === previous.id) return true
  if (target.code === 'coverage' && /^b\d+$/.test(target.target)) {
    return provenance(row.refs, indexed).some(id => bookKey(ctx, id) === target.target) &&
      ('term' in row || ('kind' in row && ['quote', 'source'].includes(row.kind))) &&
      (!previous || ('kind' in previous && 'kind' in row && previous.kind === row.kind))
  }
  if (target.target !== 's') return false
  if (target.code === 'graph') return 'from' in row || (!previous && 'term' in row)
  if (!('kind' in row)) return false
  const kinds: Record<string, string> = { opening: 'scene', example: 'example', reasoning: 'analysis', original: 'quote', paraphrase: 'source' }
  return row.kind === kinds[target.code] && (!previous || (target.code === 'opening' && previous.id === 'p1'))
}

function substantiated(row: Entry, patch: z.infer<typeof proof>, offered: Map<string, string>, previous?: Entry) {
  if (!asText(row).includes(patch.excerpt) || compact(patch.excerpt).length < Math.min(8, compact(asText(row)).length)) return false
  if (previous?.refs.length && !row.refs.length) return false
  if ('kind' in row && ['quote', 'source', 'analysis'].includes(row.kind) && !row.refs.length) return false
  const rowRefs: string[] = row.refs
  return rowRefs.every(id => patch.basis.some(item => {
    const quote = offered.get(id)
    return item.ref === id && quote?.includes(item.quote) && item.quote.length >= Math.min(8, quote.length)
  })) && patch.basis.every(item => rowRefs.includes(item.ref))
}

function semanticChange(previous: Entry, replacement: Entry, proofExcerpt: string, disputed?: string) {
  const sentences = (row: Entry) => asText(row).split(/[。！？.!?\n]+/u).map(compact).filter(Boolean)
  const before = sentences(previous)
  const after = sentences(replacement)
  const excerpt = compact(proofExcerpt)
  return (!disputed || !compact(asText(replacement)).includes(compact(disputed))) &&
    before.some(sentence => !after.includes(sentence)) &&
    after.some(sentence => !before.includes(sentence)) &&
    after.filter(sentence => !before.includes(sentence)).every(sentence => excerpt.includes(sentence))
}

function placeParagraph(paragraphs: DraftParagraph[], row: DraftParagraph) {
  const order = ['scene', 'quote', 'source', 'example', 'analysis', 'notice']
  const next = paragraphs.findIndex(item => order.indexOf(item.kind) > order.indexOf(row.kind))
  paragraphs.splice(next < 0 ? paragraphs.length : next, 0, row)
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
  const global = targets.filter(target => target.target === 's' || /^b\d+$/.test(target.target))
  const touched = distinct(targets.flatMap(target => {
    const row = byId.get(target.target)
    return row ? [row] : []
  }))
  const nearby = draft.paragraphs.flatMap((row, index) => touched.includes(row)
    ? [draft.paragraphs[index - 1], draft.paragraphs[index + 1]] : []).filter(Boolean)
  const input = {
    section, question: outline.question, subject: outline.sections[section], books: modelBooks(ctx),
    issues: items.map((message, n) => ({ n, message })), touched,
    neighbors: distinct(nearby).filter(row => !touched.includes(row)).map(row => ({ id: row.id, text: row.text.slice(0, 150) })),
    concepts: global.some(target => target.code === 'graph') || touched.some(row => 'from' in row)
      ? [...endpoints(draft).values()].map(row => ({ id: row.id, term: row.term, refs: row.refs })) : [],
    first: global.some(target => target.code === 'opening') ? draft.paragraphs[0] : undefined,
  }
  const used = distinct(touched.flatMap(row => row.refs))
  const required = new Set(requiredBooks(outline, section))
  const available = [...indexed.values()].sort((a, b) =>
    Number(used.includes(b.id)) - Number(used.includes(a.id)) ||
    Number(required.has(b.bookId)) - Number(required.has(a.bookId)))
  const space = budget(ctx) - JSON.stringify(input).length - 1900
  const passages = fit(available.map(citation => evidenceRow(ctx, citation, 70)), space)
  if (space < 0) throw new Error('本次待修补的问题和定位资料超出模型上下文预算')
  const result = await complete(ctx, [
    '只修 issues 指定的问题，不重写整节。返回 {patches:[{id,resolves,paragraph 或 concept 或 link,proof:{excerpt,reason,basis:[{ref,quote}]}}]}。',
    'id 为已有段落、词义或图关系的编号；只有全节结构或书目覆盖缺失时才新增，id 分别用 new-p1、new-c1、new-l1（多项递增）。resolves 是 issues 的 n 组成的整数数组，从 0 开始。同一个 id 的全部问题合成一项。',
    'paragraph 为 {kind,text,refs}，kind 可为 scene/quote/source/analysis/example。concept 为 {term,definition,example,distinction,aliases,refs}。link 为 {from,to,relation,refs}，端点用词义 id。',
    'proof.excerpt 复制修正后的完整新句，包括每个改动的句子，至少 8 个实字。basis 给每条 refs 配上对应的完整 passages.quote，按原文照抄。reason 说明证据怎样支持改后的表达或具体质量问题怎样修正。',
    '用简洁的中文，不要在正文或说明中使用英文引号。概念必须在正文出现，每个词义限一本书。若词卡涉及别书引发争议，删去对照，改写为同一本书内的适用边界。',
    '已被判定为有问题的措辞必须改掉。语义核验缺少有效结果时，可以用证据复核原句。修不好的项留空，禁止猜测或换文替代整个节。',
  ].join('\n'), { ...input, passages }, patchList)
  if (!result) throw new Error('无法读取本次修补结果。原稿已保留，这次请求已计入次数。')
  const offered = new Map(passages.map(row => [row.ref, row.quote]))
  const next: SectionDraft = {
    ...unchanged, paragraphs: [...draft.paragraphs], concepts: [...draft.concepts], links: [...draft.links],
  }
  const accepted = new Set<number>()
  const edited = new Set<string>()
  const added = new Map<string, string>()
  const maxReplacements = Math.min(3, Math.max(0, draft.paragraphs.length - 1))
  let replacements = 0
  let additions = 0
  const assignedId = (prefix: string, rows: Entry[]) => {
    let number = rows.length + 1
    while (rows.some(row => row.id === prefix + number)) number++
    return prefix + number
  }
  // A malformed patch cannot discard unrelated valid corrections or resolve its own issue.
  const changes = result.flatMap(item => {
    const parsed = patch.safeParse(item)
    if (parsed.success) return [parsed.data]
    const check = patchBase.strict().safeParse(item)
    if (!check.success) return []
    const { id, resolves } = check.data
    const old = byId.get(id)
    if (!old || resolves.some(n => targets[n]?.code !== 'audit' || targets[n]?.target !== id)) return []
    const fields = 'kind' in old ? { paragraph: old } : 'term' in old ? { concept: old } : { link: old }
    const unchanged = patch.safeParse({ ...check.data, ...fields })
    return unchanged.success ? [unchanged.data] : []
  })
  for (const change of changes.sort((a, b) => Number('link' in a) - Number('link' in b))) {
    if (edited.has(change.id)) continue
    const previous = byId.get(change.id)
    let row: Entry
    if ('paragraph' in change) {
      if (previous ? !('kind' in previous) : !/^new-p\d+$/.test(change.id)) continue
      row = { ...change.paragraph, id: previous?.id ?? assignedId('p', next.paragraphs) }
    } else if ('concept' in change) {
      if (previous ? !('term' in previous) : !/^new-c\d+$/.test(change.id)) continue
      row = { ...change.concept, id: previous?.id ?? assignedId(sectionKey(section) + '-c', next.concepts) }
    } else {
      if (previous ? !('from' in previous) : !/^new-l\d+$/.test(change.id)) continue
      row = {
        ...change.link, id: previous?.id ?? assignedId('l', next.links),
        from: added.get(change.link.from) ?? change.link.from, to: added.get(change.link.to) ?? change.link.to,
      }
    }
    const related = change.resolves.filter(n => targets[n] && compatible(targets[n], row, previous, ctx, indexed))
    if (!related.length || !substantiated(row, change.proof, offered, previous)) continue
    const altered = previous && JSON.stringify(row) !== JSON.stringify(previous)
    if (previous && 'kind' in previous && 'kind' in row && previous.kind !== row.kind &&
        ['scene', 'example'].includes(row.kind) && !['scene', 'example'].includes(previous.kind)) continue
    if ('kind' in row && altered && replacements >= maxReplacements) continue
    if ('kind' in row && !previous && additions >= 3) continue
    for (const n of related) {
      const { code, excerpt } = targets[n]
      if (!isSemantic(items[n]) || code === 'audit') {
        accepted.add(n)
      } else if (previous && altered && semanticChange(previous, row, change.proof.excerpt, excerpt)) {
        accepted.add(n)
      }
    }
    if (related.some(n => isSemantic(items[n])) && !related.some(n => accepted.has(n))) continue
    edited.add(change.id)
    if (!previous) added.set(change.id, row.id)
    if ('kind' in row) {
      if (previous) next.paragraphs[next.paragraphs.findIndex(item => item.id === row.id)] = row
      else if (related.some(n => targets[n].code === 'opening')) next.paragraphs.unshift(row)
      else placeParagraph(next.paragraphs, row)
      if (altered) replacements++
      if (!previous) additions++
    } else if ('term' in row) {
      if (previous) next.concepts[next.concepts.findIndex(item => item.id === row.id)] = row
      else next.concepts.push(row)
    } else {
      if (previous) next.links[next.links.findIndex(item => item.id === row.id)] = row
      else next.links.push(row)
    }
  }
  next.pending = items.filter((message, n) => isSemantic(message) && !accepted.has(n))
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
  if (identityConflict) {
    paragraphs.forEach((row, index) => { row.id = `p${index + 1}` })
  }
  if (targets.some(item => !draft.paragraphs.some(row => row.id === item.target)) &&
      !paragraphs.some(row => row.id === 'withheld')) {
    paragraphs.push({ id: 'withheld', kind: 'notice', text: notice, refs: [] })
  }
  const concepts = draft.concepts.filter(row => !identityConflict && !disputed.has(row.id) &&
    paragraphs.some(paragraph => paragraph.kind !== 'notice' && paragraph.text.includes(row.term)))
  const earlier = identityConflict ? [] : draft.earlier
  const liveTerms = new Set([...earlier, ...concepts].flatMap(row => [row.term, ...row.aliases]))
  const removedTerms = new Set(draft.concepts.flatMap(row => [row.term, ...row.aliases]).filter(term => !liveTerms.has(term)))
  for (const row of paragraphs) {
    if (row.kind === 'quote' || row.kind === 'notice') continue
    row.text = row.text.replace(quotedText(), (match, ...groups: (string | undefined)[]) => {
      const literal = groups.slice(0, 4).find(Boolean)!
      return removedTerms.has(literal) ? literal : match
    })
  }
  const nodes = new Set([...earlier, ...concepts].map(row => row.id))
  const links = draft.links.filter(row => !identityConflict && !disputed.has(row.id) && nodes.has(row.from) && nodes.has(row.to))
  return {
    draft: { ...draft, paragraphs, concepts, links, earlier, pending: [], withheld },
    paragraphs: paragraphs.map(row => row.text),
  }
}
