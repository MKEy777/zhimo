import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { SavedReply } from './state.js'

const receiptLimit = 2 * 1024 * 1024

export function responseReceipt(response: Response) {
  let chunks: Uint8Array[] | undefined = []
  let size = 0
  const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, stream) {
      size += chunk.byteLength
      if (size > receiptLimit) chunks = undefined
      chunks?.push(Buffer.from(chunk))
      stream.enqueue(chunk)
    },
  }))
  return {
    response: new Response(body, { status: response.status, headers: response.headers }),
    read(message: AssistantMessage, key: string) {
      if (!chunks?.length) return null
      const saved = Buffer.concat(chunks)
      // The provider has the authorization header and can echo it in a response.
      // Check both the wire representation and Pi's assembled text and arguments.
      if (key && (saved.includes(key) || saved.includes(JSON.stringify(key).slice(1, -1)) ||
          JSON.stringify(message).includes(JSON.stringify(key).slice(1, -1)))) return null
      return saved
    },
  }
}

export function replyReplay(replies: SavedReply[], reject: (from: SavedReply) => never) {
  let cursor = 0
  return {
    rejectLast() { reject(replies[cursor - 1]) },
    turns(call: number) {
      const next = replies[cursor]
      return next?.call === call ? next.turns : undefined
    },
    take(call: number, round: number, requestHash: string) {
      const next = replies[cursor]
      if (!next) return
      if (next.call !== call || next.round !== round || next.requestHash !== requestHash || !next.body) reject(next)
      cursor++
      return next.body
    },
    finish() {
      if (cursor < replies.length) reject(replies[cursor])
    },
  }
}
