import { useEffect, useState } from 'react'
import { Maximize2, Minimize2 } from 'lucide-react'
import type { SourceImageRef } from '../../shared/workbench'
import { messageOf } from '../api'
import { Trouble } from '../ui'
import { fetchIllustrationBlob } from './api'

export interface IllustrationViewProps {
  groupId: string
  image: SourceImageRef
  title?: string
}

export function IllustrationView({ groupId, image, title }: IllustrationViewProps) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ''
    setLoading(true)
    setError('')
    setUrl('')
    void fetchIllustrationBlob(groupId, image, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [groupId, image.sourceId, image.page, image.block, image.image, attempt])

  const caption =
    image.page !== undefined
      ? `原书第 ${image.page} 页`
      : image.block !== undefined && image.image !== undefined
        ? `原书第 ${image.block + 1} 段 · 插图 ${image.image + 1}`
        : '原书插图'

  return (
    <figure className={`wb-illustration${expanded ? ' is-expanded' : ''}`}>
      <div className="wb-illustration-head">
        <figcaption>{title ? `${title} · ${caption}` : caption}</figcaption>
        {url && (
          <button
            type="button"
            className="quiet wb-mini-btn"
            onClick={() => setExpanded(value => !value)}
            aria-label={expanded ? '收起大图' : '放大查看原图'}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            <span>{expanded ? '收起' : '大图'}</span>
          </button>
        )}
      </div>
      {error ? (
        <Trouble retry={() => setAttempt(value => value + 1)}>{error}</Trouble>
      ) : loading ? (
        <p className="subtle" role="status">正在加载原书插图…</p>
      ) : url ? (
        <div className="wb-illustration-frame">
          <img src={url} alt={title || caption} />
        </div>
      ) : null}
    </figure>
  )
}
