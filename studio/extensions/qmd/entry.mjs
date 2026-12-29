import { access, mkdir, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

const rootUrl = new URL('./', import.meta.url).href
const portable = process.argv.includes('--portable')
let dbModule
let llmModule
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === dbModule && specifier === 'better-sqlite3') {
      return { url: new URL('./sqlite.mjs', import.meta.url).href, shortCircuit: true }
    }
    if (context.parentURL === llmModule && specifier === 'node-llama-cpp') {
      return { url: new URL('./llama-offline.mjs', import.meta.url).href, shortCircuit: true }
    }
    const result = nextResolve(specifier, context)
    if (portable && !result.url.startsWith('node:') && !result.url.startsWith(rootUrl)) {
      throw new Error('QMD resolved a module outside its verified installation')
    }
    return result
  },
})
const qmd = import.meta.resolve('@tobilu/qmd')
dbModule = new URL('./db.js', qmd).href
llmModule = new URL('./llm.js', qmd).href
const { createStore } = await import(qmd)

async function probe() {
  const store = await createStore({ dbPath: ':memory:', config: { collections: {} } })
  try {
    await store.searchLex('zhimo')
    const { default: Database } = await import('./sqlite.mjs')
    const db = new Database(':memory:')
    try {
      const { getLoadablePath } = await import('sqlite-vec')
      db.loadExtension(getLoadablePath())
      db.exec('CREATE VIRTUAL TABLE probe USING vec0(embedding float[2])')
      const vector = new Float32Array([0, 1])
      db.transaction(() => db.prepare('INSERT INTO probe(rowid, embedding) VALUES (?, ?)').run(1, vector)).immediate()
      if (db.prepare('SELECT rowid FROM probe WHERE embedding MATCH ? AND k = ?').get(vector, 1)?.rowid !== 1) {
        throw new Error('SQLite vector probe failed')
      }
    } finally {
      db.close()
    }
    return 'ready'
  } finally {
    await store.close()
  }
}

function offsets(hits, texts) {
  return [...new Set(hits.flatMap(hit => {
    const match = /\/(\d+)-(\d+)\.md$/.exec(hit.filepath)
    if (!match) return []
    const start = Number(match[1])
    const end = Number(match[2])
    if (texts && Number.isSafeInteger(hit.chunkPos)) {
      let offset = hit.chunkPos
      for (let index = start; index <= end; index++) {
        offset -= texts[index].length + 2
        if (offset < 0) return [index]
      }
      return [end]
    }
    return Array.from({ length: end - start + 1 }, (_, index) => start + index)
  }))]
}

async function search({ root, layer, texts, query, terms, limit, model }) {
  const path = join(root, 'text')
  const ready = join(root, 'ready')
  const built = await access(ready).then(() => true, () => false)
  if (!built) {
    await mkdir(path, { recursive: true })
    let start = 0
    let text = ''
    for (const [index, block] of texts.entries()) {
      text += block + '\n\n'
      if (text.length < 1200 && index < texts.length - 1) continue
      await writeFile(join(path, start + '-' + index + '.md'), text, 'utf8')
      text = ''
      start = index + 1
    }
  }
  const store = await createStore({
    dbPath: join(root, 'fts.sqlite'),
    config: {
      collections: { [layer]: { path, pattern: '*.md' } },
      models: model ? { embed: model } : undefined,
    },
  })
  try {
    if (!built) {
      await store.update()
      await writeFile(ready, '1')
    }
    const options = { collection: layer, limit: Math.max(5, limit) }
    // QMD's lexical API takes plain words and phrases and builds its own FTS expression.
    const lexical = offsets((await Promise.all(terms.map(term =>
      store.searchLex(term, options).catch(() => [])
    ))).flat())
    let vector = []
    if (model) {
      process.send({ lexical, vector })
      try {
        const embedded = await store.embed({ collection: layer, chunkStrategy: 'regex' })
        if (!embedded.errors) {
          const similar = await store.searchVector(query.slice(0, 600), options)
          vector = offsets(similar.filter(hit => hit.score >= 0.25), texts)
        }
      } catch {
        // Local weights can be unusable even when their GGUF header is intact.
      }
    }
    return { lexical, vector }
  } finally {
    await store.close()
  }
}

process.once('message', async request => {
  try {
    const result = request.type === 'probe' ? await probe() : await search(request)
    process.send(result, () => process.disconnect())
  } catch {
    process.exitCode = 1
    process.disconnect()
  }
})
