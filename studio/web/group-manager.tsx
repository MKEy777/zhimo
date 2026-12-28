import { useEffect, useRef, useState } from 'react'
import { api, change, groupApi, messageOf, request } from './api'
import { Dialog, Trouble } from './ui'
import type { LightGroup } from './volume'

export function GroupManager({ groups, onClose, onChange }: {
  groups: LightGroup[]; onClose: () => void; onChange: () => Promise<void>
}) {
  const [editing, setEditing] = useState('')
  const [title, setTitle] = useState('')
  const [remove, setRemove] = useState<LightGroup>()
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
            <button className="quiet" disabled={busy} aria-label={`移除 ${group.title}`} onClick={() => setRemove(group)}>移除</button>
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
        <p className="subtle">{remove.light && !remove.sample ? '同时移除本机导入副本、委托和相关阅读记录。' : '此书组将从书架隐藏。'}</p>
        <div className="commission-actions">
          <button className="outline" disabled={busy} onClick={() => setRemove(undefined)}>返回</button>
          <button className="solid" disabled={busy} onClick={() => void apply(() => request(groupApi(remove.id), { method: 'DELETE' }))}>确认移除</button>
        </div>
      </section>}
      {error && <Trouble>{error}</Trouble>}
    </div>
  </Dialog>
}
