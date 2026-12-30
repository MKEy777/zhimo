import { useEffect, useRef, useState } from 'react'
import type { AgentSelection, ProjectEvent, ProjectView } from '../shared/agent-provider'
import { change, messageOf, streamEvents } from './api'

const path = '/api/agent/codex/project'

export function useShelfChat() {
  const [session, setSession] = useState<ProjectView['current']>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reply, setReply] = useState<Record<number, string>>({})
  const active = useRef<AbortController>(undefined)
  const delivery = useRef<{ id: string; session: string; text: string }>(undefined)
  useEffect(() => () => active.current?.abort(), [])

  async function sync(input?: { text: string; selection: AgentSelection }) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setBusy(true)
    setError('')
    try {
      const { workspace, current } = await change<ProjectView>(path, 'POST', {}, { signal })
      if (signal.aborted) return
      if (current.kind !== 'shelf') throw Error('请先打开书架主对话。')
      setSession(current)
      const warned = current.reconnect && session?.reconnect && session.id === current.id && session.revision === current.revision
      if (current.warning && !warned) throw Error(current.warning)
      if (current.pending) throw Error('上次发送的结果尚待核对，请稍后同步对话。')
      if (!input) return
      const { text, selection } = input
      const last = delivery.current
      const retry = last?.session === current.id && last.text === text
      if (retry && current.completedRequest === last.id) {
        delivery.current = undefined
        return true
      }
      const requestId = retry ? last.id : crypto.randomUUID()
      delivery.current = { id: requestId, session: current.id, text }
      let received = false
      await streamEvents<ProjectEvent>(path + '/' + workspace + '/sessions/' + current.id + '/send',
        { text, requestId, revision: current.revision, selection }, signal, event => {
          if (event.type === 'delta') setReply(prev => ({ ...prev, [event.item]: (prev[event.item] || '') + event.text }))
          if (event.type === 'message') setReply(prev => ({ ...prev, [event.item]: event.text }))
          if (event.type === 'synced') {
            setSession(event.view.current)
            received = event.view.current.completedRequest === requestId
          }
          if (event.type === 'done' && event.status === 'interrupted') {
            delivery.current = undefined
            throw Error('本轮已中断，输入已保留。')
          }
        })
      if (!received) throw Error('请同步对话，核对上次发送的结果。')
      delivery.current = undefined
      return true
    } catch (failure) {
      if (!signal.aborted) setError(messageOf(failure))
    } finally {
      active.current = undefined
      setBusy(false)
      setReply({})
    }
  }
  return { session, busy, error, reply: Object.values(reply).join('\n'), sync }
}
