import { parentPort, workerData } from 'node:worker_threads'
import { JSDOM } from 'jsdom'

// Mermaid binds DOMPurify to the window on import. Keep that DOM in this worker.
const dom = new JSDOM('')
Object.defineProperty(globalThis, 'window', { value: dom.window })
try {
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
  await mermaid.parse(String(workerData))
  parentPort?.postMessage({ ok: true })
} catch (error) {
  const reason = error instanceof Error ? error.message.split('\n', 1)[0].slice(0, 180) : '语法无效'
  parentPort?.postMessage({ ok: false, reason })
} finally {
  dom.window.close()
}
