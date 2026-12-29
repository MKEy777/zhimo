import { useEffect, useState } from 'react'
import type { ReadingTarget } from '../../shared/location'
import type { ReaderGroup } from '../../shared/types'
import type { Artifact } from '../../shared/workbench'
import { messageOf } from '../api'
import { Trouble } from '../ui'
import { fetchArtifact } from './api'
import { ArtifactView } from './index'

export interface SavedArtifactProps {
  groupId: string
  id: string
  onVisit?: (target: ReadingTarget) => void
  onSource?: (id: string) => void
  group?: ReaderGroup
  compact?: boolean
}

export function SavedArtifact({
  groupId,
  id,
  onVisit,
  onSource,
  group,
  compact = true,
}: SavedArtifactProps) {
  const [loaded, setLoaded] = useState<{ groupId: string; id: string; artifact: Artifact }>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void fetchArtifact(groupId, id, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setLoaded({ groupId, id, artifact: data })
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(messageOf(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [groupId, id, attempt])

  const artifact = loaded?.groupId === groupId && loaded.id === id ? loaded.artifact : undefined
  if (error) {
    return <Trouble retry={() => setAttempt(n => n + 1)}>{error}</Trouble>
  }
  if (loading && !artifact) {
    return <p className="subtle" role="status">正在加载已保存展示…</p>
  }
  if (!artifact) return null

  return (
    <ArtifactView
      groupId={groupId}
      artifact={artifact}
      onVisit={onVisit}
      onSource={onSource}
      group={group}
      compact={compact}
      showSave={false}
    />
  )
}
