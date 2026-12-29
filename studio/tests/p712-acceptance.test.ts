import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'

const { writeManifest, verifyArtifacts, fieldTemplate, verifyEvidence, promote } =
  await import(new URL('../tools/release/acceptance.mjs', import.meta.url).href)
const { plan, summarize } = await import(new URL('../tools/release/soak/metrics.mjs', import.meta.url).href)
const { selectedProfile } = await import(new URL('../tools/library/live-model.mjs', import.meta.url).href)
const sha = (data: string) => createHash('sha256').update(data).digest('hex')
const write = (file: string, value: unknown) => writeFile(file, JSON.stringify(value))
const lines = (values: unknown[]) => values.map(row => JSON.stringify(row)).join('\n') + '\n'

// All fixtures are synthetic and ephemeral. No archive is launched, no real
// model is called and the time series below does not exercise a running app.
async function setup(t: TestContext, version = '1.0.0', worktree = false) {
  const dir = await mkdtemp(join(tmpdir(), 'zhimo-evidence-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const candidate = join(dir, 'candidate'), evidence = join(dir, 'evidence'), destination = join(dir, 'out')
  await mkdir(candidate)
  await mkdir(join(evidence, 'soak'), { recursive: true })
  const commit = 'a'.repeat(40)
  const accepted: Record<string, { filename: string; sha256: string; count: number }> = {}
  const inventories: typeof accepted = {}
  const portableInventorySha256 = sha('portable')
  for (const [kind, suffix] of Object.entries({ portable: 'windows-x64', qmd: 'qmd-cpu-windows-x64', source: 'source' })) {
    const filename = 'zhimo-' + version + (worktree ? '-preview' : '') + '-' + suffix + '.zip'
    const archive = { sha256: sha(kind), count: 1, bytes: kind.length, compressed: kind.length }
    const path = kind === 'portable' ? '程序/licenses/FILE-INVENTORY.json' : 'index.json'
    const data = JSON.stringify({ schema: 1, version, kind, worktree, archive, commit,
      files: [{ path, bytes: kind.length, sha256: sha(kind) }] })
    accepted[kind] = { filename, ...archive }
    inventories[kind] = { filename: kind + '-inventory.json', sha256: sha(data), count: 1 }
    await writeFile(join(candidate, filename), kind)
    await writeFile(join(candidate, inventories[kind].filename), data)
  }
  const release = { accepted, inventories, worktree, version, commit, portableInventorySha256 }
  await writeManifest(candidate, release)
  const { buildId } = await verifyArtifacts(candidate)
  const checks: Record<string, { status: string; filename: string; sha256: string }> = {}
  const record = { checks, buildId, version, commit }
  const save = () => write(join(evidence, 'acceptance.json'), record)
  const log = async (key: string, text: string) => {
    const filename = key + '-1.log'
    await writeFile(join(evidence, filename), text)
    checks[key] = { status: 'passed', filename, sha256: sha(text) }
    await save()
  }
  for (const key of ['portable', 'replay', 'reading', 'agent', 'ten', 'upgrade']) await log(key, 'fixture\n')
  await log('regression', 'ℹ tests 293\nℹ pass 293\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n')
  for (const live of [false, true]) {
    await log(live ? 'liveResearch' : 'onboarding', lines(['light', 'deep'].map(mode => ({
      mode, live, runningMs: 12000, tasks: 1, chapters: 4, offlineBodyCitations: 3,
    }))))
  }
  await log('liveAgent', 'Live rewrite, 2 notes and 1 highlight, undo OK\nLive history and saved work reopened without credentials\n')
  const field = fieldTemplate(buildId)
  assert.equal(field.observations.F20, false)
  for (const name of Object.keys(field.observations)) field.observations[name] = true
  field.sampleStartMs = field.importStartMs = 15000
  const saveField = () => write(join(evidence, 'field.json'), field)
  await saveField()
  const { actions, targets, totalMs } = plan(120)
  const latency = { term: 10, source: 10, selection: 10, search: 10, note: 10, apply: 10, undo: 10, saved: 10 }
  const events = actions.map(({ name, atMs }: { name: string; atMs: number }) => ({ operation: name, elapsedMs: atMs, latency }))
  const resource = { workingSetBytes: 100000 }
  const samples = Array.from({ length: 241 }, (_, i) => ({
    scheduledMs: i * 30000, elapsedMs: i * 30000, browser: resource, node: resource,
  }))
  const input = { events, samples, totalMs, targets, elapsedMs: totalMs, issues: [], persistence: true, fullRun: true }
  const soak = { ...summarize(input), elapsedMs: totalMs, mode: 'portable', appVersion: version, fullRun: true,
    persistence: true, requestedMinutes: 120, resourceSamples: samples.length, portableInventorySha256,
    issues: [], networkEvents: [] }
  const saveSoak = () => write(join(evidence, 'soak/result.json'), soak)
  await saveSoak()
  await writeFile(join(evidence, 'soak/operations.jsonl'), lines(events))
  await writeFile(join(evidence, 'soak/resources.jsonl'), lines(samples))
  const verify = () => verifyEvidence(evidence, buildId, release)
  const finish = () => promote({ candidate, evidence, version, destination })
  return { candidate, evidence, release, buildId, save, checks, log, record, field, saveField, soak, saveSoak, verify, finish }
}

test('正式交付复用同一组已验收文件，只附验收摘要', async t => {
  const f = await setup(t)
  const result = await f.finish()
  assert.equal((await verifyArtifacts(result)).buildId, f.buildId)
  assert.deepEqual((await readdir(result)).sort(), [...await readdir(f.candidate), 'accepted.json'].sort())
  const receipt = JSON.parse(await readFile(join(result, 'accepted.json'), 'utf8'))
  assert.equal(receipt.buildId, f.buildId)
  assert.equal(receipt.proofs['soak/resources.jsonl'], sha(await readFile(join(f.evidence, 'soak/resources.jsonl'), 'utf8')))
})

test('预演与候选不能转正式，压缩包、逐文件清单、摘要替换均被检测', async t => {
  for (const [version, worktree] of [['1.0.0-rc.2', false], ['1.0.0', true]] as const) {
    await assert.rejects((await setup(t, version, worktree)).finish(), /Final version required/)
  }
  const f = await setup(t)
  for (const filename of [f.release.accepted.portable.filename, 'source-inventory.json', 'SHA256SUMS.txt']) {
    const file = join(f.candidate, filename)
    const original = await readFile(file)
    await writeFile(file, 'replaced')
    await assert.rejects(verifyArtifacts(f.candidate))
    await writeFile(file, original)
  }
  f.release.portableInventorySha256 = sha('other')
  await writeManifest(f.candidate, f.release)
  await assert.rejects(verifyArtifacts(f.candidate))
})

test('混用其他构建、漏测、修改日志、用模拟模型冒充实测均不能交付', async t => {
  const f = await setup(t)
  f.record.buildId = sha('other')
  await f.save()
  await assert.rejects(f.verify(), /another build/)
  f.record.buildId = f.buildId
  f.checks.ten.status = 'pending'
  await f.save()
  await assert.rejects(f.verify(), /Incomplete check: ten/)
  f.checks.ten.status = 'passed'
  await f.save()
  await writeFile(join(f.evidence, f.checks.ten.filename), 'edited')
  await assert.rejects(f.verify(), /Modified evidence: ten/)
  await f.log('ten', 'fixture')
  await f.log('liveResearch', await readFile(join(f.evidence, f.checks.onboarding.filename), 'utf8'))
  await assert.rejects(f.verify(), /Incorrect model mode/)
  await f.log('regression', 'ℹ tests 294\nℹ pass 293\nℹ skipped 1\n')
  await assert.rejects(f.verify(), /Incomplete regression/)
})

test('真人首用、系统场景、完整长测和逐次采样分别核验', async t => {
  const f = await setup(t)
  f.field.observations.F15 = false
  await f.saveField()
  await assert.rejects(f.verify(), /F15/)
  f.field.observations.F15 = true
  f.field.importStartMs = 180001
  await f.saveField()
  await assert.rejects(f.verify(), /180 seconds/)
  f.field.importStartMs = 180000
  await f.saveField()
  f.soak.elapsedMs = 7199999
  await f.saveSoak()
  await assert.rejects(f.verify(), /two-hour/)
  f.soak.elapsedMs = 7200000
  f.soak.portableInventorySha256 = sha('other')
  await f.saveSoak()
  await assert.rejects(f.verify(), /another build/)
  f.soak.portableInventorySha256 = f.release.portableInventorySha256
  await f.saveSoak()
  await writeFile(join(f.evidence, 'soak/operations.jsonl'), '{"operation":"term","latency":{"term":10}}\n')
  await assert.rejects(f.verify(), /Recorded operations/)
})

test('公版实测选择与应用一致的默认、旧主模型和首个配置', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE agent_model(singleton INTEGER, model TEXT); INSERT INTO agent_model VALUES(1,'old')")
    assert.equal(selectedProfile(db).model, 'old')
    db.exec("CREATE TABLE agent_model_profile(id TEXT, model TEXT); INSERT INTO agent_model_profile VALUES('one','first'),('two','next')")
    assert.equal(selectedProfile(db).model, 'old')
    db.exec("CREATE TABLE agent_default_profile(singleton INTEGER, profile_id TEXT); INSERT INTO agent_default_profile VALUES(1,'two')")
    assert.equal(selectedProfile(db).model, 'next')
    db.exec("UPDATE agent_default_profile SET profile_id='missing'; INSERT INTO agent_model_profile VALUES('primary','new')")
    assert.equal(selectedProfile(db).model, 'new')
    db.exec("DELETE FROM agent_model_profile WHERE id='primary'; DELETE FROM agent_model")
    assert.equal(selectedProfile(db).model, 'first')
  } finally { db.close() }
})
