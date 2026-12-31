import { z } from 'zod'
import type { Citation } from '../../shared/types.js'
import { budget, fit } from '../composition/schema.js'
import { ask, askOnce, batches, clip, editorialNotation, recover, settledMap, text, unique } from '../editor/support.js'
import type { BookPack, Claim, ReadingResult, ResearchRun } from './contract.js'
import { citationFor, type EvidenceSource } from './evidence.js'
import { partition, passage, readingBlocks, type Passage } from './passages.js'

const position = z.number().int().positive()
const omission = z.object({ query: text.max(80), reason: text.max(180) })
const survey = z.object({ missing: z.array(omission).max(2) })
const addition = z.object({ claim: z.object({
  n: position, quote: text.max(100), proposition: text.max(280), topic: text.max(90),
  voice: z.enum(['author', 'reported', 'gloss']), speaker: text.nullish(),
}).nullable() })

export async function supplement(run: ResearchRun, reading: ReadingResult, pack: BookPack, gaps: string[]) {
  const bookId = pack.book.id
  const base = { bookId, stage: 'evidence' as const, toolRounds: 0 }
  const title = clip(pack.book.title, 100)
  const claims = pack.claims.filter(c => c.core).map(c => clip(c.proposition, 140))
  const input = { title, thesis: clip(pack.thesis, 240), spine: clip(pack.argumentSpine.join(' / '), 600),
    claims: fit(claims, budget(run.ctx) - 2050), total: claims.length }
  const audit = 'note-omissions-' + bookId
  const result = await recover(run, { ...base, id: audit, role: 'reviewer', label: '检查主干遗漏 · ' + title,
    input, dependsOn: ['read-pack-' + bookId] }, ctx =>
    ask(ctx, 'note-omissions', '对比主线和已提取的核心命题。仅对明显遗漏的关键机制，返回 {missing:[{query,reason}]}。query 是能在原著中搜到的短语。最多两处，无遗漏回空数组。若只展示部分命题，慎重判断。', input, survey),
  () => null)
  const dependencies = [audit]
  if (!result) gaps.push('本书主干遗漏尚未核完。')
  if (!result?.missing.length) return dependencies

  const auxiliary = new Set(pack.coverage.sources?.filter(s => s.auxiliary).map(s => s.sourceId))
  const sources = new Map<string, EvidenceSource>()
  for (const manuscript of reading.sources) {
    if (manuscript.bookId !== bookId || auxiliary.has(manuscript.id)) continue
    sources.set(manuscript.id, { manuscript, auxiliary: false, flags: partition(manuscript, 4000).flags })
  }
  for (const [index, item] of result.missing.entries()) {
    const id = audit + '-' + index
    dependencies.push(id)
    const extra = await recover(run, { ...base, id, role: 'rereader', label: '补读 · ' + item.query,
      input: item, dependsOn: [audit] }, async ctx => {
      const windows: Passage[] = []
      for (const { manuscript, flags } of sources.values()) {
        const hits = await ctx.search(manuscript.id, item.query, 3)
        for (const block of unique(hits)) {
          if (!flags[block]) continue
          const body = manuscript.blocks[block].text
          const at = body.indexOf(item.query)
          const from = Math.max(0, at - 170)
          windows.push(passage(manuscript, block, from, Math.min(body.length, from + 520)))
        }
      }
      const passages = fit(windows.slice(0, 8).map((row, i) => ({ n: i + 1, text: row.text })), budget(ctx) - 1150)
      if (!passages.length) return null
      const { claim } = await ask(ctx, 'note-supplement',
        '只补所查机制。返回 {claim:{n,quote,topic,proposition,voice,speaker}}，n 取片段编号，quote 逐字短引最多100字，voice 取 author、reported 或 gloss。转述必填 speaker。缺证回 {claim:null}。',
        { title, ...item, passages }, addition)
      if (!claim || !passages.some(p => p.n === claim.n) || (claim.voice === 'reported' && !claim.speaker)) return null
      const row = windows[claim.n - 1]
      const cite = citationFor(pack.book, { sourceId: row.sourceId, block: row.block, quote: claim.quote }, [row], sources)
      if (!cite) return null
      return { claim, cite }
    }, () => null)
    if (!extra) {
      gaps.push('未能补证 · ' + item.reason)
      continue
    }
    const { claim, cite } = extra
    if (pack.claims.some(c => c.proposition === claim.proposition && c.core)) continue
    if (!pack.citations.some(c => c.id === cite.id)) pack.citations.push(cite)
    pack.claims.push({ id: 'claim-' + id, bookId, topic: claim.topic, proposition: claim.proposition,
      voice: claim.voice, speaker: claim.speaker ?? undefined, citations: [cite.id], sourceUnitIds: [id],
      premises: [], argument: '', scope: '', core: true })
  }
  return dependencies
}

const detail = text.max(280)
const revision = z.object({
  n: position, premises: z.array(detail).min(1).max(4), argument: detail, scope: detail,
  counter: detail.nullish(), inferred: z.boolean(), method: detail.nullish(),
  additional: z.array(z.object({ n: position, quote: text.max(100) })).max(3).nullish(),
})
const report = z.object({ rows: z.array(z.unknown()) })
const review = z.object({ decisions: z.array(z.object({ n: position, accept: z.boolean(), reason: text.nullish() })) })
type Revision = z.infer<typeof revision>
export type Reviewed = { claim: Claim; method?: string; inferred: boolean }

function usable(row: Revision, claim: Claim) {
  const fields = [...row.premises, row.argument, row.scope]
  return row.argument !== claim.proposition && !fields.some(value =>
    /^(未明示|不详|未知|无|待核实|不适用|略|N\/A)[。.]?$/iu.test(value) || editorialNotation(value))
}

export async function reviewCore(run: ResearchRun, reading: ReadingResult, pack: BookPack, refs: Map<string, Citation>) {
  const bookId = pack.book.id
  const compact = budget(run.ctx) < 7200
  const groups = batches(pack.claims.filter(c => c.core), compact ? 1 : 3)
  const sources = new Map(reading.sources.map(source => [source.id, source]))
  const auxiliary = new Set(pack.coverage.sources?.filter(s => s.auxiliary).map(s => s.sourceId))
  const manuscripts = new Map<string, EvidenceSource>()
  // A longer window in the same block cannot recover a premise in another
  // paragraph. Offer adjoining prose on a reread, scoped to the cited file.
  function nearby(claim: Claim, distance: number) {
    const windows = new Map<string, Passage>()
    for (const key of claim.citations) {
      const ref = refs.get(key)!
      const source = sources.get(ref.sourceId)!
      if (source.bookId !== bookId || auxiliary.has(source.id)) continue
      if (!manuscripts.has(source.id)) {
        manuscripts.set(source.id, { manuscript: source, flags: readingBlocks(source), auxiliary: false })
      }
      const { flags } = manuscripts.get(source.id)!
      for (let step = 1; step <= distance; step++) {
        for (const block of [ref.block - step, ref.block + step]) {
          if (!flags[block]) continue
          const length = source.blocks[block].text.length
          const from = block < ref.block ? Math.max(0, length - 240) : 0
          windows.set(source.id + ':' + block, passage(source, block, from, Math.min(length, from + 240)))
        }
      }
    }
    return [...windows.values()]
  }
  const products = await settledMap(groups, 2, async (batch, index) => {
    const dependencies: string[] = []
    const approved = new Map<string, Reviewed>()
    const feedback = new Map<string, string>()
    for (let round = 0; round <= 2; round++) {
      const pending = batch.filter(c => !approved.has(c.id) && c.citations.length)
      if (!pending.length) break
      const windows = pending.map(c => round ? nearby(c, round) : [])
      const rows = pending.map((c, i) => {
        const evidence = c.citations.slice(0, 6).map(key => {
          const ref = refs.get(key)!
          const block = sources.get(ref.sourceId)!.blocks[ref.block]
          const radius = Math.min(compact ? 55 : 70 + 80 * round, Math.floor(240 / c.citations.length))
          return { quote: ref.quote, context: block.text.slice(Math.max(0, ref.offset - radius), ref.offset + ref.quote.length + radius) }
        })
        return { n: i + 1, proposition: c.proposition, voice: c.voice, speaker: c.speaker,
          evidence, issue: feedback.get(c.id) }
      })
      const id = 'note-core-' + bookId + '-' + index + '-' + round
      const spec = { bookId, stage: 'evidence' as const, toolRounds: 0 }
      const title = clip(pack.book.title, 100)
      const room = (budget(run.ctx) - JSON.stringify({ title, rows }).length - 850) / rows.length
      const input = { title, rows: rows.map((row, i) => ({ ...row,
        nearby: round ? fit(windows[i].map((p, j) => ({ n: j + 1, text: p.text })), room) : undefined })) }
      const label = input.title + ' · 第 ' + (index + 1) + ' 批'
      dependencies.push(id)
      const proposed = await recover(run, { ...spec, id, role: round ? 'rereader' : 'synthesizer',
        label: (round ? '定向补读补写 · ' : '重建核心论证 · ') + label, input,
        dependsOn: unique(pending.flatMap(c => c.sourceUnitIds)) }, async ctx => {
        if (JSON.stringify(input).length > budget(ctx) - 660) return []
        const reply = await askOnce(ctx, 'note-core',
          '逐条回读原句。返回 {rows:[{n,premises:["前提"],argument:"从根据到结论的具体步骤",scope:"成立条件和边界",inferred:true,counter:null,method:null}]}。编者重建推理时 inferred 填 true。叙事写情境、转折及限度。反例只取原文，可复用方法写明步骤和限制，没有则填 null。每字段尽量在60字内。' +
          (round ? '按 issue 补证。缺少的依据若在本条 nearby 中，给该条加 additional:[{n,quote}]，n 取本条 nearby 编号，quote 是逐字短引，每处最多100字，最多3处。' : '') +
          '无法支持的条目省略。', input, report)
        return (reply?.rows ?? []).flatMap(raw => {
          const row = revision.safeParse(raw)
          if (!row.success) return []
          const claim = pending[row.data.n - 1]
          return claim && usable(row.data, claim) ? [row.data] : []
        })
      }, () => [])
      const extras = new Map<number, Citation[]>()
      const candidates = proposed.filter(candidate => {
        if (proposed.filter(other => other.n === candidate.n).length !== 1) return false
        const index = candidate.n - 1
        const selected: Citation[] = []
        for (const { n, quote } of candidate.additional ?? []) {
          if (!input.rows[index].nearby?.some(row => row.n === n)) return false
          const window = windows[index][n - 1]
          const cite = citationFor(pack.book, { sourceId: window.sourceId, block: window.block, quote }, [window], manuscripts)
          if (!cite || cite.quote !== quote) return false
          selected.push(cite)
        }
        extras.set(candidate.n, selected)
        return true
      })
      if (!candidates.length) continue
      const check = { title, rows: rows.map(row => ({ ...row, evidence: [...row.evidence,
        ...(extras.get(row.n) ?? []).map(ref => ({ quote: ref.quote }))] })), candidates }
      dependencies.push(id + '-review')
      const verdict = await recover(run, { ...spec, id: id + '-review', dependsOn: [id], role: 'reviewer',
        label: '复核核心论证 · ' + label, input: check }, async ctx => {
        if (JSON.stringify(check).length > budget(ctx) - 500) return null
        return askOnce(ctx, 'note-review', '独立核查每条候选与原句的归属、前提、推理、范围、反例和方法。推断须已标明，拒绝循环论证、空话和过度引申。返回 {decisions:[{n,accept:true,reason:null}]}，拒绝时写明如何补证。', check, review)
      }, () => null)
      for (const candidate of candidates) {
        const c = pending[candidate.n - 1]
        const answers = verdict?.decisions.filter(v => v.n === candidate.n) ?? []
        if (answers.length !== 1 || !answers[0].accept) {
          feedback.set(c.id, clip(answers[0]?.reason || '需要原文支持具体推理和边界。', 140))
          continue
        }
        const { premises, argument, scope, counter, inferred, method } = candidate
        const selected = extras.get(candidate.n)!
        approved.set(c.id, { claim: { ...c, citations: unique([...c.citations, ...selected.map(ref => ref.id)]),
          premises, argument, scope, counter: counter ?? undefined,
          sourceUnitIds: [...c.sourceUnitIds, id + '-review'] }, inferred, method: method ?? undefined })
        for (const cite of selected) refs.set(cite.id, cite)
      }
    }
    const gaps = batch.filter(c => !approved.has(c.id)).map(c => '「' + c.topic + '」' +
      (feedback.get(c.id) ?? '核心论证或原句无法核实。'))
    return { dependencies, gaps, approved: [...approved.values()] }
  })
  const seen = new Set(pack.citations.map(ref => ref.id))
  for (const product of products) for (const { claim } of product.approved) {
    for (const key of claim.citations) if (!seen.has(key)) {
      pack.citations.push(refs.get(key)!)
      seen.add(key)
    }
  }
  return { dependencies: products.flatMap(p => p.dependencies), gaps: products.flatMap(p => p.gaps),
    approved: products.flatMap(p => p.approved) }
}
