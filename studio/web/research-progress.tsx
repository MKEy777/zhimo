import { useEffect, useState } from 'react'
import type { Commission, CommissionStatus } from '../shared/commission'
import { coverageGaps, type ResearchActivity, type ResearchCoverage, type ResearchRole, type ResearchTask, type ResearchTaskSummary, type TopicLocation } from '../shared/research'
import { researchActivity, researchCoverage, researchTasks } from './commission-api'
import { scopeLabels } from './commission-plan'
import { Trouble } from './ui'

const taskStatus: Record<ResearchTask['status'], string> = {
  queued: '排队中', running: '进行中', completed: '已完成', failed: '失败', skipped: '已跳过',
  paused: '已暂停', cancelled: '已取消',
}
const taskRole: Record<ResearchRole, string> = {
  supervisor: '统筹', researcher: '研读', rereader: '复读', synthesizer: '综合',
  lexicographer: '编写词卡', comparator: '对照论证', planner: '编排', writer: '撰写',
  reviewer: '审校', repairer: '修订', editor: '编辑',
}
const number = (value: number) => value.toLocaleString('zh-CN')

function taskHeading(task: ResearchTask, book: string, parent?: string) {
  const reading = /^(主稿|附稿)《(.+)》 (通读|重切通读|重新分段通读|复读)\s*(.+)$/u.exec(task.label)
  if (reading) {
    const [, kind, title, action, range] = reading
    const span = range.replace(/^原文块 (\d+) \[(\d+), (\d+)\)$/u,
      (_, block, from, to) => `第 ${block} 段（第 ${Number(from) + 1}–${to} 个字符）`)
      .replace(/^原文块 (\d+) \[0 起\] 至 (\d+) \[至 \d+\)$/u, '第 $1–$2 段')
    const books = book && book !== title ? `${book} · ${title}` : title
    return { title: action + span, detail: `${kind} · ${books}` }
  }
  const detail = [taskRole[task.role], book, parent]
    .filter(item => item && !task.label.includes(item) && !(item === parent && book && parent?.includes(book)))
  return { title: task.label, detail: detail.join(' · ') }
}

function groupGaps(gaps?: string[], heading?: string) {
  const grouped = new Map<string, { label: string; entries: string[]; count: number }>()
  for (const gap of new Set(gaps)) {
    const match = /^(《.+》)第 ([0-9、]+) 段有 (\d+) 条候选命题缺少可核实的引文或归属。$/u.exec(gap)
    const key = match ? 'source-' + match[1] : 'gap-' + gap
    const item = grouped.get(key) ?? { label: match?.[1] === `《${heading}》` ? '' : match?.[1] ?? '', entries: [], count: 0 }
    item.count += match ? Number(match[3]) : 1
    item.entries.push(gap)
    grouped.set(key, item)
  }
  return [...grouped].map(([key, { label, entries, count }]) => {
    if (entries.length === 1) return <li key={key}>{entries[0]}</li>
    return <li key={key} className="research-gap-group"><details>
      <summary>{label}有 {number(count)} 条命题待核实</summary>
      <p className="subtle">以下段落的原句或说话者尚未核准。</p>
      <ul>{entries.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })).map(gap =>
        <li key={gap}>{gap.replace(/^《.+》第 (.+) 段有 (\d+) 条候选命题.+$/u, '第 $1 段 · $2 条')}</li>)}</ul>
    </details></li>
  })
}

export function ResearchTopics({ topics, jump }: { topics?: TopicLocation[]
  jump?: (target: { chapterId: string; blockId: string }) => void }) {
  if (!topics?.length) return null
  return <details className="research-topics">
    <summary>{jump ? '按研究要点查看正文' : '研究要点与对应小节'}</summary>
    <p className="subtle">段数统计对应小节保留的论证和比较。多个要点可能共用一节。</p>
    <ol>{topics.map(({ question, section, chapterId, headingId, argumentIds, hasGaps }, index) =>
      <li key={index}>
        {jump ? <button type="button" onClick={() => jump({ chapterId, blockId: argumentIds[0] ?? headingId })}>{question}</button> : question}
        <div className="subtle">{section} · {argumentIds.length ? `${argumentIds.length} 段有据论证` : '未保留有据论证'}
          {hasGaps && ' · 本节有缺口'}</div>
      </li>)}</ol>
  </details>
}

export function ResearchGaps({ gaps }: { gaps?: string[] }) {
  const items = groupGaps(gaps)
  return <aside className="research-gaps" aria-label="研究缺口">
    <strong>有缺口 · 可阅读的草稿</strong>
    {items.length ? <ul>{items.slice(0, 3)}</ul> : <p>部分材料未能核验，读本保留已有出处。</p>}
    {items.length > 3 && <details><summary>另有 {number(items.length - 3)} 项待核实</summary><ul>{items.slice(3)}</ul></details>}
  </aside>
}

export function ResearchProgress({ commission }: { commission: Commission }) {
  const { id, revision, usage, skill, status, stage, outline, materials } = commission
  const mode = stage === 'inspect' || stage === 'ocr' || stage === 'outline' ? undefined : skill?.mode
  const [tasks, setTasks] = useState<{ status: CommissionStatus; items: ResearchTaskSummary }>()
  const [coverage, setCoverage] = useState<ResearchCoverage>()
  const [activity, setActivity] = useState<ResearchActivity[]>()
  const [failures, setFailures] = useState<Partial<Record<'tasks' | 'coverage' | 'activity', boolean>>>({})
  const [retry, setRetry] = useState(0)
  const [open, setOpen] = useState(false)
  const [activityLimit, setActivityLimit] = useState(20)
  const [historyLimit, setHistoryLimit] = useState(0)
  const [usageLimit, setUsageLimit] = useState(0)
  const limit = Math.max(historyLimit, open ? usageLimit : 0)
  useEffect(() => {
    if (!mode) return
    const controller = new AbortController()
    const { signal } = controller
    const report = (key: keyof typeof failures, error: boolean) => {
      if (!signal.aborted) setFailures(current => ({ ...current, [key]: error }))
    }
    const load = async <T,>(key: keyof typeof failures, query: Promise<T>, apply: (value: T) => void) => {
      try {
        const result = await query
        if (!signal.aborted) { apply(result); report(key, false) }
      } catch { report(key, true) }
    }
    void load('tasks', researchTasks(id, limit, signal), items => setTasks({ status, items }))
    if (mode === 'deep' || commission.codex) void load('coverage', researchCoverage(id, signal), setCoverage)
    if (open) void load('activity', researchActivity(id, activityLimit + 1, signal), setActivity)
    return () => controller.abort()
  }, [id, revision, status, mode, open, retry, limit, activityLimit, !!commission.codex])
  const currentTasks = tasks?.status === status ? tasks.items : undefined
  const recorded = currentTasks?.history ?? []
  const { completed: done = 0, running = 0, queued = 0, paused = 0, skipped: omitted = 0, failed = 0 } = currentTasks?.counts ?? {}
  const skipped = omitted + failed
  const showGaps = !(status === 'published' && commission.incomplete && commission.gaps?.length)
  const general = showGaps && coverage ? coverageGaps(coverage).general : []
  function bookTitle(id?: string) {
    if (!id) return ''
    return outline?.books.find(book => book.bookId === id)?.title || materials.find(book => book.id === id)?.title || ''
  }
  function taskList(entries: ResearchTask[]) {
    return <ul className="research-task-list">{entries.map(task => {
      const { title, detail } = taskHeading(task, bookTitle(task.bookId), task.parentId && currentTasks?.parents[task.parentId])
      return <li key={task.id}>
        <div><strong>{title}</strong>{detail && <p className="subtle">{detail}</p>}
          {task.error && <p className="subtle">{task.error}</p>}</div>
        <span className="commission-tag">{taskStatus[task.status]}</span>
      </li>
    })}</ul>
  }
  const visible = currentTasks?.active ?? []
  const activityShown = (activity ?? []).slice().sort((a, b) => b.at - a.at)
  const rerun = () => setRetry(count => count + 1)
  return <>
    {mode && <section className="commission-section" aria-label="研究分工">
      <h3>研究分工</h3>
      {failures.tasks && <Trouble retry={rerun}>暂时无法读取研究分工。</Trouble>}
      {currentTasks?.total ? <>
        <p className="subtle">已完成 {number(done)} 项
          {status === 'running' && running > 0 && ` · 进行中 ${number(running)} 项`}
          {status === 'running' && queued > 0 && ` · 等待 ${number(queued)} 项`}
          {status === 'paused' && paused > 0 && ` · 暂停 ${number(paused)} 项`}
          {skipped > 0 && ` · 未完成或跳过 ${number(skipped)} 项`}
        </p>
        {visible.length > 0 && taskList(visible)}
        <details className="commission-material-details" onToggle={event => setHistoryLimit(event.currentTarget.open ? 50 : 0)}>
          <summary>查看分工记录</summary>
          {historyLimit > 0 && taskList(recorded.slice(0, historyLimit))}
          {historyLimit > 0 && currentTasks.total > historyLimit &&
            <button className="quiet" onClick={() => setHistoryLimit(limit => limit + 50)}>显示更早的分工</button>}
        </details>
      </> : !failures.tasks && <p className="subtle">{currentTasks ? '暂无研究步骤记录。' : '正在读取研究分工…'}</p>}
    </section>}
    {mode === 'light' && commission.codex && <section className="commission-section" aria-label="原著取证">
      <h3>原著取证</h3>
      {failures.coverage && <Trouble retry={rerun}>暂时无法读取取证进度。</Trouble>}
      {coverage?.books.map(book => <p className="subtle" key={book.bookId}>
        《{book.title}》{book.gaps.length ? book.gaps.join(' ') :
          book.read > 0 ? '已查阅 ' + number(book.read) + ' / ' + number(book.total) + ' 字符' : '等待查阅'}
      </p>)}
    </section>}
    {mode === 'deep' && <section className="commission-section" aria-label="阅读覆盖">
      <h3>阅读覆盖</h3>
      {failures.coverage && <Trouble retry={rerun}>暂时无法读取阅读覆盖。</Trouble>}
      {coverage?.books.length ? <ul className="research-coverage">{coverage.books.map(book => <li key={book.bookId}>
        <div className="commission-section-head"><strong>{book.title}</strong><span className="commission-tag">{scopeLabels[book.scope]}</span></div>
        {book.total > 0 && <progress value={book.read} max={book.total} aria-label={`${book.title}通读覆盖`} />}
        <p className="subtle">{book.total ? '已通读 ' + number(book.read) + ' / ' + number(book.total) + ' 字符' : '无可读正文'} · 复读 {number(book.reread)} 字符
          {book.excluded > 0 && ` · 另有 ${number(book.excluded)} 字符未计入正文`}
        </p>
        {book.sources && book.sources.length > 1 && <details className="commission-material-details">
          <summary>逐稿覆盖 · {book.sources.length} 份</summary>
          {book.sources.map(source => <p className="subtle" key={source.sourceId}>
            {source.auxiliary ? '附稿' : '主稿'}《{source.title}》 · 通读 {number(source.read)} / {number(source.total)} 字符 · 复读 {number(source.reread)} 字符
          </p>)}
        </details>}
        <p className="subtle">{status === 'published' || coverage.coreOnly
          ? `写入读本的核心论点 ${number(book.covered)} / ${number(book.claims)} 项`
          : `已整理论点 ${number(book.claims)} 项`}
          {(status === 'published' || coverage.coreOnly) && ` · 词卡 ${number(book.concepts)} 张`}</p>
        {showGaps && !!book.gaps.length && <ul className="research-gap-list">{groupGaps(book.gaps, book.title)}</ul>}
      </li>)}</ul> : !failures.coverage && <p className="subtle">{coverage ? '暂无已统计的阅读覆盖。' : '正在读取阅读覆盖…'}</p>}
      {coverage?.distillation && <div className="research-coverage" aria-label="深度归纳覆盖">
        <strong>深度归纳</strong>
        <p>核心论证已核实 {coverage.distillation.complete}/{coverage.distillation.core} 条，已入文 {coverage.distillation.written} 条，
          已检查关联 {coverage.distillation.checked} 条。</p>
        <p>已整理词义 {coverage.distillation.processed}/{coverage.distillation.candidates} 个，
          双侧原文核验通过 {coverage.distillation.bilateral}/{coverage.distillation.findings} 组，
          待核实 {coverage.distillation.unresolved} 项。</p>
      </div>}
      <ResearchTopics topics={coverage?.topics} />
      {!!general.length && <ul className="research-gap-list">{general.map((gap, index) => <li key={index}>{gap}</li>)}</ul>}
    </section>}
    {mode && commission.estimatedTokens && commission.tokenEstimateBasis && <p className="subtle">
      确认后已记录 {number(usage - commission.tokenEstimateBasis.usageBeforeResearch)} tokens
      {commission.usageIncomplete && '（部分未回报）'} · 预计 {commission.estimatedTokens.map(number).join('–')} tokens
    </p>}
    {(mode || usage > 0) && <details className="commission-material-details research-activity" onToggle={event => {
      setOpen(event.currentTarget.open)
      if (!event.currentTarget.open) { setUsageLimit(0); setActivityLimit(20) }
    }}>
      <summary>活动、恢复与用量 · {number(usage)} tokens{commission.usageIncomplete && '（部分未回报）'}</summary>
      {open && <>
        {status === 'paused' && <p className="subtle">委托已暂停。恢复后从已保存的进度继续。</p>}
        {mode && <>
          {failures.activity && <Trouble retry={rerun}>暂时无法读取活动记录。</Trouble>}
          {activityShown.length ? <ol className="research-activity-list">
            {activityShown.slice(0, activityLimit).map((event, index) => <li key={`${event.taskId}:${event.at}:${index}`}>
              <time dateTime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleString('zh-CN')}</time>
              <span>{event.kind === 'tool' ? '正在回查研究材料。' : event.message}</span>
            </li>)}
          </ol> : !failures.activity && <p className="subtle">{activity ? '暂无活动记录。' : '正在读取活动…'}</p>}
          {activityShown.length > activityLimit && <button className="quiet" onClick={() => setActivityLimit(count => count + 50)}>显示较早活动</button>}
          {activityLimit > 20 && <button className="quiet" onClick={() => setActivityLimit(20)}>收起较早活动</button>}
          {!!currentTasks?.total && <details className="commission-material-details" onToggle={event => setUsageLimit(event.currentTarget.open ? 50 : 0)}>
            <summary>各项尝试与用量</summary>
            <ul className="research-gap-list">{recorded.slice(0, usageLimit).filter(task => task.attempts > 0).map(task => <li key={task.id}>
              {task.label} · {number(task.attempts)} 次尝试 · {number(task.usage)} tokens
            </li>)}</ul>
            {usageLimit > 0 && currentTasks.total > usageLimit &&
              <button className="quiet" onClick={() => setUsageLimit(count => count + 50)}>显示更早的用量</button>}
          </details>}
        </>}
      </>}
    </details>}
  </>
}
