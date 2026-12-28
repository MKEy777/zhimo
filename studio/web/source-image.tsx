import { useEffect, useState } from 'react'
import { groupApi, messageOf, request } from './api'
import { Dialog, Trouble } from './ui'

export function SourceImage({ id, bookId, page, onClose }: {
  id: string; bookId: string; page: number; onClose: () => void
}) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let image = ''
    setError('')
    setUrl('')
    request(`${groupApi(id)}/sources/${encodeURIComponent(bookId)}/pages/${page}`, { signal: controller.signal })
      .then(response => response.blob()).then(blob => {
        if (controller.signal.aborted) return
        if (blob.type !== 'image/png') throw new Error('此页的原图暂不可用。')
        image = URL.createObjectURL(blob)
        setUrl(image)
      }).catch(failure => { if (!controller.signal.aborted) setError(messageOf(failure)) })
    return () => { controller.abort(); if (image) URL.revokeObjectURL(image) }
  }, [id, bookId, page, attempt])
  return <Dialog title={`原页 · 第 ${page} 页`} onClose={onClose} className="original-image">
    <div className="commission-body">
      {error ? <Trouble retry={() => setAttempt(value => value + 1)}>{error}</Trouble>
        : url ? <img src={url} alt={`原著第 ${page} 页扫描图`} /> : <p className="subtle" role="status">正在读取原页…</p>}
    </div>
  </Dialog>
}
