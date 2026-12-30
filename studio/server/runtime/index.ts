import { randomUUID } from 'node:crypto'
import type { CompositionContext } from '../../shared/commission.js'
import type { ResearchActivity, ResearchCoverage } from '../../shared/research.js'
import { AgentProblem } from '../agent/problem.js'
import { codexProfile, generate, profileOf } from '../commission/model.js'
import { codexCompletion } from './codex.js'
import { conflict, digest } from '../commission/store.js'
import { InvalidReply } from '../composition/schema.js'
import { UnitExhausted, type ResearchRun, type RuntimeOptions, type UnitSpec } from '../research/contract.js'
import { replyReplay } from './replay.js'
import { remainingRepairs, requestAdmission, requestControl, RequestUnconfirmed } from './requests.js'
import { activeJob, activity, beginRequest, discardReplies, ensureActive, jobScope, latestJob, markUnknown,
  pendingFor, pendingMessage, progress, readReplies, readUnit,
  recoveryUnits, terminalJob, writeCoverage, writeUnit, type InvalidKind, type SavedReply, type UnitRecord } from './state.js'

export { clearPending, getCoverage, hasPending, initRuntime, listActivity, listTasks, taskSummary } from './state.js'
export type { RuntimeOptions } from '../research/contract.js'

const invalidLimit = 4
const toolRoundLimit = 8
const deepToolRoundLimit = 2

function stableInput(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

function invalidKind(error: InvalidReply): InvalidKind {
  if (error.message === '转述命题缺少说话者。') return 'speaker'
  if (/截断|超出|过长|truncat|length|too long/i.test(error.message)) return 'length'
  if (/引文|出处|原文|位置|归属|citation|evidence|source/i.test(error.message)) return 'evidence'
  return 'shape'
}

function adjustment(invalid: InvalidKind[]) {
  const issue = invalid.at(-1)
  if (!issue) return ''
  const instructions: Record<InvalidKind, string> = {
    length: '上一答复不完整。压缩表述，减少非必需条目，优先完成必填内容。',
    evidence: '上一答复含无法验证的引文或位置。逐项对照提供的原文和标识，只保留有依据的结果。',
    speaker: '上一答复漏了转述者。逐条在 voice 为 reported 的命题中，用 speaker 字段写清原话是谁说的、由谁转述。说话者不明时保留疑问。',
    shape: '上一答复未通过校验。逐一对照输出结构和字段约束，只输出任务要求的内容。',
  }
  const next = [
    '先检查必填字段和条目数量。',
    '逐项核对原文标识和字段取值，再提交完整结果。',
    '采用最简合规结构，删除可选内容，提交前核对格式与出处。',
  ]
  return `\n${instructions[issue]}${next[invalid.length - 1]}`
}

export function createResearchRun(options: RuntimeOptions): ResearchRun {
  const { job, store, signal, ctx, settings, notify } = options
  const work = job.work.taskId
  const admission = requestAdmission(options)
  const reopen = recoveryUnits(store, job, false)
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<unknown> }>()

  function selected() {
    const model = job.codex ? { ...codexProfile(job), value: undefined } : profileOf(settings, job.selection)
    if (job.work.taskId !== work || model.hash !== job.work.profile) {
      conflict('本次委托的模型配置已变更，请恢复原配置或重新委托。')
    }
    return model
  }

  function current(record: UnitRecord) {
    ensureActive(store, job, signal)
    if (job.work.taskId !== work || record.scope !== jobScope(job, record.task.stage === 'outline')) conflict()
  }

  function recordTask(record: UnitRecord, kind: ResearchActivity['kind'], message: string, settled = false) {
    const next = { ...job, ...progress(store, job, record) }
    store.save(next, () => {
      writeUnit(store, job, record)
      if (settled) discardReplies(store, job, record.task.id)
      activity(store, job, record.task.id, kind, message)
    })
    Object.assign(job, next)
    notify()
  }

  function recordFailure(record: UnitRecord, error: unknown) {
    const latest = latestJob(store, job)
    if (job.work.taskId !== work || !latest || latest.work.taskId !== work || terminalJob(latest)) return
    const unknown = Boolean(pendingFor(store, latest, record.task.id))
    if (latest !== job || !activeJob(latest)) {
      if (latest.status !== 'paused') return
      const saved = readUnit(store, latest, record.task.id)
      if (saved?.fingerprint !== record.fingerprint || saved.task.status !== 'running') return
      saved.task.status = latest.status
      if (unknown) saved.task.error = pendingMessage
      store.save(latest, () => {
        writeUnit(store, latest, saved)
        activity(store, latest, record.task.id, 'pause', '委托已暂停。')
      })
      notify()
      return
    }
    if (unknown || signal.aborted || error instanceof RequestUnconfirmed) {
      record.task.status = 'paused'
      record.task.error = unknown || error instanceof RequestUnconfirmed ? pendingMessage : '任务已中断，可以继续。'
      recordTask(record, 'pause', record.task.error)
    } else if (error instanceof UnitExhausted) {
      record.task.status = 'skipped'
      record.task.error = '已达到本工作单元的重试或修订上限。'
      recordTask(record, 'gap', record.task.error, true)
    } else {
      record.task.status = 'failed'
      record.task.error = '步骤未完成，可在恢复后重试。'
      recordTask(record, 'pause', record.task.error)
    }
  }

  async function run<T>(record: UnitRecord, execute: (context: CompositionContext, attempt: number) => Promise<T>,
    toolRounds: number, matchingRecord: boolean): Promise<T> {
    current(record)
    selected()
    if (pendingFor(store, job, record.task.id)) throw new RequestUnconfirmed()
    if (!reopen.delete(record.task.id) && record.output !== undefined && record.task.status === 'completed') return JSON.parse(record.output) as T
    delete record.output
    let replies = readReplies(store, job, record.task.id)
    const section = record.task.role === 'repairer' ? record.task.sectionId : undefined
    const method = options.instructions(record.task.role)
    function refuseReplay(from?: SavedReply): never {
      current(record)
      // A confirmed final response may be reused even after both credits
      // were spent. If it cannot be reused, the limit rules out a new send,
      // so do not freeze this commission for a retry that cannot happen.
      if (remainingRepairs(options, section) <= 0) throw new UnitExhausted('本节修订已达到两次模型请求上限。')
      admission.freeze()
      const id = randomUUID()
      store.save(job, () => {
        beginRequest(store, job, record.task.id, id)
        markUnknown(store, job, record.task.id, id)
        discardReplies(store, job, record.task.id, from)
      })
      notify()
      throw new RequestUnconfirmed()
    }
    try {
      if (!matchingRecord && replies.length) refuseReplay()
      while (true) {
        current(record)
        if (record.invalid.length >= invalidLimit) throw new UnitExhausted('模型回复多次未通过校验。')
        if (!replies.length) {
          if (remainingRepairs(options, section) <= 0) throw new UnitExhausted('本节修订已达到两次模型请求上限。')
          record.task.attempts++
        }
        record.task.status = 'running'
        delete record.task.error
        const retrying = Boolean(replies.length || record.invalid.length)
        recordTask(record, retrying ? 'retry' : 'start', replies.length ? '正在接续已收到的模型回复。' :
          retrying ? '正在调整答复策略并重试本步骤。' : '开始执行本步骤。')

        const replay = replyReplay(replies, refuseReplay)
        let calls = 0
        const { model, value } = selected()
        const guide = method + adjustment(record.invalid)
        const maxTokens = model.maxTokens
        const wireLimit = Math.floor((model.contextWindow - maxTokens) * 0.8)
        const overhead = options.codex ? options.codex.instructions.length + 256 : 128
        const maxInputChars = Math.max(1, Math.min(ctx.maxInputChars > 0 ? ctx.maxInputChars : 24_000, wireLimit - 512) - guide.length - overhead)
        let rounds = Math.min(toolRounds, record.task.stage === 'outline' ? 1 :
          job.mode === 'deep' ? deepToolRoundLimit : toolRoundLimit)
        let completing: Promise<string> | undefined
        let executing = true
        const context: CompositionContext = { ...ctx, maxTokens, maxInputChars,
          complete(system, prompt, _researchBookId, tools) {
            if (!executing || completing) throw new AgentProblem(409, '请在当前工作单元内逐次请求模型。')
            const completion = (async () => {
              current(record)
              const call = ++calls
              const priorTurns = replay.turns(call)
              if (priorTurns === undefined) admission.check()
              if (system.length + prompt.length > maxInputChars) throw new AgentProblem(422, '本次成书输入超出模型上下文预算。')
              if (job.codex) {
                const turns = priorTurns ?? rounds
                rounds = 0
                return codexCompletion(options, record, admission, {
                  call, turns, replay, system: guide + '\n' + system, prompt, tools,
                })
              }
              if (!value) conflict('请核对本次委托的模型。')
              const connection = await settings.active(signal, value)
              const checkProfile = () => { current(record); selected() }
              checkProfile()
              const turns = priorTurns ?? Math.max(0, Math.min(rounds, remainingRepairs(options, section) - 1))
              const beforeFollowUp = () => {
                checkProfile()
                rounds--
              }
              const requests = requestControl(options, record, connection, admission, checkProfile, wireLimit, { replay, call, turns })
              try {
                return await generate({ ...connection, model: { ...connection.model, maxTokens } }, value, options.directory,
                  guide ? guide + '\n' + system : system, prompt, signal, () => {},
                  tools?.length ? { tools, turns, beforeFollowUp } : undefined, requests.control)
              } finally {
                requests.finish()
              }
            })()
            completing = completion
            const finished = () => { completing = undefined }
            void completion.then(finished, finished)
            return completion
          },
        }
        try {
          let result: T
          let returned = false
          try {
            result = await execute(context, record.task.attempts)
            returned = true
          } finally {
            executing = false
            if (completing) {
              if (returned) await completing
              else await Promise.allSettled([completing])
            }
          }
          current(record)
          selected()
          if (pendingFor(store, job, record.task.id)) throw new RequestUnconfirmed()
          replay.finish()
          const output = JSON.stringify(result)
          if (output === undefined) throw new TypeError('工作单元的结果必须可以保存为 JSON。')
          record.output = output
          record.task.status = 'completed'
          recordTask(record, 'complete', '本步骤的结果已保存。', true)
          return JSON.parse(output) as T
        } catch (error) {
          if (!(error instanceof InvalidReply) || signal.aborted || pendingFor(store, job, record.task.id)) throw error
          current(record)
          replay.finish()
          record.invalid.push(invalidKind(error))
          // Persist the invalid response before preparing another call so a
          // restart cannot reset the automatic retry allowance.
          recordTask(record, 'retry', '模型答复未通过校验。', true)
          replies = []
        }
      }
    } catch (error) {
      recordFailure(record, error)
      throw error
    }
  }

  return {
    ctx, signal,
    async unit<T>(spec: UnitSpec, execute: (context: CompositionContext, attempt: number) => Promise<T>): Promise<T> {
      ensureActive(store, job, signal)
      selected()
      const { input, toolRounds = toolRoundLimit, ...task } = spec
      if (!Number.isSafeInteger(toolRounds) || toolRounds < 0) throw new TypeError('工具跟进轮数必须是非负整数。')
      if (task.role === 'repairer' && !task.sectionId) throw new TypeError('修订任务需要稳定的章节标识。')
      if (!task.id || task.parentId === task.id || task.dependsOn?.includes(task.id)) throw new TypeError('工作单元标识或依赖无效。')
      if (task.stage !== 'outline' && (job.status !== 'running' || !job.outlineVersion)) conflict('请先确认研究计划。')
      const scope = jobScope(job, task.stage === 'outline')
      const dependencies = task.dependsOn?.map(id => {
        const dependency = readUnit(store, job, id)
        return [id, dependency?.fingerprint, dependency?.output === undefined ? undefined : digest(dependency.output)]
      })
      const fingerprint = digest([scope, ctx.question, task.role, task.stage, task.parentId, task.bookId, task.sectionId,
        dependencies, stableInput(input)])
      const running = inFlight.get(task.id)
      if (running) {
        if (running.fingerprint !== fingerprint) conflict('并行工作单元的输入不一致。')
        return running.promise as Promise<T>
      }
      const previous = readUnit(store, job, task.id)
      const record: UnitRecord = previous?.fingerprint === fingerprint ? previous : {
        scope, fingerprint, task: { ...task, status: 'queued', usage: 0, attempts: 0 }, invalid: [],
      }
      const promise = Promise.resolve().then(() => run(record, execute, toolRounds, record === previous))
      inFlight.set(task.id, { fingerprint, promise })
      try { return await promise }
      finally { inFlight.delete(task.id) }
    },
    coverage(value: ResearchCoverage) {
      ensureActive(store, job, signal)
      selected()
      store.save(job, () => writeCoverage(store, job, value))
      notify()
    },
  }
}
