import { z } from 'zod'
import type { ConceptSynthesis, ResearchLine } from '../../shared/archive.js'
import type { Outline } from '../../shared/commission.js'
import type { Concept } from '../../shared/types.js'
import { budget } from '../composition/schema.js'
import { ask, batches, clip, groupBy, recover, settledMap, text, unique, valid } from '../editor/support.js'
import type { ReadingResult, ResearchRun } from '../research/contract.js'
import type { Knowledge } from './index.js'

export type Cluster = { title: string; ids: string[] }
export type Candidate = { id: string; book: string; title: string; detail: string; quote: string }
export const line = (text: string, citations: string[] = [], claimIds?: string[]): ResearchLine =>
  ({ text, citations: unique(citations), ...(claimIds?.length ? { claimIds } : {}) })
export const section = (title: string, lines: ResearchLine[]) => ({ title, lines })
const mergeSchema = z.object({
  groups: z.array(z.object({ title: text.max(90), items: z.array(z.number().int().positive()).min(1) })),
})
const normal = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s《》“”]/gu, '')
function merge(groups: Cluster[]) {
  return [...groupBy(groups, g => normal(g.title)).values()].map(rows => ({
    title: rows[0].title, ids: unique(rows.flatMap(g => g.ids)),
  }))
}

// Interleave books before clustering so that terminology in the first volume
// cannot monopolise the context. Merge the resulting short topic inventories.
export async function cluster(run: ResearchRun, kind: 'sense' | 'issue', items: Candidate[], outline: Outline,
  dependencies: string[], gaps: string[]): Promise<Cluster[]> {
  const issues = kind === 'issue'
  const role = issues ? 'comparator' : 'lexicographer'
  const books = [...groupBy(items, row => row.book).values()]
  const ordered = Array.from({ length: Math.max(0, ...books.map(rows => rows.length)) }, (_, i) =>
    books.flatMap(rows => rows[i] ?? [])).flat()
  const purpose = issues ? '跨书问题' : '词义'
  const size = Math.max(3, Math.min(26, Math.floor((budget(run.ctx) - 1700) / 430)))
  async function classify(rows: Candidate[], pass: number, i: number) {
    if (rows.length < 2) return rows.map(row => ({ title: row.title, ids: [row.id] }))
    const id = 'archive-' + kind + '-' + pass + '-' + i
    const input = { items: rows.map((row, index) => ({ n: index + 1, book: clip(row.book, 45),
      title: clip(row.title, 65), detail: clip(row.detail, 105), quote: clip(row.quote, 80) })),
      question: clip(outline.question, 125) }
    const sets = await recover<Cluster[]>(run, { id, stage: 'link', role, label: (pass ? '合并全书组' : '辨认') + purpose + ' · ' + (i + 1),
      input: [rows.map(row => row.id), input], toolRounds: 0 }, async ctx => {
      const result = await ask(ctx, 'cluster-' + kind, (issues
        ? '从各书要解释的对象、机制、分歧与反例提炼共同问题。让立场相反和用词不同的同题命题相遇。优先组织能用多书核查的问题，保留独立贡献。一个命题可属于两个问题。'
        : '按解释对象、定义和原句辨析，合并同义异名，为同词异义建立共同的辨析入口，保留书别词义。一个词义只分配一次。不要把无关内容归为一组。') +
        ' 本轮只分组，不下结论。返回 {groups:[{title:"具体的中文标题",items:[1,2]}]}，items 使用材料的 n，每项至少出现一次。', input, mergeSchema)
      const seen = new Map<number, number>()
      const groups = result.groups.map(group => ({ title: group.title, ids: unique(group.items).map(n => {
        const count = (seen.get(n) ?? 0) + 1
        valid(rows[n - 1] && count <= (issues ? 2 : 1), '分组有越界或重复编号。')
        seen.set(n, count)
        return rows[n - 1].id
      }) }))
      valid(seen.size === rows.length, '分组遗漏了材料。')
      return groups
    }, () => {
      gaps.push(purpose + '第 ' + (i + 1) + ' 批未能完成语义归并，保留原始议题。')
      return rows.map(row => ({ title: row.title, ids: [row.id] }))
    })
    return sets
  }
  const first = batches(ordered, size)
  let groups = merge((await settledMap(first, 2, (rows, i) => classify(rows, 0, i))).flat())
  const ids = first.flatMap((rows, i) => rows.length > 1 ? ['archive-' + kind + '-0-' + i] : [])
  if (first.length > 1 && groups.length > 1) {
    const byId = new Map(items.map(row => [row.id, row]))
    const headings = groups.map((group, i) => {
      const examples = group.ids.map(id => byId.get(id)!)
      return { id: String(i), title: group.title, book: unique(examples.map(item => item.book)).join('、'),
        detail: unique(examples.map(item => item.title)).join('、'), quote: examples[0].detail }
    })
    const parts = batches(headings.sort((a,b) => a.title.localeCompare(b.title, 'zh')), size)
    const combined = await settledMap(parts, 2, (part, i) => classify(part, 1, i))
    groups = merge(combined.flat().map(row => ({ title: row.title, ids: row.ids.flatMap(id => groups[Number(id)].ids) })))
    parts.forEach((rows, i) => { if (rows.length > 1) ids.push('archive-' + kind + '-1-' + i) })
  }
  dependencies.push(...ids)
  return groups
}

export function senseEntry(id: string, title: string, senses: Concept[], reading: ReadingResult): ConceptSynthesis {
  const describe = (sense: Concept) => {
    const book = reading.books.find(b => b.id === sense.bookId)!
    return book.author + '《' + book.title + '》的「' + sense.title + '」'
  }
  const source = (key: 'definition' | 'example' | 'distinction') => senses.flatMap(sense =>
    sense[key] ? [line(describe(sense) + ' · ' + sense[key], sense.citations)] : [])
  const bookIds = unique(senses.map(s => s.bookId))
  return { kind: 'concept', id, title, senseIds: senses.map(s => s.id), bookIds, related: [], locations: [],
    sections: [
      section('书别定义', source('definition')),
      section('共同点', []), section('分歧与适用边界', source('distinction')), section('综合判断', []),
      section('理解示例', source('example')),
      section('别名与近义表达', senses.flatMap(s => s.aliases.length ?
        [line(describe(s) + ' · ' + s.aliases.join('、'), s.citations)] : [])),
      section('来源', [line(bookIds.length === 1 ? '单一来源，保留原书的解释。' : '涉及 ' + bookIds.length + ' 部著作。')]),
    ] }
}

export async function synthesizeConcepts(run: ResearchRun, reading: ReadingResult, knowledge: Knowledge,
  outline: Outline, dependencies: string[], gaps: string[]) {
  const senses = new Map(knowledge.concepts.map(sense => [sense.id, sense]))
  const items = knowledge.concepts.map(sense => ({ id: sense.id, title: sense.title,
    book: reading.books.find(b => b.id === sense.bookId)!.title,
    detail: [...sense.aliases, sense.definition].join(' · '), quote: knowledge.citations.get(sense.citations[0])!.quote }))
  const groups = await cluster(run, 'sense', items, outline, dependencies, gaps)
  return settledMap(groups, 2, async (g, i) => {
    const sources = g.ids.map(id => senses.get(id)!)
    const entry = senseEntry('concept-' + (i + 1), g.title, sources, reading)
    if (sources.length === 1) {
      entry.sections[3].lines.push(line(sources[0].definition, sources[0].citations))
      return entry
    }
    const parts = batches(sources.slice(1), Math.min(5, Math.max(1, Math.floor((budget(run.ctx) - 1500) / 500) - 1)))
    for (const [part, members] of parts.entries()) {
      const batch = [sources[0], ...members]
      const id = 'archive-definition-' + i + '-' + part
      const input = { title: entry.title, senses: batch.map((s, j) => ({ n: j + 1, title: clip(s.title, 55),
        book: clip(reading.books.find(b => b.id === s.bookId)!.title, 70),
        definition: clip(s.definition, 130), quote: knowledge.citations.get(s.citations[0])!.quote })) }
      const decision = await recover(run, { id, stage: 'link', role: 'lexicographer', label: '综合词义 · ' + entry.title,
        input, toolRounds: 0 }, async ctx => {
        const schema = z.object({ synthesis: text.max(400), common: z.string().nullish(), difference: z.string().nullish() })
        return ask(ctx, 'sense-synthesis', '逐侧核实定义和原句。给中文读者解释这些词义能否互换、适用范围和理由。无充分共识时 common 留空。区分研究对象、前提和尺度。只返回 {synthesis,common,difference}，每项一句，直接说作者和内容，不用编号。', input, schema)
      }, () => undefined)
      dependencies.push(id)
      if (!decision) {
        gaps.push('「' + entry.title + '」的词义比较待核实。')
        entry.sections[3].lines.push({ text: '词义比较待核实。', gap: true, citations: [] })
        continue
      }
      const refs = batch.map(s => s.citations[0])
      if (decision.common?.trim()) entry.sections[1].lines.push(line(decision.common, refs))
      if (decision.difference?.trim()) entry.sections[2].lines.push(line(decision.difference, refs))
      entry.sections[3].lines.push(line(decision.synthesis, refs))
    }
    return entry
  })
}
