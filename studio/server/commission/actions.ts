import { z } from 'zod'
import { modelSelection } from '../agent/model.js'
import { AgentProblem } from '../agent/problem.js'
import { decide, editable, materialOf, updateInspection } from './materials.js'
import { ocrIdentity, profileOf, type Settings } from './model.js'
import { acceptGaps, beginWriting, halt, isActive, pendingPages } from './runner.js'
import { conflict, includeBook, initialWork, type Job, type Store } from './store.js'

export const title = z.string().trim().min(1).max(200)
const key = z.string().min(1).max(160)
const question = z.string().trim().max(3000)
export const createInput = z.object({ title: title.optional(), question: question.optional() })
const envelope = z.object({ revision: z.number().int().nonnegative(), operationId: key })
export const actionInput = z.discriminatedUnion('action', [
  envelope.extend({ action: z.literal('rename'), title }),
  envelope.extend({ action: z.enum(['remove', 'retryBook']), bookId: key }),
  envelope.extend({ action: z.literal('decide'), bookId: key, issueId: key, decision: z.enum(['ocr', 'keep', 'skip']) }),
  envelope.extend({ action: z.literal('outline'), question, selection: modelSelection.optional() }),
  envelope.extend({ action: z.literal('revise'), feedback: question, question: question.min(1).optional() }),
  envelope.extend({ action: z.literal('confirm'), outlineVersion: key }),
  envelope.extend({ action: z.enum(['pause', 'resume', 'cancel', 'accept', 'retry', 'edit', 'discard']) }),
])
type Action = z.infer<typeof actionInput>

function start(job: Job, command: Extract<Action, { action: 'outline' }>, store: Store, settings: Settings) {
  editable(job)
  if (job.status !== 'draft' || !job.materials.some(includeBook)) conflict('请先添加可用书稿并处理体检问题。')
  const { value, hash } = profileOf(settings, command.selection)
  job.selection = value
  job.question = command.question
  job.work = initialWork()
  job.work.profile = hash
  job.work.sourceFingerprint = store.fingerprint(job)
  for (const book of job.materials) book.recognized = []
  const pages = pendingPages(job)
  if (pages.length) job.work.ocrProfile = ocrIdentity(settings)
  for (const book of job.materials.filter(includeBook)) {
    if (!pages.some(item => item.book === book) && !store.source(job, book).blocks.length) {
      conflict('《' + book.title + '》没有可用正文，请替换或跳过这份书稿。')
    }
  }
  job.status = 'preparing'
  job.stage = pages.length ? 'ocr' : 'outline'
  job.completed = 0
  job.total = pages.length
  job.detail = pages.length ? '正在识别所选页面…' : '正在拟定研究计划…'
}

export function changeJob(store: Store, settings: Settings, job: Job, input: Action) {
  if (job.status === 'published') conflict('读本已经发布，请从书架管理。')
  if (job.revision !== input.revision) conflict()
  delete job.error
  switch (input.action) {
    case 'rename':
      if (isActive(job)) conflict()
      job.title = input.title
      break
    case 'remove':
    case 'retryBook':
    case 'decide': {
      editable(job)
      const book = materialOf(job, input.bookId)
      if (input.action === 'remove') job.materials.splice(job.materials.indexOf(book), 1)
      else if (input.action === 'decide') decide(book, input.issueId, input.decision)
      else {
        book.status = 'inspecting'
        book.issues = []
        book.recognized = []
      }
      updateInspection(job)
      break
    }
    case 'outline':
      start(job, input, store, settings)
      break
    case 'revise':
      if (job.status !== 'needs_confirmation') conflict()
      if (!input.feedback && (!input.question || input.question === job.outline?.question)) conflict('请填写新主题或修改意见。')
      if (input.question) job.question = input.question
      job.work.feedback = input.feedback || '围绕新的研究主题重新安排研究要点和分工。'
      job.status = 'preparing'
      job.detail = '正在更新研究计划…'
      break
    case 'confirm':
      if (job.status !== 'needs_confirmation' || !job.outline || job.outlineVersion !== input.outlineVersion ||
          store.fingerprint(job) !== job.work.sourceFingerprint) conflict('书稿或研究计划已更新，请重新核对。')
      beginWriting(job)
      break
    case 'pause':
      if (!isActive(job)) conflict()
      halt(job, job.work.pending || job.work.researchPending ? '本次请求已中断，继续时将重试未完成的步骤。' : '')
      break
    case 'resume':
      if (job.status !== 'paused') conflict()
      delete job.work.pending
      job.status = job.stage === 'inspect' || job.stage === 'ocr' || job.stage === 'outline' ? 'preparing' : 'running'
      job.detail = '正在继续上次的步骤…'
      break
    case 'cancel':
      if (job.status === 'cancelled') conflict()
      job.status = 'cancelled'
      job.detail = '本次委托已取消。'
      break
    case 'accept':
    case 'retry':
      if (job.status !== 'needs_review' || !job.review) conflict()
      if (input.action === 'accept') acceptGaps(job)
      else {
        job.status = 'running'
        delete job.review
        job.detail = '正在单独修补此处…'
        job.work.manual = true
      }
      break
    case 'edit':
      if (isActive(job)) conflict('请先暂停当前任务。')
      job.work = initialWork()
      delete job.review
      delete job.outlineVersion
      delete job.estimatedMinutes
      delete job.outline
      for (const book of job.materials) book.recognized = []
      updateInspection(job)
      break
    case 'discard':
      if (isActive(job)) conflict('请先停止正在执行的任务。')
      store.db.prepare('DELETE FROM commission WHERE id=?').run(job.id)
      return
    default:
      throw new AgentProblem(422, '无法执行此操作。')
  }
  store.save(job, () => {
    store.recordAction(job.id, input.operationId)
    if (input.action === 'remove') {
      store.db.prepare('DELETE FROM manuscript WHERE job=? AND id=?').run(job.id, input.bookId)
    }
  })
}
