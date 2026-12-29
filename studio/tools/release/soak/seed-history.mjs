import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export const prompt = '长测合成会话：如何借助外物？'
export const answer = '借船可以渡河。'

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [program, data, groupId] = process.argv.slice(2)
  const { threadHistory } = await import(pathToFileURL(join(program, 'build', 'server', 'agent', 'history.js')).href)
  const db = new DatabaseSync(join(data, 'studio.sqlite3'))
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const history = threadHistory(db)
    const selection = { profileId: 'primary', thinking: 'off' }
    const { id, turnId } = history.start(groupId, undefined, { id: randomUUID(), role: 'user', text: prompt }, selection)
    history.finish(groupId, id, turnId, { id: randomUUID(), role: 'assistant', text: answer, citations: ['boat'] },
      { selection, entries: [] })
    console.log(id)
  } finally { db.close() }
}
