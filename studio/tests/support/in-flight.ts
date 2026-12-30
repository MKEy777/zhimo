// Disposable worker for the crash test. The parent owns the loopback model
// and terminates this process once the in-flight request reaches that model.
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { modelSettings } from '../../server/agent/model.js'
import { Store } from '../../server/commission/store.js'
import { createResearchRun, initRuntime } from '../../server/runtime/index.js'

const [, , directory, id] = process.argv
const db = new DatabaseSync(join(directory, 'test.sqlite3'))
const store = new Store(db)
initRuntime(store)
const job = store.get(id)
const run = createResearchRun({
  store, job, directory, settings: modelSettings(db), signal: new AbortController().signal,
  ctx: {
    id, question: job.question, books: [], sources: [], maxTokens: 2048, maxInputChars: 100_000,
    complete: async () => { throw Error('意外的模型请求') }, search: async () => [],
  },
  notify() {}, instructions: role => '使用测试角色 ' + role,
})
await run.unit({ id: 'in-flight', role: 'researcher', label: 'in-flight', stage: 'evidence' },
  ctx => ctx.complete('仅处理合成的测试数据。', '测试请求'))
db.close()
