import { z } from 'zod'
import type { BookCoverage } from '../../shared/research.js'
import type { Book, Citation } from '../../shared/types.js'
import { budget, complete, InvalidReply, value } from '../composition/schema.js'
import { UnitExhausted } from './contract.js'
import type { BookPack, ResearchRun } from './contract.js'
import type { Findings } from './evidence.js'

export const noteTitles = ['这本书要回答什么问题', '核心命题与前提', '论证如何推进', '关键概念', '作者自己承认的限制', '阅读时容易误读的地方']

type Thread = { id: string; text: string; refs: string[] }
const strings = (length: number, count: number) => z.preprocess(
  item => typeof item === 'string' ? (item.trim() ? [item] : []) : item ?? [],
  z.array(value.max(length)).max(count))
const threadResult = z.object({ summary: value.max(480), refs: strings(80, 12) })
const step = z.union([
  value.max(230).transform(text => ({ text, refs: [] as string[] })),
  z.object({ step: value.max(230), refs: strings(80, 12) }).transform(item => ({ text: item.step, refs: item.refs })),
  z.object({ text: value.max(230), refs: strings(80, 12) }),
])
const bookResult = z.object({
  thesis: value.max(240), overview: value.max(650), argumentSpine: z.array(step).min(1).max(9),
  openQuestions: strings(200, 5),
  notes: z.array(z.object({ text: value.max(350), refs: strings(80, 8) })).length(6),
})
const mergePrompt = `把这批读记合写为一段约150字的归纳。给出各部分之间的联系、相异处和论证或叙事如何推进。保存边界条件、重要反例与说话者，附属导读不能代替原著立场。整批只返回一个 {"summary":"综合归纳","refs":["r1"]} 对象，不能分项列出多个摘要。refs 选用输入中支持归纳的短编号，至多12个。`
const finishPrompt = `从本书分段研读汇总与已定位的材料写单书导读。先交代全书自身的问题、各部分的不同关切和推进关系。多卷交代衔接。防止把局部例子或编者关心的问题当作全书宗旨。不要补写未读到的内容、作者立场或限制。只写所给材料支持的内容，不能验证的说明待核。区分原著、被引者与编者、译者、人物、叙述者，原著术语保留原形。
输出 {thesis,overview,argumentSpine:["第一步","下一步"],openQuestions:["未决问题"],notes:[{text,refs:["r1"]}]}。thesis 简洁，overview 交代问题、主张和推进路径，argumentSpine 用字符串数组列出有前后联系的论证或叙事步骤，openQuestions 留原著未解的问题。notes 严格六项，顺序是：${noteTitles.join('、')}。每项写约 50–100 字，refs 仅引用输入 evidence 的短编号，无可靠依据时只说明缺少依据。`

/** Wait for all started work before propagating an interruption or a service error. */
export async function settledMap<T, R>(items: T[], parallel: number, execute: (item: T, index: number) => Promise<R>) {
  const results: R[] = []
  let next = 0
  let stopped = false
  let failure: unknown
  const worker = async () => {
    while (!stopped && next < items.length) {
      const index = next++
      try {
        results[index] = await execute(items[index], index)
      } catch (error) {
        if (!stopped) failure = error
        stopped = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker))
  if (stopped) throw failure
  return results
}

function brief(thread: Thread, limit: number) {
  return thread.text.length <= limit ? thread.text : thread.text.slice(0, limit - 1) + '…'
}

function evidenceFor(threads: Thread[], count: number) {
  const refs = new Set<string>()
  // Round-robin so early chapters cannot take all the reference slots.
  const width = Math.max(0, ...threads.map(thread => thread.refs.length))
  for (let i = 0; i < width; i++) for (const thread of threads) {
    if (thread.refs[i]) refs.add(thread.refs[i])
    if (refs.size >= count) return [...refs]
  }
  return [...refs]
}

function numbered(refs: string[]) {
  return new Map(refs.map((id, i) => [`r${i + 1}`, id]))
}

function resolve(refs: string[], ids: Map<string, string>) {
  if (refs.some(ref => !ids.has(ref))) throw new InvalidReply('归纳引用了未提供的证据编号。')
  return [...new Set(refs.map(ref => ids.get(ref)!))]
}

function fallback(threads: Thread[], id: string, refs: string[]): Thread {
  return { id, text: threads.map(thread => brief(thread, Math.floor(460 / threads.length))).join(' / '), refs }
}

async function reduce(run: ResearchRun, book: Book, parentId: string, suffix: string, input: Thread[],
  gap: (message: string) => void): Promise<Thread | undefined> {
  let threads = input
  const contextSize = budget(run.ctx)
  const width = Math.min(8, Math.max(2, Math.floor((contextSize - 1250) / 510)))
  const excerptSize = Math.min(480, Math.max(100, Math.floor((contextSize - 1250) / width) - 55))
  for (let level = 0; threads.length > 1; level++) {
    const batches: Thread[][] = []
    for (let i = 0; i < threads.length; i += width) batches.push(threads.slice(i, i + width))
    threads = await settledMap(batches, 3, async (batch, i) => {
      if (batch.length === 1) return batch[0]
      const id = `read-merge-${book.id}-${suffix}-${level}-${i}`
      const refs = evidenceFor(batch, 12)
      const aliases = numbered(refs)
      const rows = batch.map(thread => ({ text: brief(thread, excerptSize),
        refs: [...aliases].filter(([, ref]) => thread.refs.includes(ref)).map(([alias]) => alias) }))
      try {
        return await run.unit({ id, role: 'synthesizer', stage: 'evidence', parentId, bookId: book.id,
          label: `归纳研读记录 ${level + 1}.${i + 1}`, dependsOn: batch.map(thread => thread.id) }, async (ctx, attempt) => {
          const result = await complete(ctx, mergePrompt + (attempt > 1 ? '\n只输出简短 JSON，保持每组的推进与出处。' : ''),
            { rows }, threadResult)
          if (!result) throw new InvalidReply('分层归纳格式不完整。')
          const retained = resolve(result.refs, aliases)
          return { id, text: result.summary, refs: [...new Set([...retained, ...refs])].slice(0, 12) }
        })
      } catch (error) {
        run.signal.throwIfAborted()
        if (!(error instanceof UnitExhausted)) throw error
        gap(`《${book.title}》第 ${level + 1} 层第 ${i + 1} 组归纳未完成，保留分段读记和已核验命题。`)
        return fallback(batch, id, refs)
      }
    })
  }
  return threads[0]
}

export interface SourceFindings { title: string; auxiliary: boolean; leaves: Findings[] }
type BookNarrative = Pick<BookPack, 'thesis' | 'overview' | 'argumentSpine' | 'openQuestions' | 'notes'>

export async function synthesize(run: ResearchRun, book: Book, parentId: string,
  sources: SourceFindings[], citations: Citation[], coverage: BookCoverage, gap: (message: string) => void): Promise<BookNarrative> {
  const volumes = (await settledMap(sources, 3, async (source, i) => {
    const threads = source.leaves.map(leaf => ({ id: leaf.id, refs: leaf.citations.map(citation => citation.id),
      text: `${leaf.summary}${leaf.claims.length ? ' ' + leaf.claims.map(claim => claim.proposition).join(' / ') : ''}` }))
    const thread = await reduce(run, book, parentId, `source-${i}`, threads, gap)
    if (!thread) return
    return { ...thread, text: `${source.auxiliary ? '附属材料' : '主稿'}《${source.title}》 ${thread.text}` }
  })).filter(thread => thread !== undefined)
  const root = await reduce(run, book, parentId, 'book', volumes, gap)
  const first = sources.flatMap(source => source.leaves.flatMap(leaf => leaf.claims)).find(claim => claim.core)
    ?? sources.flatMap(source => source.leaves.flatMap(leaf => leaf.claims))[0]
  const refs = [...new Set([...(root?.refs ?? []), ...evidenceFor(volumes, 10)])].slice(0, 12)
  const aliases = numbered(refs)
  const indexed = new Map(citations.map(citation => [citation.id, citation]))
  const excerpts = [...aliases].map(([ref, id]) => ({ ref, quote: indexed.get(id)?.quote, label: indexed.get(id)?.label.slice(0, 130) }))
  const id = `read-guide-${book.id}`
  try {
    return await run.unit({ id, stage: 'evidence', parentId, role: 'synthesizer', bookId: book.id,
      label: `整合《${book.title}》的六段导读`, dependsOn: root ? [root.id] : undefined }, async (ctx, attempt) => {
      const input = { title: book.title, scope: coverage.scope,
        partial: coverage.gaps.length > 0, spine: root?.text, evidence: excerpts }
      const spare = budget(ctx) - finishPrompt.length - 420
      while (input.evidence.length > 1 && JSON.stringify(input).length > spare) input.evidence.pop()
      const offered = new Map([...aliases].filter(([ref]) => input.evidence.some(row => row.ref === ref)))
      const result = await complete(ctx, finishPrompt + (attempt > 1 ? '\n每条短一些，确保完整闭合六段 JSON。' : ''), input, bookResult)
      if (!result) throw new InvalidReply('单书导读未完整返回六段内容。')
      const argumentSpine = result.argumentSpine.map(step => {
        resolve(step.refs, offered)
        return step.text
      })
      return { thesis: result.thesis, overview: result.overview, argumentSpine,
        openQuestions: result.openQuestions, notes: result.notes.map((note, i) => ({ title: noteTitles[i], text: note.text,
          citations: resolve(note.refs, offered) })) }
    })
  } catch (error) {
    run.signal.throwIfAborted()
    if (!(error instanceof UnitExhausted)) throw error
    gap('单书导读未能生成，保留已核验命题和分卷归纳。')
    const unknown = '现有读记尚未归纳这一项，需回到原文核对。'
    const texts = [unknown, first.proposition, first.argument, unknown, first.counter ?? unknown, unknown]
    return { thesis: first.proposition, overview: root?.text ?? first.proposition,
      argumentSpine: volumes.map(thread => thread.text), openQuestions: [],
      notes: noteTitles.map((title, i) => ({ title, text: texts[i], citations: texts[i] === unknown ? [] : first.citations })) }
  }
}
