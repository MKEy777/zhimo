import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { modelSelection } from '../agent/model.js'
import { codexSelection } from '../agent/provider.js'
import { AgentProblem } from '../agent/problem.js'
import { clearPending, hasPending } from '../runtime/index.js'
import { loadResearchSkill, pinnedSkill, pinSkill, type SkillSnapshot } from '../skills.js'
import { decide, editable, materialOf, updateInspection } from './materials.js'
import { updateEstimates, planInput, validatePlan } from './plan.js'
import { codexProfile, ocrIdentity, plannedProfile, profileOf, type Settings } from './model.js'
import { acceptGaps, beginWriting, halt, isActive, pendingPages } from './runner.js'
import { conflict, includeBook, initialWork, type Job, type Store } from './store.js'

export const title = z.string().trim().min(1).max(200)
const key = z.string().min(1).max(160)
const question = z.string().trim().max(3000)
const mode = z.enum(['light', 'deep'])
export const createInput = z.object({
  title: title.optional(), question: question.optional(), mode: mode.optional(), fromGroupId: key.optional(), operationId: z.uuid().optional(),
  selection: modelSelection.optional(), codex: codexSelection.optional(),
})
const envelope = z.object({ revision: z.number().int().nonnegative(), operationId: key.refine(id => !id.startsWith('upload:')) })
export const actionInput = z.discriminatedUnion('action', [
  envelope.extend({ action: z.literal('rename'), title }),
  envelope.extend({ action: z.literal('updateDraft'), title, question, mode, selection: modelSelection.optional(), codex: codexSelection.optional() }),
  envelope.extend({ action: z.enum(['retryResearchBook', 'skipResearchBook']), bookId: key }),
  envelope.extend({ action: z.enum(['remove', 'retryBook']), bookId: key }),
  envelope.extend({ action: z.literal('decide'), bookId: key, issueId: key, decision: z.enum(['ocr', 'keep', 'skip']) }),
  envelope.extend({ action: z.literal('outline'), question, selection: modelSelection.optional(), mode: mode.optional() }),
  envelope.extend({ action: z.literal('revise'), feedback: question, question: question.min(1).optional() }),
  envelope.extend({ action: z.literal('updatePlan'), outlineVersion: key, outline: planInput }),
  envelope.extend({ action: z.literal('confirm'), outlineVersion: key }),
  envelope.extend({ action: z.enum(['pause', 'resume', 'cancel', 'accept', 'retry', 'edit', 'discard']) }),
])
type Action = z.infer<typeof actionInput>

function start(job: Job, command: Extract<Action, { action: 'outline' }>, store: Store, settings: Settings, workspace?: string) {
  editable(job)
  if (job.status !== 'draft' || !job.materials.some(includeBook)) conflict('请先添加可用书稿并处理体检问题。')
  job.question = command.question
  job.mode = command.mode ?? job.mode ?? 'light'
  job.format = job.mode === 'deep' ? 'reader' : 'report'
  const snapshot = loadResearchSkill(job.mode)
  job.skill = snapshot.info
  job.work = initialWork()
  if (job.mode === 'deep') job.work.archiveVersion = 1
  if (job.codex) {
    job.work.workspace = workspace
    job.work.profile = codexProfile(job).hash
    delete job.selection
  } else {
    const { value, hash, details } = profileOf(settings, command.selection ?? job.selection)
    job.selection = value
    job.work.profile = hash
    job.work.profileDetails = details
  }
  job.planRevisions = 0
  job.ocrSummary = { processed: 0, reused: 0 }
  for (const book of job.materials) book.recognized = []
  job.work.sourceFingerprint = store.fingerprint(job)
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
  return snapshot
}

export function changeJob(store: Store, settings: Settings, job: Job, input: Action, workspace?: string) {
  if (job.status === 'published') conflict('读本已经发布，请从书架管理。')
  if (input.action === 'updateDraft') {
    // File inspection, upload and issue decisions may advance the job revision.
    // A draft write still requires the original revision of the current inputs.
    if (input.revision < (job.draftRevision ?? job.revision) || input.revision > job.revision) {
      conflict('另一处已更新草稿，请载入最新草稿。当前修改仍可保留。')
    }
  } else if (job.revision !== input.revision) conflict()
  const priorWork = job.work.taskId
  if (input.action !== 'updateDraft') delete job.error
  let snapshot: SkillSnapshot | undefined
  switch (input.action) {
    case 'rename':
      if (isActive(job)) conflict()
      job.title = input.title
      job.draftRevision = job.revision + 1
      delete job.draftOperation
      break
    case 'updateDraft':
      editable(job)
      job.title = input.title
      job.question = input.question
      job.mode = input.mode
      job.format = input.mode === 'deep' ? 'reader' : 'report'
      job.codex = input.codex
      job.selection = input.codex ? undefined : input.selection
      job.draftRevision = job.revision + 1
      job.draftOperation = input.operationId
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
      snapshot = start(job, input, store, settings, workspace)
      break
    case 'revise':
      if (job.status !== 'needs_confirmation') conflict()
      if ((job.planRevisions ?? 0) >= 2) conflict('本计划已按意见重拟两次，可以直接编辑或确认。')
      if (!input.feedback && (!input.question || input.question === job.outline?.question)) conflict('请填写新主题或修改意见。')
      if (!job.codex) plannedProfile(settings, job)
      job.planRevisions = (job.planRevisions ?? 0) + 1
      if (input.question) job.question = input.question
      job.work.feedback = input.feedback || '围绕新的研究主题重新安排研究要点和分工。'
      job.status = 'preparing'
      job.detail = '正在更新研究计划…'
      break
    case 'updatePlan':
      if (job.status !== 'needs_confirmation' || job.outlineVersion !== input.outlineVersion ||
          store.fingerprint(job) !== job.work.sourceFingerprint) conflict('材料或研究计划已更新，请刷新后重试。')
      validatePlan(job, input.outline)
      job.outline = input.outline
      job.question = input.outline.question
      job.outlineVersion = randomUUID()
      updateEstimates(job, input.outline)
      job.detail = '已保存研究计划，确认后开始。'
      break
    case 'confirm':
      if (job.status !== 'needs_confirmation' || !job.outline || job.outlineVersion !== input.outlineVersion ||
          store.fingerprint(job) !== job.work.sourceFingerprint) conflict('书稿或研究计划已更新，请重新核对。')
      validatePlan(job, job.outline)
      if (job.codex && job.skill) pinnedSkill(store.db, job.id, job.skill)
      if (!job.codex) plannedProfile(settings, job)
      beginWriting(job)
      break
    case 'pause':
      if (!isActive(job)) conflict()
      halt(job, job.work.pending || job.work.researchPending || hasPending(store, job)
        ? '请求已中断，继续时可能重试未完成的步骤并再次消耗额度。' : '')
      break
    case 'resume':
      if (job.status !== 'paused') conflict()
      if (job.failedBooks?.length) conflict('请先选择重试或跳过未完成的书目。')
      delete job.work.pending
      job.status = job.stage === 'inspect' || job.stage === 'ocr' || job.stage === 'outline' ? 'preparing' : 'running'
      job.detail = '正在继续上次的步骤…'
      break
    case 'retryResearchBook':
    case 'skipResearchBook': {
      if (!job.codex || job.mode !== 'deep' || job.status !== 'paused' || !job.failedBooks?.includes(input.bookId)
        || !job.outline?.books.some(book => book.bookId === input.bookId) || hasPending(store, job)) conflict()
      if (input.action === 'skipResearchBook') {
        const skipped = [...(job.skippedBooks ?? []), input.bookId]
        if (skipped.length >= job.outline.books.length) conflict('请至少保留一本有原文依据的主读书。')
        job.skippedBooks = skipped
      }
      delete job.failedBooks
      job.stage = 'evidence'
      job.status = 'running'
      job.detail = '正在接续逐书研究…'
      break
    }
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
      job.draftRevision = job.revision + 1
      delete job.draftOperation
      delete job.review
      delete job.outlineVersion
      delete job.estimatedMinutes
      delete job.estimatedTokens
      delete job.tokenEstimateBasis
      delete job.failedBooks
      delete job.skippedBooks
      delete job.outline
      delete job.ocrSummary
      delete job.planRevisions
      delete job.skill
      delete job.gaps
      delete job.incomplete
      for (const book of job.materials) book.recognized = []
      updateInspection(job)
      break
    case 'discard':
      if (isActive(job) && job.stage !== 'inspect') conflict('请先停止正在执行的任务。')
      store.db.prepare('DELETE FROM commission WHERE id=?').run(job.id)
      return
    default:
      throw new AgentProblem(422, '无法执行此操作。')
  }
  store.save(job, () => {
    if (snapshot) pinSkill(store.db, job.id, snapshot)
    if (input.action === 'resume') clearPending(store, job)
    if (input.action === 'retryResearchBook') clearPending(store, job, input.bookId)
    if (input.action === 'cancel' || input.action === 'edit') {
      store.db.prepare('DELETE FROM research_reply WHERE job=? AND work=?').run(job.id, priorWork)
    }
    store.recordAction(job.id, input.operationId)
    if (input.action === 'remove') {
      store.db.prepare('DELETE FROM manuscript WHERE job=? AND id=?').run(job.id, input.bookId)
    }
  })
}
