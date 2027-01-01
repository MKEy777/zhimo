import { useEffect, useRef, useState } from 'react'
import type { AgentSelection, ProjectEvent, ProjectView } from '../shared/agent-provider'
import { useComputer } from './computer-mode'
import { change, controlCodexTurn, isCodexAccountChanged, messageOf, streamEvents, type CodexTurnControl } from './api'
import type { FollowUpTarget } from './follow-ups'

const path = '/api/agent/codex/project'

export function useShelfChat() {
  const computer = useComputer()
  const [target, setTarget] = useState<FollowUpTarget>({})
  const [session, setSession] = useState<ProjectView['current']>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [accountChanged, setAccountChanged] = useState(false)
  const [notice, setNotice] = useState('')
  const [pendingText, setPendingText] = useState('')
  const [guidance, setGuidance] = useState<string[]>([])
  const [reply, setReply] = useState<Record<number, string>>({})
  const [turn, setTurn] = useState<CodexTurnControl>()
  const [compacting, setCompacting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [steering, setSteering] = useState(false)
  const active = useRef<AbortController>(undefined)
  const steerRequest = useRef(false)
  const modelRequest = useRef(false)
  const deliveries = useRef(new Map<string, { id: string; text: string }>())
  useEffect(() => () => active.current?.abort(), [])

  async function load(bound: FollowUpTarget, signal: AbortSignal) {
    const pinned = bound.workspace && bound.session
    const url = pinned ? `${path}/${bound.workspace}/sessions/${bound.session}/sync` : path
    const { workspace, current } = await change<ProjectView>(url, 'POST', {}, { signal })
    signal.throwIfAborted()
    if (current.kind !== 'shelf' || (pinned && (workspace !== bound.workspace || current.id !== bound.session))) {
      throw Error('书架会话与发送目标不匹配。请重新同步。')
    }
    bound.workspace ??= workspace
    bound.session ??= current.id
    setTarget(bound)
    setSession(current)
    setAccountChanged(false)
    return { workspace, current }
  }

  async function sync(input?: { text: string; selection: AgentSelection; requestId?: string; onUnsettled?(): void }, bound = target) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setBusy(true)
    setError('')
    setNotice('')
    setPendingText(input?.text ?? '')
    let completed = false
    try {
      const { workspace, current } = await load(bound, signal)
      const warned = current.reconnect && session?.reconnect && session.id === current.id && session.revision === current.revision
      if (current.warning && !warned) throw Error(current.warning)
      if (current.pending) throw Error('上次发送的结果尚待核对，请稍后同步对话。')
      if (!input) return true
      const { text, selection } = input
      const last = deliveries.current.get(current.id)
      const retry = !input.requestId && last?.text === text
      if (current.completedRequest && (current.completedRequest === input.requestId ||
        (retry && current.completedRequest === last.id))) {
        deliveries.current.delete(current.id)
        completed = true
        return true
      }
      const requestId = input.requestId ?? (retry ? last.id : crypto.randomUUID())
      if (!input.requestId) deliveries.current.set(current.id, { id: requestId, text })
      let received = false
      let interrupted = false
      const sessionPath = path + '/' + workspace + '/sessions/' + current.id
      const controlPath = sessionPath + '/control'
      let controlKey: string | undefined
      await streamEvents<ProjectEvent>(sessionPath + '/send',
        { text, requestId, revision: current.revision, selection, ...computer.options }, signal, event => {
          if (event.type === 'turn') {
            controlKey = event.controlKey
            setTurn({ path: controlPath, id: event.turnId, controlKey })
          }
          if (event.type === 'approval') computer.request(event.approval, { path: controlPath, id: event.approval.turnId, controlKey })
          if (event.type === 'delta') setReply(prev => ({ ...prev, [event.item]: (prev[event.item] || '') + event.text }))
          if (event.type === 'message') setReply(prev => ({ ...prev, [event.item]: event.text }))
          if (event.type === 'synced') {
            setSession(event.view.current)
            received = (event.requestId ?? event.view.current.completedRequest) === requestId
          }
          if (event.type === 'done' && event.status === 'interrupted') {
            interrupted = true
            setNotice('已停止回复。')
          }
        })
      if (!received && !interrupted) throw Error('请同步对话，核对上次发送的结果。')
      deliveries.current.delete(current.id)
      completed = received && !interrupted
      return true
    } catch (failure) {
      if (!signal.aborted) {
        setError(messageOf(failure))
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
      }
    } finally {
      if (!completed) input?.onUnsettled?.()
      computer.clear()
      active.current = undefined
      setBusy(false)
      setPendingText('')
      setTurn(undefined)
      setGuidance([])
      setReply({})
    }
  }
  async function steer(text: string) {
    if (!turn || !text || text.length > 4000 || steerRequest.current) return false
    steerRequest.current = true
    setSteering(true)
    setError('')
    try {
      await controlCodexTurn(turn, { action: 'steer', text })
      if (active.current) setGuidance(current => [...current, text])
      return true
    } catch (failure) {
      setError(messageOf(failure))
      return false
    } finally {
      steerRequest.current = false
      setSteering(false)
    }
  }

  async function updateModel(selection: AgentSelection, fast: boolean) {
    if (!pendingText || modelRequest.current) return
    setNotice('已为下一轮选择模型。')
    if (!turn) return
    modelRequest.current = true
    setSwitching(true)
    try {
      const result = await controlCodexTurn<{ accepted: boolean }>(turn, { action: 'model', selection, fast })
      if (result.accepted) setNotice('模型设置已更新，将用于本轮后续推理和下一轮。')
    } catch (failure) {
      setNotice(`${messageOf(failure)} 已为下一轮保留选择。`)
    } finally {
      modelRequest.current = false
      setSwitching(false)
    }
  }

  async function compact(selection: AgentSelection) {
    if (active.current || modelRequest.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setCompacting(true)
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { workspace, current } = await load(target, signal)
      if (current.kind !== 'shelf' || !current.messages.length || current.pending || current.warning) {
        throw Error(current.warning || '书架对话暂无可压缩的历史，或有待同步的消息。')
      }
      await change(path + '/' + workspace + '/sessions/' + current.id + '/compact', 'POST',
        { revision: current.revision, selection }, { signal })
      setSession(current)
      setNotice('上下文已压缩。')
    } catch (failure) {
      if (!signal.aborted) {
        setError(messageOf(failure))
        if (isCodexAccountChanged(failure)) setAccountChanged(true)
      }
    } finally {
      active.current = undefined
      setBusy(false)
      setCompacting(false)
    }
  }

  function stop() {
    const controller = active.current
    if (turn) {
      void controlCodexTurn(turn, { action: 'interrupt' }).catch(failure => {
        if (active.current === controller) controller?.abort()
        setError(messageOf(failure))
      })
    } else controller?.abort()
  }

  return {
    computer, target, session, busy, error, accountChanged, notice, pendingText, guidance, turn, compacting, switching, steering,
    reply: Object.values(reply).join('\n'), sync, openCurrentAccount: () => sync(undefined, {}), steer, updateModel, compact, stop,
  }
}
