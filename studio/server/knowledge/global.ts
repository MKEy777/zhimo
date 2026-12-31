import { z } from 'zod'
import type { Outline } from '../../shared/commission.js'
import type { ConceptSynthesis, CrossBookFinding, ResearchLine, TopicSynthesis } from '../../shared/archive.js'
import { budget } from '../composition/schema.js'
import { askOnce, batches, clip, groupBy, recover, settledMap, text, topicTerms, unique } from '../editor/support.js'
import type { Claim, ReadingResult, ResearchRun } from '../research/contract.js'
import type { Knowledge } from './index.js'
import { cluster, line, section, type Cluster } from './synthesize.js'

const judgement = z.object({
  left: z.number().int().positive(), right: z.number().int().positive(),
  leftQuote: z.number().int().positive().default(1), rightQuote: z.number().int().positive().default(1),
  type: z.enum(['支持','修正','冲突','延伸','不可比','未决','因果','前提','辨析']),
  explanation: text.max(400),
})
const analysis = z.object({ relations: z.array(judgement).max(4), independent: z.array(z.number().int()).default([]),
  open: z.array(text.max(180)).max(3).default([]) })
const audit = z.object({ decisions: z.array(z.object({ n: z.number().int(), accept: z.boolean(),
  reason: z.string().nullish() })).min(1) })

function interleave(rows: Claim[]) {
  const sets = [...groupBy(rows, row => row.bookId).values()]
  return Array.from({ length: Math.max(0, ...sets.map(row => row.length)) }, (_, i) =>
    sets.flatMap(rows => rows[i] ?? [])).flat()
}

function compareGroups(rows: Claim[], size: number) {
  const ordered = interleave(rows)
  return batches(ordered, size).map((part, i) => {
    const first = part[0]
    if (part.every(c => c.bookId === first.bookId)) {
      const other = ordered.find(c => c.bookId !== first.bookId) ?? (part.length === 1 && i ? ordered[0] : undefined)
      if (other) return [...part, other]
    }
    return part
  })
}

export function findingLine(f: CrossBookFinding): ResearchLine {
  return { ...line(f.type + ' · ' + f.explanation, [f.leftRef, f.rightRef], [f.left, f.right]), findingId: f.id }
}

const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort())
type Transfer = { findings: CrossBookFinding[]; checked: string[]; open: string[]; gaps: string[]; units: string[] }
async function checkBatch(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, title: string, topicId: string,
  batch: Claim[], serial: number): Promise<Transfer> {
  const result: Transfer = { findings: [], checked: [], open: [], gaps: [], units: [] }
  const label = '《' + title + '》第 ' + (serial + 1) + ' 组'
  const cross = new Set(batch.map(row => row.bookId)).size > 1
  const relationRule = cross
    ? '这是跨书批次。每条关系的两侧必须来自不同书，只能使用支持、修正、冲突、延伸、不可比、未决。只有同书关联或找不到对方命题的编号放入 independent。'
    : '这是同书批次，可使用前提、因果、辨析、未决，也可以说明支持、修正、冲突、延伸或不可比。'
  let issues: string[] = []
  for (let round = 0; round <= 2; round++) {
    const id = 'global-' + topicId + '-' + serial + '-' + round
    const compact = budget(run.ctx) < 8500
    const rows = batch.map((c, i) => {
      const refs = c.citations.slice(0, compact ? 1 : 3)
      const evidence = refs.map((key, index) => {
        const cite = knowledge.citations.get(key)!
        const block = reading.sources.find(row => row.id === cite.sourceId)!.blocks[cite.block]
        const radius = compact ? 18 : 30 + round * 60
        const context = block.text.slice(Math.max(0, cite.offset - radius), cite.offset + cite.quote.length + radius)
        return { n: index + 1, quote: cite.quote, context }
      })
      return { n: i + 1, book: clip(reading.books.find(book => book.id === c.bookId)!.title, 55),
        voice: c.voice, speaker: clip(c.speaker ?? '', 38), topic: clip(c.topic, 50),
        proposition: clip(c.proposition, compact ? 70 : 160), scope: clip(c.scope, compact ? 45 : 120),
        premises: clip(c.premises.join('、'), compact ? 45 : 100), evidence }
    })
    const payload = { title, cross, rows, issues: issues.slice(0, 3).map(msg => clip(msg, 100)) }
    const spec = { id, stage: 'link' as const, role: 'comparator' as const, label: (round ? '回查双方原文 · ' : '全局对照 · ') + label,
      input: [batch.map(c => c.id), payload, relationRule], toolRounds: 0 }
    result.units.push(id)
    const reply = await recover(run, spec, async ctx => {
      if (JSON.stringify(payload).length + 630 > budget(ctx)) return null
      return askOnce(ctx, 'global-compare',
        '逐项分析同题命题。返回 {relations:[{left:1,right:2,leftQuote:1,rightQuote:1,type,explanation}],independent:[3],open:[]}。两侧填材料 n，Quote 字段分别填该侧 evidence.n。每批最多四组。' +
        relationRule + '解释须点明双方作者或书名、对象、条件、差异与判断依据，不写编号。不相关的填入 independent。所有编号须有着落。open 只列原著仍未解的问题。',
        payload, analysis)
    }, () => undefined)
    issues = []
    if (!reply) { issues.push('对照回复无法核实。'); continue }
    const proposed: CrossBookFinding[] = []
    const included = new Set(reply.independent.filter(n => batch[n - 1]))
    for (const row of reply.relations) {
      const a = batch[row.left - 1], b = batch[row.right - 1]
      if (!a || !b || a === b || !rows[row.left - 1].evidence[row.leftQuote - 1] ||
        !rows[row.right - 1].evidence[row.rightQuote - 1] ||
        (a.bookId !== b.bookId && ['前提','辨析','因果'].includes(row.type)) ||
        (cross && a.bookId === b.bookId) || /@[A-Z]\d+/u.test(row.explanation)) {
        issues.push('双侧原文或研究对象不匹配。')
        continue
      }
      included.add(row.left)
      included.add(row.right)
      proposed.push({ id: id + '-' + (proposed.length + 1), left: a.id, right: b.id,
        leftRef: a.citations[row.leftQuote - 1], rightRef: b.citations[row.rightQuote - 1],
        type: row.type, explanation: row.explanation, adopted: false, topicId })
    }
    if (included.size !== batch.length) issues.push('需要逐项核查，包括独立贡献。')
    if (proposed.length) {
      const check = { title, comparisons: proposed.map((f, i) => {
        function side(key: string, ref: string) {
          const c = batch.find(c => c.id === key)!
          const row = rows[batch.indexOf(c)]
          return { book: row.book, speaker: row.speaker, claim: row.proposition, original: row.evidence[c.citations.indexOf(ref)] }
        }
        return { n: i + 1, left: side(f.left, f.leftRef), right: side(f.right, f.rightRef), type: f.type, explanation: f.explanation }
      }) }
      result.units.push(id + '-audit')
      const review = await recover(run, { ...spec, id: id + '-audit', role: 'reviewer', input: check, dependsOn: [id],
        label: '独立核验 · ' + label }, async ctx => {
        if (JSON.stringify(check).length + 500 > budget(ctx)) return null
        const verdict = await askOnce(ctx, 'global-review', '逐项核对双方原句、归属、比较尺度和结论强度。只返回 {decisions:[{n,accept:true或false,reason}]}。有误时给一句具体纠正建议。', check, audit)
        return verdict && proposed.every((_, i) => verdict.decisions.filter(row => row.n === i + 1).length === 1)
          ? verdict : null
      }, () => undefined)
      proposed.forEach((f, i) => {
        const decision = review?.decisions.find(row => row.n === i + 1)
        if (!decision?.accept) issues.push(decision?.reason || '审校未能确认两侧原文。')
        else if (!result.findings.some(old => pairKey(old.left, old.right) === pairKey(f.left, f.right))) result.findings.push(f)
      })
    }
    result.open = reply.open
    if (!issues.length) {
      result.checked = batch.map(row => row.id)
      return result
    }
  }
  result.gaps.push(label + '的跨篇对照经补读仍有缺口。' + clip(issues.join(' '), 150))
  result.checked = unique(result.findings.flatMap(f => [f.left, f.right]))
  return result
}

// Clustering can keep every book separate even when the approved outline
// explicitly asks for a comparison. Retrieve candidates for one such question.
// Only checkBatch can turn those candidates into an audited finding.
function requestedComparison(outline: Outline, claims: Claim[], knowledge: Knowledge): Cluster | undefined {
  const sections = outline.sections.filter(s => (s.bookIds?.length ?? 0) > 1)
  if (!sections.length) return
  const candidates = claims.map(c => ({ id: c.id, book: c.bookId,
    terms: topicTerms([c.topic, c.proposition, ...c.citations.map(id => knowledge.citations.get(id)!.quote)].join(' ')) }))
  let best: Cluster | undefined
  let score = 0
  for (const section of sections) {
    const prompt = section.title + ' ' + section.question
    const wanted = topicTerms(prompt + ' ' + outline.question)
    const local = topicTerms(prompt)
    const chosen = new Map<string, { id: string; weight: number }>()
    for (const { book, id, terms } of candidates) {
      if (!section.bookIds!.includes(book)) continue
      let weight = 0
      for (const term of terms) if (wanted.has(term)) weight += local.has(term) ? 2 : 1
      if (weight > (chosen.get(book)?.weight ?? 0)) chosen.set(book, { id, weight })
    }
    const rows = [...chosen.values()]
    const total = rows.reduce((n, row) => n + row.weight, 0)
    if (rows.length >= 2 && total > score) {
      score = total
      best = { title: clip(section.title + ' · 对读', 90), ids: rows.map(row => row.id) }
    }
  }
  return best
}

export async function globalStudy(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge, outline: Outline,
  concepts: ConceptSynthesis[], dependencies: string[], gaps: string[]) {
  const primary = knowledge.claims.filter(c => c.core)
  const pool = primary.length ? primary : knowledge.claims
  const byId = new Map(pool.map(c => [c.id, c]))
  const items = pool.map(c => ({ id: c.id, book: reading.books.find(b => b.id === c.bookId)!.title,
    title: c.topic, detail: c.proposition, quote: knowledge.citations.get(c.citations[0])!.quote }))
  const groups: Cluster[] = await cluster(run, 'issue', items, outline, dependencies, gaps)
  // A concept shared across neighbouring topics warrants a second look even
  // when the topic titles differ. Use exact evidence identity for this join.
  const refClaims = new Map<string, string[]>()
  for (const c of pool) for (const ref of c.citations) refClaims.set(ref, [...(refClaims.get(ref) ?? []), c.id])
  const pairs = new Set<string>()
  const known = new Map<string, Set<number>>()
  groups.forEach((g, i) => g.ids.forEach(id => known.set(id, new Set([...(known.get(id) ?? []), i]))))
  for (const entry of concepts) {
    const ids = unique(entry.sections[0].lines.flatMap(row => row.citations.flatMap(id => refClaims.get(id) ?? [])))
    if (ids.length < 2 || [...known.get(ids[0]) ?? []].some(i => ids.every(id => known.get(id)?.has(i)))) continue
    const key = JSON.stringify([...ids].sort())
    if (!pairs.has(key)) groups.push({ title: entry.title + '的不同用法', ids })
    pairs.add(key)
  }
  if (new Set(primary.map(c => c.bookId)).size > 1 &&
    !groups.some(g => new Set(g.ids.map(id => byId.get(id)!.bookId)).size > 1)) {
    const comparison = requestedComparison(outline, primary, knowledge)
    if (comparison) groups.push(comparison)
  }
  const size = budget(run.ctx) < 8500 ? 2 : budget(run.ctx) < 16000 ? 3 : 5
  const tasks = groups.flatMap((g, index) => compareGroups(g.ids.map(id => byId.get(id)!), size)
    .map((batch, i) => ({ batch, i, index })).filter(task => task.batch.length > 1))
  const answers = await settledMap(tasks, 2, task => checkBatch(run, reading, knowledge, groups[task.index].title,
    'topic-' + (task.index + 1), task.batch, task.i))
  const findings: CrossBookFinding[] = []
  const checked = new Set<string>()
  const topics = groups.map((g, index): TopicSynthesis => {
    const id = 'topic-' + (index + 1)
    const claims = g.ids.map(key => byId.get(key)!)
    const matches = answers.filter((_, i) => tasks[i].index === index)
    const local = matches.flatMap(row => row.findings)
    findings.push(...local)
    if (g.ids.length === 1) checked.add(g.ids[0])
    for (const answer of matches) {
      dependencies.push(...answer.units)
      gaps.push(...answer.gaps)
      for (const key of answer.checked) checked.add(key)
    }
    const bookIds = unique(claims.map(c => c.bookId))
    const positions = claims.map(c => line('《' + reading.books.find(b => b.id === c.bookId)!.title + '》 · ' +
      c.proposition + (c.scope ? '（' + c.scope + '）' : ''), c.citations, [c.id]))
    const open = unique(matches.flatMap(row => row.open)).map(q => line(q))
    const main = local.filter(f => f.type !== '未决')
    return { kind: 'topic', id, title: g.title, bookIds, related: [], locations: [], findingIds: local.map(f => f.id),
      sections: [
        section('问题与综合判断', main.length ? main.map(findingLine) : [line('本专题保留各自的论述，目前没有可合并的确定判断。')]),
        section('各书立场与适用条件', positions),
        section('共同原理与补充', main.filter(f => ['支持','延伸','修正'].includes(f.type)).map(findingLine)),
        section('分歧与边界', main.filter(f => !['支持','延伸','修正'].includes(f.type)).map(findingLine)),
        section('未决问题', [...open, ...local.filter(f => f.type === '未决').map(findingLine),
          ...matches.flatMap(row => row.gaps).map(text => ({ text, citations: [], gap: true }))]),
      ] }
  })
  return { topics, findings, checked: primary.filter(c => checked.has(c.id)).length }
}
