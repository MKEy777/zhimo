// Explicit, opt-in Codex acceptance run. Only the two bundled public-domain texts are used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

// A named run gets a fresh library. Reusing its name resumes that library
// instead of creating a second paid commission after an interruption.
const { values } = parseArgs({ options: {
  run: { type: 'string' }, outline: { type: 'boolean' }, resume: { type: 'boolean' }, effort: { type: 'string', default: 'low' },
} })
if (values.run !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/i.test(values.run)) throw Error('Invalid run name')
if (!['low', 'medium'].includes(values.effort)) throw Error('Expected --effort low or medium')
const root = resolve('.runtime/p9', values.run ? 'public-pair-' + values.run : 'public-pair')
const instance = randomUUID()
const port = 19897
const choice = { model: 'gpt-6-luna', effort: values.effort }
const question = '一个人自学遇到困难时，借助外物和请教老师怎样相互补充？请把荀子《劝学》和韩愈《师说》各列为独立主著。围绕借舟渡河与从师解惑，安排三项研究要点，每项对照两书原文，以两侧原句为依据阐明概念间的关系，写成简明读本。'
await mkdir(root, { recursive: true })
const statePath = resolve(root, 'acceptance.json')
const state = await readFile(statePath, 'utf8').then(JSON.parse).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return { create: randomUUID(), actions: {} }
})
const save = () => writeFile(statePath, JSON.stringify(state, null, 2))
await save()
const child = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts'], {
  env: { ...process.env, ZHIMO_DATA_DIR: root, ZHIMO_PORT: String(port), ZHIMO_INSTANCE_ID: instance },
  windowsHide: true, stdio: 'inherit',
})
async function api(path, data) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
    method: data ? 'POST' : 'GET',
    headers: { 'X-Zhimo': 'studio', 'X-Zhimo-Instance': instance, ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data),
  })
  if (!response.ok) throw Error(response.status + ' ' + (await response.text()).slice(0, 400))
  return response.json()
}
async function action(job, action, extra = {}) {
  const key = action + '-' + job.revision
  state.actions[key] ??= { revision: job.revision, operationId: randomUUID(), action, ...extra }
  await save()
  await api('commissions/' + state.id + '/actions', state.actions[key])
}
try {
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    if (await api('health').then(h => h.instanceId === instance).catch(() => false)) break
    await delay(300)
  }
  assert.equal((await api('health')).instanceId, instance)
  if (!state.id) {
    const created = await api('commissions', { mode: 'deep', question, fromGroupId: 'learning', codex: choice, operationId: state.create })
    state.id = created.id
    await save()
  }
  const db = new DatabaseSync(resolve(root, 'studio.sqlite3'), { readOnly: true })
  const count = db.prepare('SELECT count(*) AS n FROM research_codex_turn WHERE job=?')
  let last
  let resumed = false
  for (;;) {
    const job = await api('commissions/' + state.id)
    assert.deepEqual(job.codex, choice)
    const report = [job.status, job.stage, count.get(state.id).n, job.detail].join(' ')
    if (last !== report) console.log(new Date().toISOString(), report)
    last = report
    if (job.status === 'draft') await action(job, 'outline', { question })
    else if (job.status === 'needs_confirmation') {
      assert.equal(job.outline.books.length, 2)
      if (values.outline) break
      await action(job, 'confirm', { outlineVersion: job.outlineVersion })
    } else if (job.status === 'paused' && !resumed && values.resume) {
      resumed = true
      await action(job, 'resume')
    } else if (job.status === 'published') {
      const coverage = await api('commissions/' + state.id + '/coverage')
      const record = db.prepare('SELECT bundle FROM publication WHERE job=?').get(state.id)
      const { group, sources, researchArchive: archive } = JSON.parse(record.bundle)
      assert.equal(group.id, job.id)
      assert.equal(group.books.length, 2)
      assert.ok(group.hasResearch && archive)
      assert.deepEqual(coverage.distillation, archive.coverage)
      const { core, complete, checked, written, candidates, processed, bilateral, findings } = archive.coverage
      assert.ok(core > 0 && core === complete && core === checked && core === written)
      assert.ok(candidates > 0 && candidates === processed)
      assert.ok(findings > 0 && bilateral === findings)
      for (const ref of Object.values(archive.citations)) {
        const source = sources.find(s => s.id === ref.sourceId)
        assert.equal(source.bookId, ref.bookId)
        assert.ok(source.blocks[ref.block].text.startsWith(ref.quote, ref.offset))
        assert.deepEqual(group.citations[ref.id], ref)
      }
      const cross = archive.findings.filter(f => archive.citations[f.leftRef].bookId !== archive.citations[f.rightRef].bookId)
      const adopted = cross.filter(f => f.adopted).length
      assert.ok(adopted > 0)
      const entries = Object.fromEntries(['book', 'concept', 'topic', 'overview'].map(kind =>
        [kind, archive.entries.filter(entry => entry.kind === kind).length]))
      assert.equal(entries.book, 2)
      assert.ok(entries.concept && entries.topic && entries.overview)
      const turns = db.prepare('SELECT COUNT(*) AS calls, SUM(confirmed) AS confirmed, SUM(usage) AS usage FROM research_codex_turn WHERE job=?').get(state.id)
      assert.equal(turns.calls, turns.confirmed)
      state.result = { groupId: group.id, choice, entries, adopted, ...turns, ...archive.coverage, gaps: group.gaps }
      await save()
      console.log(JSON.stringify(state.result))
      break
    } else if (!['preparing', 'running'].includes(job.status)) {
      throw Error(JSON.stringify({ status: job.status, failed: job.failedBooks, error: job.error, review: job.review }))
    }
    await delay(1800)
  }
  db.close()
} finally {
  if (child.exitCode === null) await api('quit', {}).catch(() => child.kill())
}
