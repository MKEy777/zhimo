import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, lstat, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { digest, files } from './archive.mjs'
import { sandbox, start } from './test-app.mjs'

const { values } = parseArgs({ options: { previous: { type: 'string' }, root: { type: 'string' } } })
if (!values.previous || !values.root) {
  throw Error('Usage: node tools/release/upgrade.mjs --previous <unpacked old 知墨> --root <unpacked new 知墨>')
}
assert.ok(process.platform === 'win32' && process.arch === 'x64', 'Run this test on Windows x64')

async function candidate(path) {
  const root = await realpath(path)
  for (const name of ['资料', '扩展/qmd']) {
    await assert.rejects(lstat(join(root, name)), { code: 'ENOENT' }, 'Use a pristine base package')
  }
  assert.ok((await lstat(join(root, '知墨.exe'))).isFile(), 'Missing launcher')
  const manifest = JSON.parse(await readFile(join(root, '程序', 'manifest.json'), 'utf8'))
  assert.equal(manifest.app, 'zhimo-studio')
  assert.ok(typeof manifest.version === 'string' && manifest.version.length > 0, 'Missing package version')
  return { root, version: manifest.version, worktree: manifest.worktree }
}

const [previous, next] = await Promise.all([candidate(values.previous), candidate(values.root)])
assert.notEqual(previous.version, next.version, 'Pass two different Studio versions')
const tempRoot = await realpath(tmpdir())

const sample = 'groups/learning'
const annotations = sample + '/annotations'
const prefs = { version: 1, readingPreferences: { size: 23, theme: 'night' }, recentGroup: 'learning' }
const rewritten = '韩愈说老师能帮助解惑。练琴时，朋友指出了左手为什么慢了半拍。'
const noteText = '核对例句后补记：先说清哪里卡住。'
const laterText = '采纳改写后补记：换一小节试试。'
const anchors = item => item.anchors.map(anchor => anchor.target)
const update = (app, path, body, method = 'POST') => app.api(path, {
  method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, redirect: 'error',
})

async function withApp(root, version, exercise) {
  const app = await start(root)
  try {
    assert.equal(app.health.appVersion, version)
    const groups = await app.api('groups', { redirect: 'error' })
    assert.deepEqual(groups.map(({ id, sample }) => ({ id, sample })), [{ id: 'learning', sample: true }],
      'Expected only the built-in public sample')
    return await exercise(app)
  } finally {
    await app.stop()
  }
}

async function state(app) {
  const response = await app.request(sample, { redirect: 'error' })
  assert.ok(response.ok)
  const library = response.headers.get('x-zhimo-library')
  assert.match(library, /^[a-f0-9-]+:original$/)
  const { chapters, citations, progress } = await response.json()
  const settings = await app.api('reading-preferences', { redirect: 'error' })
  const { items, marks, total } = await app.api(annotations, { redirect: 'error' })
  return { library, chapters, citations, progress, settings, items, marks, total }
}

async function seed(app) {
  const { chapters, citations } = await app.api(sample, { redirect: 'error' })
  const chapter = chapters.find(chapter => chapter.id === 'teach')
  assert.deepEqual(chapter.blocks.slice(0, 2).map(block => block.id), ['puzzle', 'role'])
  const parts = chapter.blocks.slice(0, 2).map(({ id, text }) => ({
    chapterId: chapter.id, blockId: id, from: 0, to: text.length, text,
  }))
  const progress = { chapterId: chapter.id, blockId: parts[1].blockId, offset: 8, percent: 43 }
  assert.deepEqual(await update(app, sample + '/progress', progress, 'PUT'), progress)
  assert.deepEqual(await update(app, 'reading-preferences', prefs, 'PUT'), prefs)
  const { item: note } = await update(app, annotations, {
    kind: 'note', body: '初读笔记：先找出弹错的地方。', target: { kind: 'reader', ...parts[0] }, opId: randomUUID(),
  })
  const { item: highlight } = await update(app, annotations, {
    kind: 'highlight', targets: parts.map(part => ({ kind: 'reader', ...part })), opId: randomUUID(),
  })
  assert.deepEqual([note.kind, highlight.kind], ['note', 'highlight'])
  const preview = await update(app, sample + '/rewrites/preview', {
    range: { parts }, paragraphs: [{ text: rewritten, citations: ['ask'] }],
  })
  assert.equal(preview.blocked, undefined)
  assert.deepEqual([preview.notes, preview.highlights], [1, 1])
  const { revisionId, group } = await update(app, sample + '/rewrites/' + preview.id + '/apply', { opId: randomUUID() })
  const block = group.chapters.find(row => row.id === chapter.id).blocks[0]
  assert.equal(block.rewriteId, revisionId)
  assert.equal(block.text, rewritten)
  assert.equal(group.progress.blockId, block.id)
  const adopted = await state(app)
  const movedNote = adopted.items.find(item => item.id === note.id)
  await update(app, annotations + '/' + note.id, {
    revision: movedNote.revision, body: noteText, tags: ['升级验收'], opId: randomUUID(),
  }, 'PATCH')
  const { item: later } = await update(app, annotations, {
    kind: 'note', body: laterText, opId: randomUUID(),
    target: { kind: 'reader', chapterId: chapter.id, blockId: block.id, from: 0, to: 2, text: block.text.slice(0, 2) },
  })
  const saved = await state(app)
  assert.equal(saved.total, 3)
  for (const item of [note, highlight]) {
    assert.ok(saved.marks.some(mark => mark.id === item.id && mark.blockId === block.id && mark.atEnd))
  }
  console.log('Saved and checked the old version edits, reading position, preferences and three annotations')
  return { chapters, citations, progress, revisionId, note, highlight, later, saved }
}

async function undoOnUpgrade(app, old) {
  assert.deepEqual(await state(app), old.saved, 'The new version must load all copied records before undo')
  const undo = sample + '/rewrites/' + old.revisionId + '/undo'
  const operation = { opId: randomUUID() }
  const result = await update(app, undo, operation)
  assert.equal(result.revisionId, old.revisionId)
  assert.deepEqual(await update(app, undo, operation), result, 'Retrying the same undo is idempotent')
  const restored = await state(app)
  assert.deepEqual(restored.chapters, old.chapters)
  assert.deepEqual(restored.citations, old.citations)
  assert.deepEqual(restored.progress, old.progress)
  assert.deepEqual(restored.settings, prefs)
  assert.equal(restored.total, 3)
  const note = restored.items.find(item => item.id === old.note.id)
  const highlight = restored.items.find(item => item.id === old.highlight.id)
  const later = restored.items.find(item => item.id === old.later.id)
  assert.deepEqual(anchors(note), anchors(old.note))
  assert.deepEqual(anchors(highlight), anchors(old.highlight))
  assert.equal(note.body, noteText)
  assert.deepEqual(note.tags, ['升级验收'])
  assert.equal(later.body, laterText)
  assert.equal(later.anchor.excerpt, old.later.anchor.excerpt)
  for (const item of [note, highlight, later]) {
    assert.ok(item.anchors.every(anchor => anchor.status === 'verified'))
    assert.ok(restored.marks.some(mark => mark.id === item.id), 'Annotation stays visible in reader marks')
  }
  console.log('Upgraded and undid the old revision, restoring source citations, progress and annotation anchors')
  return { restored, bootId: app.health.bootId }
}

async function inventory(root) {
  return Object.fromEntries(await Promise.all(files(root).map(async name => [name, await digest(join(root, name))])))
}

let oldRoot, newRoot
try {
  console.log('Testing isolated copies of', previous.version, 'and', next.version)
  oldRoot = await sandbox(previous.root, '知墨 旧版回退')
  newRoot = await sandbox(next.root, '知墨 新版升级')
  const old = await withApp(oldRoot, previous.version, seed)
  const oldData = join(oldRoot, '资料')
  const newData = join(newRoot, '资料')
  const original = await inventory(oldData)
  assert.ok(original['studio.sqlite3'])
  await cp(oldData, newData, { recursive: true, force: false, errorOnExist: true })
  assert.deepEqual(await inventory(newData), original, 'Copied the entire stopped data directory')
  const upgraded = await withApp(newRoot, next.version, app => undoOnUpgrade(app, old))
  await withApp(newRoot, next.version, async app => {
    assert.notEqual(app.health.bootId, upgraded.bootId)
    assert.deepEqual(await state(app), upgraded.restored, 'Undo and annotations must survive the new version restart')
  })
  assert.deepEqual(await inventory(oldData), original, 'The old copy changed during upgrade')
  await withApp(oldRoot, previous.version, async app => {
    assert.deepEqual(await state(app), old.saved, 'Returning to the untouched old copy must load the original data')
  })
  console.log(JSON.stringify({
    previous: previous.version, next: next.version, preview: next.worktree === true,
    annotations: old.saved.total, originalFiles: Object.keys(original).length,
    undoPersistedAfterRestart: true, oldCopyReopened: true,
  }))
} finally {
  for (const root of [newRoot, oldRoot].filter(Boolean)) {
    const directory = await realpath(dirname(root))
    assert.equal(dirname(directory).toLowerCase(), tempRoot.toLowerCase())
    assert.ok(basename(directory).startsWith('zm-'), 'Expected a test-app sandbox')
    await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 })
  }
}
