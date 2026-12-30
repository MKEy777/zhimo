import { useContext, useState } from 'react'
import type { Commission, CommissionAction } from '../shared/commission'
import { CommissionContext, sendCommissionAction } from './commission-api'
import { ResearchProgress } from './research-progress'
import { messageOf } from './api'
import { Trouble } from './ui'

export function ReadingCommission({
  groupId,
  onOpenSession,
  onResearch,
}: {
  groupId: string
  onOpenSession: (id: string) => void
  onResearch?: (mode: 'light' | 'deep') => void
}) {
  const library = useContext(CommissionContext)
  const job = library?.items.find(item => item.id === groupId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmCancel, setConfirmCancel] = useState(false)
  if (!job) return null
  const running = job.status === 'running' || job.status === 'preparing'
  const paused = job.status === 'paused'
  async function control(action: CommissionAction) {
    if (!job || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await sendCommissionAction(job, action)
      if ('revision' in next) library?.upsert(next)
      setConfirmCancel(false)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="work-commission" open={running || paused}>
      <summary>本组委托 · {job.detail || job.title}</summary>
      <p>{job.question}</p>
      {job.outline && (
        <ol>{job.outline.sections.map((section, index) => <li key={index}>{section.question}</li>)}</ol>
      )}
      {job.skill && job.outline && job.stage !== 'outline' && job.stage !== 'inspect' && job.stage !== 'ocr'
        ? <ResearchProgress commission={job} />
        : <p className="subtle">已记录 {job.usage.toLocaleString('zh-CN')} tokens{job.usageIncomplete && '（部分用量未知）'}</p>}
      {job.error && <Trouble>{job.error}</Trouble>}
      {error && <Trouble>{error}</Trouble>}
      <div className="commission-actions">
        <button type="button" className="outline" disabled={busy} onClick={() => onOpenSession(job.id)}>打开委托对话</button>
        {running && <button type="button" className="quiet" disabled={busy} onClick={() => void control({ action: 'pause' })}>暂停</button>}
        {paused && !job.failedBooks?.length && (
          <button type="button" className="solid" disabled={busy} onClick={() => void control({ action: 'resume' })}>恢复委托</button>
        )}
        {(running || paused) && (
          <button type="button" className="quiet" disabled={busy} onClick={() => confirmCancel ? void control({ action: 'cancel' }) : setConfirmCancel(true)}>
            {confirmCancel ? '确认取消' : '取消委托'}
          </button>
        )}
        {job.failedBooks?.map(bookId => (
          <button type="button" className="outline" key={bookId} disabled={busy}
            onClick={() => void control({ action: 'retryResearchBook', bookId })}>重试这一本</button>
        ))}
        {onResearch && job.status !== 'running' && job.status !== 'preparing' && (
          <>
            <button type="button" className="quiet" disabled={busy} onClick={() => onResearch('light')}>用本组原著做轻量研究</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => onResearch('deep')}>用本组原著做深度研究</button>
          </>
        )}
      </div>
    </details>
  )
}
