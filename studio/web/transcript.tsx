import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import type { AgentState, Turn } from './agent'

function toMessage({ message, pending, stopped }: Turn): ThreadMessageLike {
  const fallbackText =
    message.text ||
    (message.artifacts?.length
      ? `[展示对象：${message.artifacts.map(item => item.title).join('、')}]`
      : message.preview
        ? '[改写预览]'
        : message.actions?.length
          ? `[操作回执：${message.actions.map(item => item.label).join('、')}]`
          : message.evidence?.length
            ? `[核验证据：${message.evidence.map(item => item.label).join('、')}]`
            : message.destination ? '[应用导航]' : '')
  return {
    id: message.id,
    role: message.role,
    content: fallbackText,
    status: pending ? { type: 'running' } : stopped ? { type: 'incomplete', reason: 'cancelled' } : undefined,
  }
}

// The reader owns the in-flight Pi request. Expanding or closing a viewport must not replay it.
export default function Transcript({
  state,
  chapterId,
  welcome,
  children,
}: {
  state: AgentState
  chapterId?: string
  welcome: ReactNode
  children: (turn: Turn) => ReactNode
}) {
  const byId = useMemo(() => new Map(state.turns.map(turn => [turn.message.id, turn])), [state.turns])
  const runtime = useExternalStoreRuntime<Turn>({
    messages: state.turns,
    isRunning: state.sending,
    convertMessage: toMessage,
    onNew: async message => {
      await state.send(
        chapterId,
        message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
      )
    },
    onCancel: async () => state.cancel(),
  })
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Viewport className="transcript" aria-label="会话记录">
        {welcome}
        <ThreadPrimitive.Messages>
          {({ message }) => {
            const turn = byId.get(message.id)
            return turn ? children(turn) : null
          }}
        </ThreadPrimitive.Messages>
        {state.error && (
          <div className="trouble" role="alert">
            {state.error}
          </div>
        )}
      </ThreadPrimitive.Viewport>
    </AssistantRuntimeProvider>
  )
}
