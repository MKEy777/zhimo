import { clearPublicDrafts } from './annotations/drafts'
import { useEffect, useRef, useState } from 'react'
import { api, change, groupApi, messageOf, request } from './api'
import { Dialog, Trouble } from './ui'
import type { LightGroup } from './volume'

interface RemovalSummary {
  generated: boolean; notes: number; highlights: number; trashed: number; threads: number; revision: string
  concepts?: number; preferences?: number; revisions?: number; artifacts?: number
}

export function GroupManager({ groups, onClose, onChange, offline }: {
  offline?: boolean
  groups: LightGroup[]; onClose: () => void; onChange: () => Promise<void>
}) {
  const [editing, setEditing] = useState('')
  const [title, setTitle] = useState('')
  const [remove, setRemove] = useState<LightGroup>()
  const [summary, setSummary] = useState<RemovalSummary>()
  useEffect(() => {
    if (!offline || !remove) return
    const controller = new AbortController()
    api<RemovalSummary>(groupApi(remove.id) + '/removal', { signal: controller.signal })
      .then(info => { if (!controller.signal.aborted) setSummary(info) })
      .catch(failure => { if (!controller.signal.aborted) setError(messageOf(failure)) })
    return () => controller.abort()
  }, [remove, offline])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [hidden, setHidden] = useState<{ id: string; title?: string }[]>([])
  useEffect(() => {
    const controller = new AbortController()
    api<typeof hidden>('/api/hidden-groups', { signal: controller.signal })
      .then(setHidden).catch(error => { if (!controller.signal.aborted) setError(messageOf(error)) })
    return () => controller.abort()
  }, [groups])
  const lock = useRef(false)
  async function apply(job: () => Promise<unknown>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await job()
      setEditing('')
      setRemove(undefined)
      await onChange()
    } catch (failure) { setError(messageOf(failure)) }
    finally { lock.current = false; setBusy(false) }
  }
  return <Dialog title="管理书组" className="commission-dialog" onClose={() => { if (!lock.current) onClose() }}>
    <div className="commission-body">
      <ul className="commission-list">{groups.map(group => <li key={group.id}>
        {editing === group.id ? <form className="commission-actions commission-fields" onSubmit={event => {
          event.preventDefault()
          if (title.trim()) void apply(() => change(groupApi(group.id), 'PATCH', { title: title.trim() }))
        }}>
          <label>书组名称<input required maxLength={200} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>
          <button className="outline" disabled={busy}>保存名称</button>
          <button type="button" className="quiet" onClick={() => setEditing('')}>取消</button>
        </form> : <>
          <strong>{group.title}</strong>
          <div className="commission-actions">
            <button className="quiet" disabled={busy} aria-label={`重命名 ${group.title}`} onClick={() => { setEditing(group.id); setTitle(group.title) }}>重命名</button>
            <button className="quiet" disabled={busy} aria-label={`移除 ${group.title}`} onClick={() => {
              if (remove?.id === group.id) return
              setError(''); setSummary(undefined); setRemove(group)
            }}>移除</button>
          </div>
        </>}
      </li>)}</ul>
      {!groups.some(group => group.sample) && <button className="outline" disabled={busy} onClick={() => void apply(() => change('/api/sample/restore', 'POST', {}))}>恢复公版示例</button>}
      {hidden.map(group => <button className="outline" key={group.id} disabled={busy}
        onClick={() => void apply(() => change('/api/hidden-groups/' + encodeURIComponent(group.id) + '/restore', 'POST', {}))}>
        恢复《{group.title || group.id}》
      </button>)}
      {remove && <section className="commission-section" aria-label="确认移除">
        <h3>移除《{remove.title}》？</h3>
        {offline && !summary ? <p role="status">{error ? '请返回后重新查看影响范围。' : '正在核对关联记录…'}</p> :
          (summary?.generated ?? Boolean((remove.light || remove.format) && !remove.sample)) ? <>
            <p>{summary ? '将永久删除本机导入副本、委托、会话和阅读记录。原文件保持不变。' : '同时移除本机导入副本、委托和相关阅读记录。'}</p>
            {summary && <p>包括 {summary.notes} 条笔记、{summary.highlights} 处划线、回收站 {summary.trashed} 项和 {summary.threads} 个会话。</p>}
            {summary && Boolean(summary.concepts || summary.preferences || summary.revisions || summary.artifacts) &&
              <p>同时删除 {summary.concepts ?? 0} 张个人词卡、{summary.preferences ?? 0} 条本组偏好、{summary.revisions ?? 0} 条改写记录和 {summary.artifacts ?? 0} 个展示对象。</p>}
            {summary && <a className="quiet" href={'#read/' + encodeURIComponent(remove.id)} onClick={onClose}>先打开读本，在笔记中导出</a>}
          </> : <p className="subtle">此书组将从书架隐藏。恢复后仍可查看原有的阅读记录和笔记。</p>}
        <div className="commission-actions">
          <button className="outline" disabled={busy} onClick={() => setRemove(undefined)}>返回</button>
          <button className="solid" disabled={busy || (offline && !summary)} onClick={() => void apply(async () => {
            await request(groupApi(remove.id), { method: 'DELETE', headers: summary ? { 'X-Zhimo-Removal': summary.revision } : undefined })
            if (summary?.generated) clearPublicDrafts(remove.id)
          })}>确认移除</button>
        </div>
      </section>}
      {error && <Trouble>{error}</Trouble>}
    </div>
  </Dialog>
}
