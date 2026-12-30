import { useContext, useState } from 'react'
import type { Commission } from '../shared/commission'
import { messageOf } from './api'
import { CommissionContext, sendCommissionAction } from './commission-api'
import { ResearchProgress } from './research-progress'
import { Trouble } from './ui'

export function ShelfResearch() {
  const library = useContext(CommissionContext)
  const jobs = library?.items.filter(job => job.codex && job.skill &&
    !['published', 'cancelled', 'draft', 'needs_material'].includes(job.status))
  if (!jobs?.length) return null
  return <section className="shelf-research" aria-label="当前研究">
    {jobs.map(job => <CommissionSummary key={job.id} job={job} />)}
  </section>
}

export function CommissionSummary({ job, onNavigate }: { job: Commission; onNavigate?: () => void }) {
  const library = useContext(CommissionContext)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const running = job.status === 'running' || job.status === 'preparing'
  const paused = job.status === 'paused'
  async function control(action: 'pause' | 'resume') {
    setBusy(true)
    setError('')
    try {
      const next = await sendCommissionAction(job, { action })
      if ('revision' in next) library?.upsert(next)
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(false) }
  }
  function open(cancel = false) {
    onNavigate?.()
    library?.open(job.id, cancel)
  }
  return <details className="codex-result" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>《{job.outline?.title || job.title}》 · {job.detail}
      {job.stage === 'ocr' && job.total > 0 && ' ' + job.completed + ' / ' + job.total}</summary>
    {expanded && <div className="commission-progress">
      <p>{job.question}</p>
      {job.outline && <ol>{job.outline.sections.map((section, i) => <li key={i}>{section.question}</li>)}</ol>}
      {job.skill && job.outline && job.stage !== 'outline' ? <ResearchProgress commission={job} /> :
        <p>已记录 {job.usage.toLocaleString()} tokens{job.usageIncomplete && '（部分用量未知）'}</p>}
      {job.error && <Trouble>{job.error}</Trouble>}
      {error && <Trouble>{error}</Trouble>}
      <div className="commission-actions">
        <button type="button" className="outline" disabled={busy} onClick={() => open()}>
          {job.failedBooks?.length ? '处理未完成的书目' : job.status === 'needs_confirmation' ? '查看计划' : '查看委托'}
        </button>
        {running && <button type="button" className="quiet" disabled={busy} onClick={() => void control('pause')}>暂停</button>}
        {paused && !job.failedBooks?.length &&
          <button type="button" className="solid" disabled={busy} onClick={() => void control('resume')}>恢复委托</button>}
        {(running || paused) &&
          <button type="button" className="quiet" disabled={busy} onClick={() => open(true)}>取消委托</button>}
        {job.status === 'published' && <a className="solid" href={'#read/' + encodeURIComponent(job.id)} onClick={onNavigate}>
          {job.format === 'report' ? '打开报告' : '打开读本'}</a>}
      </div>
    </div>}
  </details>
}
