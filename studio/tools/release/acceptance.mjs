import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { digest, unpack } from './archive.mjs'
import { durationMinutes, plan, summarize } from './soak/metrics.mjs'

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const write = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n')
const artifacts = { portable: 'windows-x64', qmd: 'qmd-cpu-windows-x64', source: 'source' }
const localChecks = ['regression', 'portable', 'onboarding', 'replay', 'reading', 'agent', 'ten', 'upgrade']
const paidChecks = ['liveResearch', 'liveAgent']
const observations = [
  'cleanWindows11', 'physicalOffline', 'defaultBrowserAndTray', 'systemScaling', 'crossMachine',
  'noLostData', 'noUnintendedNetwork', 'licensesAndPrivacy',
  ...Array.from({ length: 20 }, (_, i) => 'F' + String(i + 1).padStart(2, '0')),
]
const reportFile = 'acceptance.json'
const hashPattern = /^[0-9a-f]{64}$/

function contents(release) {
  return [...Object.values(release.accepted), ...Object.values(release.inventories)]
}

async function sums(folder, release) {
  const items = [...contents(release), { filename: 'release.json', sha256: await digest(join(folder, 'release.json')) }]
  return items.map(entry => entry.sha256 + '  ' + entry.filename + '\n').join('')
}

export async function writeManifest(folder, release) {
  await write(join(folder, 'release.json'), release)
  await writeFile(join(folder, 'SHA256SUMS.txt'), await sums(folder, release))
}

/** Bind the evidence to the actual bytes, including the individual file inventories. */
export async function verifyArtifacts(folder) {
  const release = await json(join(folder, 'release.json'))
  const { version, commit, worktree, accepted, inventories } = release
  assert.match(version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.equal(typeof worktree, 'boolean')
  const kinds = Object.keys(artifacts).sort()
  for (const rows of [accepted, inventories]) assert.deepEqual(Object.keys(rows).sort(), kinds)
  for (const kind of kinds) {
    const zip = accepted[kind], index = inventories[kind]
    assert.equal(zip.filename, 'zhimo-' + version + (worktree ? '-preview' : '') + '-' + artifacts[kind] + '.zip')
    assert.equal(index.filename, kind + '-inventory.json')
    assert.ok(Number.isInteger(index.count) && index.count > 0 && zip.count === index.count)
  }
  for (const { filename, sha256 } of contents(release)) {
    const path = join(folder, filename)
    assert.ok((await lstat(path)).isFile())
    assert.match(sha256, hashPattern)
    assert.equal(await digest(path), sha256, 'Artifact mismatch: ' + filename)
  }
  for (const kind of kinds) {
    const { filename, ...archive } = accepted[kind]
    const inventory = await json(join(folder, inventories[kind].filename))
    const { files, ...metadata } = inventory
    assert.deepEqual(metadata, { schema: 1, kind, version, commit, worktree, archive }, 'Inventory mismatch: ' + kind)
    assert.equal(files.length, archive.count)
    assert.equal(files.reduce((bytes, item) => bytes + item.bytes, 0), archive.bytes)
    assert.equal((await lstat(join(folder, filename))).size, archive.compressed)
    if (kind === 'portable') {
      assert.match(release.portableInventorySha256, hashPattern)
      assert.equal(files.find(item => item.path === '程序/licenses/FILE-INVENTORY.json')?.sha256, release.portableInventorySha256)
    }
  }
  assert.equal(await readFile(join(folder, 'SHA256SUMS.txt'), 'utf8'), await sums(folder, release))
  return { release, buildId: await digest(join(folder, 'release.json')) }
}

export function fieldTemplate(buildId) {
  return {
    buildId, observations: Object.fromEntries(observations.map(key => [key, false])),
    sampleStartMs: null, importStartMs: null,
  }
}

export async function recordChecks({ root, build, previous, env = process.env, live = false, recheck = false, includeLive = false }) {
  const { release, buildId } = await verifyArtifacts(build.output)
  assert.equal(release.commit, build.commit)
  const base = join(root, '.runtime', 'p7', 'acceptance')
  await mkdir(base, { recursive: true })
  const directory = live ? build.evidence : await mkdtemp(join(base, release.version + '-'))
  if (!directory) throw Error('Run the local checks before enabling paid model calls')
  const report = join(directory, reportFile)
  const record = live ? await json(report) : { buildId, version: release.version, commit: release.commit, checks: {} }
  assert.equal(record.buildId, buildId)
  let pending = Promise.resolve()
  const save = () => pending = pending.then(() => write(report, record))
  console.log('Acceptance evidence', directory)
  if (!live) {
    await write(join(directory, 'field-template.json'), fieldTemplate(buildId))
    await save()
    build.evidence = directory
    await write(join(root, '.runtime/p7', release.worktree ? 'last-preview.json' : 'last-build.json'), build)
  }
  const verified = join(build.job, 'verify')
  const source = join(verified, '知墨源码')
  const app = join(verified, '知墨')
  const extension = join(verified, 'qmd')
  if (live || recheck) {
    // Do not trust a previously extracted tree after an interruption or manual edits.
    const fresh = await mkdtemp(join(build.job, 'recheck-'))
    for (const [kind, name] of [['portable', '知墨'], ['qmd', 'qmd']]) {
      await unpack(join(build.output, release.accepted[kind].filename), join(fresh, name), name, join(verified, name))
    }
    const sources = join(fresh, '知墨源码')
    await unpack(join(build.output, release.accepted.source.filename), sources, '知墨源码')
    const clean = await json(join(sources, 'SOURCE.json'))
    for (const [name, sha256] of Object.entries(clean.files))
      assert.equal(await digest(join(source, name)), sha256, 'Test source changed: ' + name)
  }
  const envTest = { ...env, ZHIMO_DISABLE_QMD: '1', ZHIMO_TEST_PROGRAM: join(app, '程序'), ZHIMO_TEST_FROZEN_APP: app }
  envTest.ZHIMO_RELEASE_CACHE ??= join(root, '.runtime/p7/cache')
  for (const key of ['ZHIMO_DATA_DIR', 'ZHIMO_PORTABLE_ROOT', 'ZHIMO_INSTANCE_ID', 'NODE_OPTIONS', 'NODE_PATH']) delete envTest[key]
  const library = process.env.ZHIMO_WEB_LIBRARY && resolve(process.env.ZHIMO_WEB_LIBRARY)
  if (library && !live) envTest.ZHIMO_WEB_LIBRARY = library
  else delete envTest.ZHIMO_WEB_LIBRARY
  if (!live && process.env.ZHIMO_TEST_GGUF) envTest.ZHIMO_TEST_GGUF = resolve(process.env.ZHIMO_TEST_GGUF)
  const checks = record.checks
  const run = async (name, args, cwd = source, extras = {}) => {
    const started = Date.now()
    const filename = name + '-' + started + '.log'
    const log = join(directory, filename)
    const out = await open(log, 'wx')
    checks[name] = { status: 'running', filename }
    await save()
    console.log('Checking', name)
    let code
    try {
      const childEnv = { ...envTest, ...extras }
      if (paidChecks.includes(name)) {
        delete childEnv.ZHIMO_WEB_LIBRARY
        delete childEnv.ZHIMO_TEST_GGUF
      }
      const child = spawn(process.execPath, args, {
        cwd, windowsHide: true, env: childEnv, stdio: ['ignore', out.fd, out.fd],
      })
      const result = await once(child, 'close')
      code = result[0]
    } finally {
      await out.close()
      checks[name] = { status: code === 0 ? 'passed' : 'failed', filename, sha256: await digest(log), ms: Date.now() - started }
      await save()
    }
    console.log(name, checks[name].status, checks[name].ms + ' ms')
    return code === 0
  }
  async function paid() {
    if (release.worktree) throw Error('Paid verification requires a committed candidate')
    for (const name of ['tools/library/live-model.mjs', 'tools/library/p6-smoke.mjs', 'tools/release/onboarding.mjs'])
      assert.equal(await digest(join(root, name)), await digest(join(source, name)), 'Verification tool changed: ' + name)
    // Use the selected local service only from the user's trusted Studio tree.
    // The disposable application copies use the frozen package.
    checks.liveAgent = { status: 'pending' }
    if (await run('liveResearch', ['tools/release/onboarding.mjs', '--root', app, '--live'], root)) {
      await run('liveAgent', ['tools/library/p6-smoke.mjs', '--live'], root)
    }
  }
  async function offline() {
    await run('regression', ['--import', 'tsx', '--test', '--test-concurrency=2', '--test-reporter=spec', 'tests/*.test.ts'],
      source, library ? { ZHIMO_OFFLINE_STUDIO: root } : {})
    await run('portable', ['tools/release/portable.mjs', '--root', app, '--qmd', extension])
    await run('onboarding', ['tools/release/onboarding.mjs', '--root', app])
    await run('replay', ['--import', 'tsx', 'tools/library/p4-smoke.mjs', '--interrupt', '--verify-library'])
    await run('reading', ['tools/library/p5-smoke.mjs'])
    await run('agent', ['tools/library/p6-smoke.mjs'])
    if (library) await run('ten', ['--import', 'tsx', 'tools/library/p4-offline.mjs', library],
      source, { ZHIMO_OFFLINE_STUDIO: root })
    if (previous) await run('upgrade', ['tools/release/upgrade.mjs', '--previous', previous, '--root', app])
    for (const key of [...localChecks, ...paidChecks]) checks[key] ??= { status: 'pending' }
    await save()
  }
  // Independent disposable copies. Keep model calls sequential and opt-in.
  if (live) await paid()
  else if (includeLive) await Promise.all([offline(), paid()])
  else await offline()
  const selected = live ? paidChecks : includeLive ? [...localChecks, ...paidChecks] : localChecks
  const failed = selected.filter(key => checks[key]?.status === 'failed')
  if (failed.length) throw Error('Failed acceptance checks: ' + failed.join(', ') + '. See ' + directory)
}

function checkLog(key, text) {
  if (key === 'regression') {
    const count = name => Number(text.match(new RegExp('(?:^|\\n)[^\\w\\n]*' + name + ' (\\d+)\\s*(?=\\n|$)'))?.[1])
    assert.ok(count('pass') >= 231 && count('pass') === count('tests') &&
      ['fail', 'cancelled', 'skipped', 'todo'].every(name => count(name) === 0), 'Incomplete regression')
  } else if (key === 'onboarding' || key === 'liveResearch') {
    const results = text.split(/\r?\n/).filter(line => line.startsWith('{"mode"')).map(line => JSON.parse(line))
    assert.deepEqual(results.map(row => row.mode), ['light', 'deep'], 'Both onboarding paths are required')
    for (const row of results) {
      assert.equal(row.live, key === 'liveResearch', 'Incorrect model mode')
      assert.ok(row.runningMs > 0 && row.runningMs <= 180000 && row.tasks > 0 && row.chapters > 0 &&
        row.offlineBodyCitations > 0, 'Incomplete onboarding: ' + row.mode)
    }
  } else if (key === 'liveAgent') {
    assert.match(text, /Live rewrite, 2 notes and 1 highlight, undo OK/)
    assert.match(text, /Live history and saved work reopened without credentials/)
  }
}

async function verifySoak(evidence, release) {
  const path = name => join(evidence, 'soak', name)
  const rows = async file => (await readFile(path(file), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const soak = await json(path('result.json'))
  const { targets, totalMs } = plan(durationMinutes)
  assert.ok(soak.status === 'passed' && soak.fullRun === true && soak.mode === 'portable' &&
    soak.requestedMinutes === durationMinutes && soak.elapsedMs >= totalMs && soak.appVersion === release.version,
    'Incomplete two-hour acceptance')
  assert.equal(soak.portableInventorySha256, release.portableInventorySha256, 'Soak belongs to another build')
  assert.deepEqual(soak.networkEvents, [])
  const events = await rows('operations.jsonl'), samples = await rows('resources.jsonl')
  assert.equal(soak.resourceSamples, samples.length)
  const calculated = summarize({ fullRun: true, targets, totalMs, events, samples, issues: soak.issues,
    elapsedMs: soak.elapsedMs, persistence: !!soak.persistence })
  assert.equal(calculated.status, 'passed', 'Recorded operations or samples do not meet the two-hour targets')
  for (const [key, value] of Object.entries(calculated)) assert.deepEqual(soak[key], value, 'Soak summary mismatch: ' + key)
}

export async function verifyEvidence(evidence, buildId, release) {
  const report = await json(join(evidence, reportFile))
  assert.equal(report.buildId, buildId, 'Checks belong to another build')
  assert.equal(report.commit, release.commit)
  assert.equal(report.version, release.version)
  for (const key of [...localChecks, ...paidChecks]) {
    const check = report.checks[key]
    assert.equal(check?.status, 'passed', 'Incomplete check: ' + key)
    assert.match(check.filename, new RegExp('^' + key + '-[0-9]+[.]log$'))
    const file = join(evidence, check.filename)
    const meta = await lstat(file)
    assert.ok(meta.isFile() && meta.size > 0)
    assert.equal(await digest(file), check.sha256, 'Modified evidence: ' + key)
    checkLog(key, await readFile(file, 'utf8'))
  }
  const manual = await json(join(evidence, 'field.json'))
  assert.equal(manual.buildId, buildId, 'Field record belongs to another build')
  for (const name of observations) assert.equal(manual.observations?.[name], true, 'Incomplete field check: ' + name)
  for (const time of [manual.sampleStartMs, manual.importStartMs]) assert.ok(Number.isFinite(time) && time > 0 && time <= 180000, 'First use exceeded 180 seconds or was not measured')
  await verifySoak(evidence, release)
}

export async function promote({ candidate, evidence, version, destination }) {
  const { release, buildId } = await verifyArtifacts(candidate)
  assert.ok(!release.worktree && release.version === version && /^\d+\.\d+\.\d+$/.test(version), 'Final version required')
  await verifyEvidence(evidence, buildId, release)
  await mkdir(destination, { recursive: true })
  const output = await mkdtemp(join(destination, version + '-'))
  for (const name of [...contents(release).map(item => item.filename), 'release.json', 'SHA256SUMS.txt'])
    await copyFile(join(candidate, name), join(output, name))
  assert.equal((await verifyArtifacts(output)).buildId, buildId)
  // Raw logs and field notes stay in the local evidence directory.
  const proofs = {}
  for (const name of [reportFile, 'field.json', 'soak/result.json', 'soak/operations.jsonl', 'soak/resources.jsonl'])
    proofs[name] = await digest(join(evidence, name))
  await write(join(output, 'accepted.json'), { version, commit: release.commit, buildId, proofs })
  return output
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, previous: { type: 'string' } } })
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const build = await json(join(root, '.runtime/p7/last-build.json'))
  await recordChecks({ root, build, previous: values.previous && resolve(values.previous), live: values.live, recheck: true })
}
