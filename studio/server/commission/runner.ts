import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { selectedOcrPages, type CompositionContext, type Material } from '../../shared/commission.js'
import type { registerReader } from '../reader.js'
import { AgentProblem } from '../agent/problem.js'
import { validateReferences } from '../library/index.js'
import { ocrBlocks, renderPage } from '../ingest/index.js'
import * as writer from '../composition/index.js'
import { bookPath, inspect, updateInspection } from './materials.js'
import { generate, ocrIdentity, profileOf, transcribe, type Settings } from './model.js'
import { conflict, includeBook, type Job, type Store } from './store.js'
import { EvidenceIndex } from './search.js'

export function pendingPages(job: Job) {
  return job.materials.filter(includeBook).flatMap(book => {
    const pages = selectedOcrPages(book)
    for (const done of book.recognized) pages.delete(done)
    return Array.from(pages, page => ({ book, page }))
  })
}

function progress(job: Job) {
  const outline = job.outline!
  job.total = outline.books.length + outline.sections.length * 2 + 1
  job.completed = job.work.evidence.length + job.work.sections.length * 2 + Number(Boolean(job.work.current))
}

export function beginWriting(job: Job) {
  job.status = 'running'
  job.stage = 'evidence'
  job.detail = '研究员正在按计划查阅各部原著…'
  progress(job)
}

function nextSection(job: Job, draft: writer.SectionDraft) {
  job.work.sections.push(draft)
  job.work.attempts = 0
  delete job.work.toolTurns
  delete job.work.retrying
  delete job.work.current
  delete job.work.manual
  delete job.review
  job.work.gaps = []
  job.status = 'running'
  if (job.work.sections.length === job.outline!.sections.length) {
    job.stage = 'publish'
    job.detail = '正在汇总报告并核对全部出处…'
  } else {
    job.stage = 'write'
    job.detail = '正在撰写第 ' + (job.work.sections.length + 1) + ' 节…'
  }
  progress(job)
}

// Only pre-upgrade jobs already awaiting a user's manual retry use this screen.
function returnToLegacyReview(job: Job) {
  const { current, gaps, attempts, sections } = job.work
  const { paragraphs } = writer.redact(current!, gaps)
  job.status = 'needs_review'
  job.detail = `手动修补后仍有 ${gaps.length} 条意见待核验。`
  const clues = gaps.map(gap => gap.replace(/^\[([\w-]+):\w+\] /, (_, id: string) => {
    const position = current!.paragraphs.findIndex(row => row.id === id)
    return position >= 0 ? '第 ' + (position + 1) + ' 段，' : ''
  }))
  job.review = { section: sections.length, paragraphs, gaps: [...new Set(clues)], autoRepairs: attempts }
  delete job.work.manual
}

export function acceptGaps(job: Job) {
  nextSection(job, writer.redact(job.work.current!, job.work.gaps).draft)
}

function problemText(error: unknown) {
  if (error instanceof AgentProblem) return error.message
  if (error instanceof Error && /[\u4e00-\u9fff]/u.test(error.message) &&
    !/[\\/{}\[\]]/.test(error.message) && error.message.length < 200) return error.message
  return '未能完成当前步骤，请检查材料或模型输出后重试。'
}

export function halt(job: Job, error: string) {
  job.error = error
  delete job.work.pending
  delete job.work.researchPending
  if (job.work.manual && job.work.gaps.length) {
    returnToLegacyReview(job)
    return
  }
  job.status = 'paused'
  job.detail = '已保留完成的步骤。'
}

export function isActive(job: Job) {
  return job.status === 'running' || job.status === 'preparing'
}

// UI actions and workers use the same optimistic revision. A stale result can
// never commit over a cancellation, a replaced input or a later decision.
export class Runner {
  private active?: { id: string; controller: AbortController }
  private draining?: Promise<void>
  private closing = false

  constructor(private store: Store, private settings: Settings, private directory: string,
    private reader: ReturnType<typeof registerReader>, private notify: () => void) {}

  recover() {
    for (const job of this.store.list()) {
      const { current, gaps } = job.work
      if (job.status === 'published' || !current || !('concepts' in current)) continue
      const migrated = writer.reportDraft(current, gaps)
      job.work.current = migrated.draft
      job.work.gaps = migrated.gaps
      job.format = 'report'
      if (job.review) {
        job.review.gaps = job.review.gaps.filter(clue => !/词卡|概念关系/.test(clue))
        if (!migrated.gaps.length) delete job.review
      }
      if (job.status === 'needs_review' && !migrated.gaps.length) {
        job.status = 'paused'
        job.work.attempts = 0
        job.detail = '已改为研究报告格式，继续时将重新核验本节。'
      }
      this.store.save(job)
    }
    for (const job of this.store.list().filter(isActive)) {
      if (job.work.pending || Object.keys(job.work.researchPending ?? {}).length) {
        halt(job, '上次请求已发出，但结果尚未确认。请决定是否重试。')
        this.store.save(job)
      }
    }
    this.wake()
  }

  wake() {
    if (this.closing || this.draining) return
    this.draining = this.drain().finally(() => {
      this.draining = undefined
      if (!this.closing && this.store.list().some(isActive)) this.wake()
    })
  }

  interrupt(id: string) {
    if (this.active?.id === id) this.active.controller.abort()
  }

  async stop() {
    this.closing = true
    this.active?.controller.abort()
    await this.draining
  }

  private async drain() {
    while (!this.closing) {
      const pending = this.store.list().filter(isActive).reverse()
      const job = pending.find(item => item.stage === 'inspect') ?? pending[0]
      if (!job) return
      const controller = new AbortController()
      this.active = { id: job.id, controller }
      try {
        await this.step(job, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) continue
        const latest = this.store.list().find(other => other.id === job.id)
        if (!latest || !isActive(latest)) continue
        if (job.stage === 'inspect') {
          const current = job.materials.find(book => book.status === 'inspecting')
          const target = latest.materials.find(book => book.id === current?.id && book.status === 'inspecting')
          if (!target) continue
          target.status = 'error'
          target.issues = [{ id: randomUUID(), kind: 'invalid', message: problemText(error) }]
          updateInspection(latest)
        } else {
          if (latest.revision !== job.revision) continue
          latest.usage = job.usage
          if (error instanceof writer.InvalidReply && !latest.work.retrying &&
              ['outline', 'evidence', 'write'].includes(latest.stage)) {
            // Only a completed but unusable reply can be repeated automatically.
            // Successful researchers already have durable per-book checkpoints.
            delete latest.work.pending
            delete latest.work.researchPending
            latest.work.retrying = true
            latest.detail = '正在重新整理本步结果…'
          } else halt(latest, problemText(error))
        }
        this.store.save(latest)
      } finally {
        this.active = undefined
        this.notify()
      }
    }
  }

  private async recognize(job: Job, book: Material, page: number, signal: AbortSignal) {
    const { work } = job
    if (work.ocrProfile !== ocrIdentity(this.settings)) conflict('OCR 配置已改变，请返回材料重新委托。')
    const key = this.store.pageKey(job, book.id, page)
    let blocks = this.store.cached(job, key)
    if (!blocks) {
      const image = await renderPage(bookPath(this.directory, job, book.id), page, signal)
      const active = await this.settings.activeOcr(signal)
      if (work.ocrProfile !== ocrIdentity(this.settings)) conflict('OCR 配置已改变，请重新委托。')
      this.beforeRequest(job, signal)
      const text = await transcribe(active, image, signal, tokens => { job.usage += tokens || 0 })
      blocks = ocrBlocks(text, page)
      if (!blocks.length) throw new AgentProblem(422, '识别结果为空，请检查原页或跳过该页。')
    }
    signal.throwIfAborted()
    book.recognized.push(page)
    job.completed++
    job.detail = `《${book.title}》第 ${page} 页已识别。`
    this.store.record(job, { stage: 'ocr', bookId: book.id }, { page, blocks }, () => this.store.putPage(job, key, blocks))
  }

  private beforeRequest(job: Job, signal: AbortSignal) {
    signal.throwIfAborted()
    if (job.work.pending) conflict('此步骤已有请求。')
    job.work.pending = randomUUID()
    if (job.work.gaps.length) {
      if (!job.work.manual) {
        if (job.work.attempts >= 2) conflict('自动修补已达上限。')
        job.work.attempts++
      }
      job.detail = job.work.manual ? '正在按你的要求修补此处…' : `正在对照原著修订第 ${job.work.sections.length + 1} 节…`
    }
    this.store.save(job)
    this.notify()
  }

  private context(job: Job, signal: AbortSignal): CompositionContext {
    const { value, model, hash } = profileOf(this.settings, job.selection)
    if (hash !== job.work.profile) conflict('本次委托的模型配置已更改，请恢复原配置或重新委托。')
    const materials = job.materials.filter(includeBook)
    const sources = materials.map(book => this.store.source(job, book))
    const indexes = new Map(sources.map(source => [source.id,
      new EvidenceIndex(join(this.directory, 'materials', job.id, 'index'), source)]))
    if (sources.some(source => !source.blocks.length)) conflict('存在没有可用正文的书稿，请更换或跳过。')
    return {
      id: job.id, question: job.question, books: materials.map(({ id, title, author }) => ({ id, title, author })), sources,
      maxInputChars: Math.floor((model.contextWindow - model.maxTokens - 512) * 0.8), maxTokens: model.maxTokens,
      search: async (bookId, query, limit) => {
        const index = indexes.get(bookId)
        if (!index) conflict('找不到大纲对应的书稿。')
        return index.search(query, limit, signal)
      },
      complete: async (system, prompt, researchBookId, tools) => {
        const active = await this.settings.active(signal, value)
        if (profileOf(this.settings, value).hash !== hash) conflict('模型配置已变更。')
        if (researchBookId) {
          // Researchers run side by side. Each one owns a separate pending marker
          // so a restart can tell which book's request was never confirmed.
          signal.throwIfAborted()
          job.work.researchPending = { ...job.work.researchPending, [researchBookId]: randomUUID() }
          this.store.save(job)
          this.notify()
        } else this.beforeRequest(job, signal)
        return generate(active, value, this.directory, system, prompt, signal, tokens => { job.usage += tokens || 0 }, tools && {
          tools, turns: job.work.manual ? 0 : 2 - (job.work.toolTurns ?? 0),
          beforeFollowUp: () => {
            signal.throwIfAborted()
            if (profileOf(this.settings, value).hash !== hash) conflict('模型配置已变更。')
            job.work.toolTurns = (job.work.toolTurns ?? 0) + 1
            job.work.pending = randomUUID()
            job.detail = '正在对照查到的原文核对论证…'
            this.store.save(job)
            this.notify()
          },
        })
      },
    }
  }

  private async step(job: Job, interrupted: AbortSignal) {
    const { work } = job
    const signal = AbortSignal.any([interrupted, AbortSignal.timeout(180_000)])
    if (job.stage === 'inspect') {
      const book = job.materials.find(item => item.status === 'inspecting')
      if (book) return inspect(this.store, this.directory, job, book, signal)
      updateInspection(job)
      this.store.save(job)
      return
    }
    if (job.stage === 'ocr') {
      const next = pendingPages(job)[0]
      if (next) return this.recognize(job, next.book, next.page, signal)
      job.stage = 'outline'
      job.detail = '正在整理书目与问题，拟定研究计划…'
      this.store.save(job)
      return
    }
    const ctx = this.context(job, signal)
    if (job.stage === 'outline') {
      const outline = await writer.propose(ctx, job.outline, work.feedback)
      signal.throwIfAborted()
      job.outline = outline
      job.outlineVersion = randomUUID()
      job.status = 'needs_confirmation'
      job.detail = '请确认研究主题和要点。开始后可关闭窗口，报告会在后台生成。'
      const calls = ctx.books.length + outline.sections.length * 2
      job.estimatedMinutes = [Math.max(1, Math.ceil(calls / 6)), Math.ceil(calls * 0.75)]
      delete work.feedback
      delete work.retrying
      this.store.record(job, { stage: 'outline', outlineVersion: job.outlineVersion }, outline)
      return
    }
    const outline = job.outline!
    const outlineVersion = job.outlineVersion!
    if (job.stage === 'evidence') {
      await writer.researchBatch(ctx, outline, work.evidence, evidence => {
        signal.throwIfAborted()
        work.evidence.push(evidence)
        work.pending = work.researchPending?.[evidence.bookId]
        if (work.researchPending) delete work.researchPending[evidence.bookId]
        if (work.evidence.length === ctx.books.length) {
          delete work.retrying
          job.stage = 'write'
          job.detail = '研究员已完成取证，正在撰写第 1 节…'
        } else job.detail = `已完成 ${work.evidence.length} / ${ctx.books.length} 本书的取证…`
        progress(job)
        this.store.record(job, { stage: 'evidence', bookId: evidence.bookId, outlineVersion }, evidence)
      })
      return
    }
    if (work.current && 'concepts' in work.current) {
      const migrated = writer.reportDraft(work.current, work.gaps)
      work.current = migrated.draft
      work.gaps = migrated.gaps
    }
    work.sections = work.sections.map(draft => 'concepts' in draft ? writer.reportDraft(draft, []).draft : draft)
    const index = work.sections.length
    const section = { chapterId: 'light', sectionId: String(index + 1) }
    if (job.stage === 'write') {
      const draft = await writer.compose(ctx, outline, work.evidence, index, work.sections)
      signal.throwIfAborted()
      delete work.retrying
      work.current = draft
      job.stage = 'verify'
      job.detail = `正在核验第 ${index + 1} 节的论证和出处…`
      progress(job)
      this.store.record(job, { stage: 'write', section, autoRepairs: 0, outlineVersion }, draft)
      return
    }
    if (job.stage === 'verify') {
      if (work.gaps.length && !work.manual && work.attempts >= 2) {
        acceptGaps(job)
        this.store.save(job)
        return
      }
      try {
        if (work.gaps.length) {
          work.current = await writer.repair(ctx, outline, work.evidence, index, work.current!, work.gaps)
          if (!work.pending) conflict('本轮没有发出修补请求，请检查模型上下文大小。')
          work.gaps = writer.checkDraft(ctx, outline, work.evidence, index, work.current)
        } else {
          work.gaps = await writer.review(ctx, outline, work.evidence, index, work.current!)
        }
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof writer.InvalidReply) || !work.pending) throw error
        // Invalid edits consume their normal attempt. A malformed review gets
        // one fresh review, never an instruction to rewrite the whole section.
        if (!work.gaps.length) {
          if (!work.retrying) {
            work.retrying = true
            job.detail = '正在重新核验本节…'
            this.store.record(job, { stage: 'verify', section, autoRepairs: work.attempts, outlineVersion }, { invalid: true })
            return
          }
          work.gaps = ['[s:audit] 本节未能完成核验。']
        }
      }
      signal.throwIfAborted()
      const autoRepairs = work.attempts
      const output = { draft: work.current, gaps: work.gaps }
      if (!work.gaps.length) nextSection(job, work.current!)
      else if (work.manual) returnToLegacyReview(job)
      else if (autoRepairs >= 2 || work.gaps.some(gap => gap.startsWith('[s:audit]'))) acceptGaps(job)
      else job.detail = '正在根据原著修订本节…'
      this.store.record(job, { stage: 'verify', section, autoRepairs, outlineVersion }, output)
      return
    }
    const bundle = writer.publish(ctx, outline, work.evidence, work.sections)
    if (bundle.group.id !== job.id || this.reader(job.id)) conflict('读本编号冲突。')
    bundle.group.light = true
    validateReferences(bundle)
    this.store.publish(job, bundle)
    this.reader.install(bundle)
  }
}
