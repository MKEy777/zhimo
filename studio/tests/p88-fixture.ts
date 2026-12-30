import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import { projectDirectory, rememberThread } from '../server/agent/project-access.js'
import { projectPath, registerCodexProject } from '../server/agent/project-routes.js'
import { projectStore } from '../server/agent/project-store.js'
import type { AgentHistoryTurn, AgentProvider } from '../server/agent/provider.js'
import { extractAndVerifyArchive, writeArchive } from '../server/backup/archive.js'
import { runMigrations } from '../server/backup/migrate.js'
import { createCleanSnapshot } from '../server/backup/snapshot.js'
import { verifyAndPrepareRestoredDir } from '../server/backup/verify.js'
import { GroupMapCache } from '../server/reading-agent/map.js'
import { createReadingSearchEngine } from '../server/reading-agent/search.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { registerWorkbench } from '../server/workbench/index.js'
import { codexTrialModel } from '../shared/agent-provider.js'

export const selection = { model: codexTrialModel, effort: 'low' }
export const account = createHash('sha256').update('test-reader').digest('hex')
export const oldThread = 'old-desktop-thread'
export const memory = '先给出原句，再解释两位作者的看法。'

export async function library(t: TestContext) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'zhimo-p88-'))
  const projects = join(root, 'projects')
  const dataDir = join(root, 'restored')
  const db = new DatabaseSync(':memory:')
  let restored: DatabaseSync | undefined
  const app = Fastify()
  const searchEngine = createReadingSearchEngine()
  t.after(async () => {
    await app.close()
    await searchEngine.close()
    db.close()
    restored?.close()
    assert.equal(dirname(root), base)
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  runMigrations(db)
  const store = projectStore(db, 'codex/desktop')
  const workspace = store.bind(store.reserve(account), 'original-project')
  const directory = await projectDirectory(workspace, true, projects)
  await writeFile(join(directory, 'MEMORY.md'), memory)
  await writeFile(join(directory, 'AGENTS.md'), 'PROJECT-FILES-EXCLUDED')
  await rememberThread(directory, oldThread)
  const shelf = store.create(workspace.id, 'shelf', '', '书架主对话')
  const reading = store.create(workspace.id, 'reading', 'learning', '精读 · 劝学与师说')
  const request = randomUUID()
  const first: AgentHistoryTurn = { id: 'old-anchor', messages: [
    { role: 'user', text: '渡河的是谁？', clientMessageId: request },
    { role: 'assistant', text: '借舟楫者。' },
  ] }
  store.bindThread(reading, oldThread)
  store.start(reading, request, first.messages[0].text)
  store.receipt(reading, request, first.id)
  store.append(reading, [first])
  const bundle = sampleBundle()
  store.saveResult(reading, request, 'record_evidence', {
    title: '渡河', citations: [{ ...bundle.group.citations.boat, book: '劝学' }],
  })
  const sessionPath = projectPath + '/' + workspace.id + '/sessions/' + reading
  const calls = { discover: 0, reads: [] as string[], binds: [] as (string | null | undefined)[],
    opens: [] as (string | undefined)[], sent: [] as string[] }
  const provider: AgentProvider = {
    id: 'codex', environmentKey: 'desktop',
    async discover() {
      calls.discover++
      return { state: 'ready', version: 'test', accountKey: account, models: [] }
    },
    async bindProject(input) {
      calls.binds.push(input.id)
      return { ...input, id: input.id ?? 'new-project' }
    },
    async readHistory(_project, id, read) {
      calls.reads.push(id)
      return read({ async readPage() { return { turns: [first] } } })
    },
    async open(options) {
      calls.opens.push(options.threadId)
      const turns = options.threadId ? [first] : []
      return {
        threadId: options.threadId ?? 'fresh-thread',
        history: { async readPage() { return { turns: turns.toReversed() } } },
        activeTurnId: 'new-turn',
        async send(input, emit) {
          calls.sent.push(input.text)
          emit({ type: 'start', selection })
          turns.push({ id: 'new-turn', messages: [
            { role: 'user', ...input }, { role: 'assistant', text: '已核对。' },
          ] })
          emit({ type: 'done', status: 'completed' })
        },
        async verifyOwner() {}, async steer() {}, async interrupt() {}, async close() {},
      }
    },
  }

  async function restore(projectRoot = projects) {
    const stage = join(root, 'snapshot')
    const outputPath = join(root, 'library.zmbak')
    const snapshot = await createCleanSnapshot(db, root, stage, { projectRoot: projects })
    await writeArchive({ ...snapshot, outputPath })
    const archive = await extractAndVerifyArchive(outputPath, { targetDir: dataDir })
    await verifyAndPrepareRestoredDir(dataDir)
    const target = restored = new DatabaseSync(join(dataDir, 'studio.sqlite3'))
    const getBundle = registerReader(app, target, [bundle])
    const workbench = registerWorkbench(app, target, getBundle)
    const library = { db: target, dataDir, getBundle, workbench, searchEngine, mapCache: new GroupMapCache(), lookup: () => true }
    registerCodexProject(app, target, provider, {
      root: projectRoot, dataDir, groupTitle: id => getBundle(id)?.group.title, library,
    })
    return { target, archive, stage, library, saved: projectStore(target, 'codex/' + provider.environmentKey) }
  }
  const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, payload })
  return { root, projects, dataDir, db, store, workspace, directory, shelf, reading, request, first,
    sessionPath, provider, calls, restore, post, app, bundle }
}
