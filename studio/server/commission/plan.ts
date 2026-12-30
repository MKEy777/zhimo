import { z } from 'zod'
import type { Outline } from '../../shared/commission.js'
import { AgentProblem } from '../agent/problem.js'
import { budget, complete } from '../composition/schema.js'
import { UnitExhausted, type ResearchRun } from '../research/contract.js'
import { includeBook, type Job } from './store.js'

const text = z.string().trim().min(1)
const id = text.max(160)
export const planInput = z.object({
  title: text.max(200), question: text.max(3000),
  books: z.array(z.object({
    bookId: id, role: text.max(1200), title: text.max(400).optional(), author: z.string().trim().max(400).optional(),
    sourceIds: z.array(id).min(1).optional(), auxiliaryIds: z.array(id).optional(),
    scope: z.enum(['full', 'excerpt', 'unknown']).optional(),
  })).min(1),
  sections: z.array(z.object({ title: text.max(200), question: text.max(1200), bookIds: z.array(id).optional() })).min(1),
})

export function validatePlan(job: Job, outline: Outline) {
  const reject = (message: string): never => { throw new AgentProblem(422, message) }
  const remaining = new Set(job.materials.filter(includeBook).map(book => book.id))
  const books = new Set<string>()
  if (!planInput.safeParse(outline).success) reject('请补全计划的标题、主题、书目分工和研究要点。')
  for (const book of outline.books) {
    const main = book.sourceIds ?? [book.bookId]
    const extra = book.auxiliaryIds ?? []
    if (main[0] !== book.bookId) reject('每本书的第一份主稿必须与书目对应。')
    if (job.mode !== 'deep' && (main.length !== 1 || extra.length)) reject('轻量研究按文件分别分工。')
    for (const source of [...main, ...extra]) {
      if (!remaining.delete(source)) reject('书稿分配重复或已失效，请检查分卷与辅助材料。')
    }
    books.add(book.bookId)
  }
  if (remaining.size) reject('请为每份可用材料指定所属的书目。')
  if (job.mode !== 'deep' && (outline.sections.length < 3 || outline.sections.length > 5)) reject('轻量研究需要 3–5 个要点。')
  const referenced = new Set<string>()
  for (const section of outline.sections) {
    if (section.bookIds?.some(id => !books.has(id))) reject('研究要点使用了不在计划中的书目。')
    if (section.bookIds?.length && section.bookIds.length !== new Set(section.bookIds).size) reject('同一要点中书目不能重复。')
    for (const id of section.bookIds?.length ? section.bookIds : books) referenced.add(id)
  }
  if (job.mode === 'deep' && referenced.size !== books.size) reject('深度读本的要点需涵盖每本主读书。')
}

const refinement = z.object({
  title: text.max(120).optional(),
  sections: z.array(z.object({ number: z.number().int().positive(), title: text.max(80), question: text.max(180) })).default([]),
  books: z.array(z.object({ number: z.number().int().positive(), role: text.max(300) })).default([]),
})

/** Review dense draft copy before it can bias the investigation. An editor
 * may rephrase questions, never change the commission or source assignments. */
export async function refineProposal(run: ResearchRun, draft: Outline): Promise<Outline> {
  const sections = draft.sections.map(({ title, question }, index) => ({ number: index + 1, title, question }))
  const books = draft.books.map((book, index) => ({ number: index + 1,
    title: book.title || run.ctx.books.find(item => item.id === book.bookId)?.title, role: book.role }))
  const dense = (line: string) => line.length > 70 || /[“「『"‘'][^”」』"’'\n]{3,}[”」』"’']/u.test(line)
  if (!sections.some(row => dense(row.question) || dense(row.title)) && !books.some(row => dense(row.role))) return draft
  const input = { operation: 'review_plan', question: draft.question, title: draft.title, sections, books }
  try {
    return await run.unit({ id: 'plan-review-first', role: 'supervisor', stage: 'outline',
      label: '核对研究要点中的假设和提问方式', input, toolRounds: 0, dependsOn: ['plan-first'] }, async ctx => {
      if (JSON.stringify(input).length + 900 > budget(ctx)) return draft
      const edited = await complete(ctx, `你只做研究计划的文字复核。材料还没通读。将预设结论、未核准的引语、年代、数量和步骤改成中立的待查问题。尤其留意把作者批评的做法当成作者主张，或把针对一个角色的要求直接套到另一个角色。不要代作者回答。
保持用户问题、每一点的研究对象和书目分工。用读者听得懂的话。每一点只问一个主要问题，尽量在60字内，避免引号和大段复述。保留原书主线。若标题已经给出答案也可改成开放的标题。
只返回需修改的项 {title?,sections:[{number,title,question}],books:[{number,role}]}。按原 number 定位，不能增加、删除、合并或重排研究要点。若无需修改返回 {}。`, input, refinement)
      if (!edited) return draft
      const one = <T extends { number: number }>(rows: T[], index: number) => {
        const matches = rows.filter(row => row.number === index + 1)
        return matches.length === 1 ? matches[0] : undefined
      }
      const revised = draft.sections.map((row, index) => {
        const edit = one(edited.sections, index)
        return edit ? { ...row, title: edit.title, question: edit.question } : row
      })
      if (new Set(revised.map(row => row.question)).size !== revised.length ||
        new Set(revised.map(row => row.title)).size !== revised.length) return draft
      return { ...draft, title: edited.title ?? draft.title, sections: revised,
        books: draft.books.map((book, index) => ({ ...book, role: one(edited.books, index)?.role ?? book.role })) }
    })
  } catch (error) {
    if (!(error instanceof UnitExhausted)) throw error
    return draft
  }
}

function researchCalls(job: Job, books: number, windows: number, sections: number) {
  if (!job.work.archiveVersion || job.mode !== 'deep') return 0
  // Group-level comparison, sense alignment and book reviews run in batches.
  return books * 3 + Math.max(1, Math.ceil(windows / 2)) * 3 + sections * 2
}

export function estimateMinutes(job: Job, outline: Outline): [number, number] {
  // Include targeted rereads, the concept map, editorial checks and tool
  // follow-ups. Chapter counts can grow as new claims emerge during reading.
  const reads = job.materials.filter(includeBook).reduce((sum, book) => sum + Math.ceil(book.characters / 5000), 0)
  const books = outline.books.length
  const sections = outline.sections.length
  const steps = job.mode === 'deep'
    ? reads * 2 + books * 5 + (Math.max(sections, Math.ceil(reads / 2)) + 2) * 4 + 5 + researchCalls(job, books, reads, sections)
    : Math.ceil(books / 2) + sections * 3
  return [Math.max(1, Math.ceil(steps / 6)), Math.ceil(steps * 1.25)]
}

// A planning range, not a quota. Include per-turn rules, source windows,
// evidence, chapter reviews and up to two targeted repairs per section.
export function updateEstimates(job: Job, outline: Outline) {
  job.estimatedMinutes = estimateMinutes(job, outline)
  const materials = job.materials.filter(includeBook)
  const books = outline.books.length
  const volume = materials.reduce((sum, item) => sum + item.characters, 0)
  const windows = materials.reduce((sum, item) => sum + Math.max(1, Math.ceil(item.characters / 5000)), 0)
  const deep = job.mode === 'deep'
  const sections = deep ? Math.max(outline.sections.length, Math.ceil(windows / 2)) + 2 : outline.sections.length
  const source = deep ? volume : Math.min(volume, books * 12000)
  const calls = deep ? windows + Math.ceil(windows / 2) + books * 3 + sections * 3
    + researchCalls(job, books, windows, outline.sections.length) : books + sections * 2
  const lower = source * 0.5 + calls * 1500
  const upper = source * 2 + (calls + sections * 2 + (deep ? windows : books)) * 10000
  job.estimatedTokens = [Math.ceil(lower / 1000) * 1000, Math.ceil(upper / 1000) * 1000]
  job.tokenEstimateBasis = { sourceCharacters: source, sections, calls, usageBeforeResearch: job.usage }
}
