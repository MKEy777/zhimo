import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import type { AgentState, Turn } from './agent'

function toMessage({ message, pending, stopped }: Turn): ThreadMessageLike {
  return {
    id: message.id, role: message.role, content: message.text,
    status: pending ? { type: 'running' } : stopped ? { type: 'incomplete', reason: 'cancelled' } : undefined,
  }
}

// The reader owns the in-flight Pi request. Expanding or closing a viewport must not replay it.
export default function Transcript({ state, chapterId, welcome, children }: {
  state: AgentState; chapterId?: string; welcome: ReactNode; children: (turn: Turn) => ReactNode
}) {
  const byId = useMemo(() => new Map(state.turns.map(turn => [turn.message.id, turn])), [state.turns])
  const runtime = useExternalStoreRuntime<Turn>({
    messages: state.turns,
    isRunning: state.sending,
    convertMessage: toMessage,
    onNew: message => state.send(chapterId, message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')),
    onCancel: async () => state.cancel(),
  })
  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Viewport className="transcript" aria-label="会话记录">
      {welcome}
      <ThreadPrimitive.Messages>{({ message }) => {
        const turn = byId.get(message.id)
        return turn ? children(turn) : null
      }}</ThreadPrimitive.Messages>
      {state.error && <div className="trouble" role="alert">{state.error}</div>}
    </ThreadPrimitive.Viewport>
  </AssistantRuntimeProvider>
}
