import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { NoteTarget } from '../shared/location.js'
import type { Paragraph, Passage, ReadingBundle } from '../shared/types.js'
import type { RewriteCandidate, RewritePreview, RewriteResult } from '../shared/workbench.js'
import {
  createAnnotation, deleteAnnotationPermanently, detachAnnotation, getAnnotation, listVerifiedMarks,
  reattachAnnotation, registerAnnotations, trashAnnotation, updateAnnotation,
} from '../server/annotations/index.js'
import { createCleanSnapshot } from '../server/backup/snapshot.js'
import { verifyAndPrepareRestoredDir } from '../server/backup/verify.js'
import { registerReader } from '../server/reader.js'
import { removeRewrites, replayRewrites } from '../server/rewrites/index.js'

const endpoint = '/api/groups/research'
const source = '原著比较证据；另一处是灵活检验。'
const old = { id: 'old-cite', sourceId: 'source', bookId: 'book', label: '原著位置', quote: '比较证据', block: 0, offset: 2 }
const evidence = { ...old, id: 'new-cite', quote: '灵活检验', offset: source.indexOf('灵活检验') }
const outside = { ...old, id: 'outside-cite', quote: '另一处', offset: source.indexOf('另一处') }

function p(id: string, text: string, citations: string[] = []): Paragraph {
  return { id, text, kind: 'p', terms: [], citations }
}

function fixture(): ReadingBundle {
  return {
    group: {
      id: 'research', title: '研究读本', description: '', sample: true, format: 'report',
      books: [{ id: 'book', title: '原著', author: '作者' }],
      concepts: [{ id: 'testing', title: '灵活检验', aliases: [], bookId: 'book', definition: '检验方法', citations: [], links: [] }],
      citations: { [old.id]: old, [outside.id]: outside },
      chapters: [
        { id: 'first', title: '正文', blocks: [
          { ...p('heading', '研究问题'), kind: 'h3' },
          { ...p('a', '前😀“另一处”｜重复重复与“比较证据”', [outside.id, old.id]), revised: true },
          p('b', '重写这里｜后缀'),
          p('c', '末段可另改'),
        ] },
        { id: 'second', title: '另一章', blocks: [p('d', '新的章节')] },
        { id: 'sources', title: '出处', blocks: [p('sources-1', '原著位置：“比较证据”', [old.id]),
          p('sources-2', '原著位置：“另一处”', [outside.id])] },
      ],
      topics: [{ chapterId: 'first', headingId: 'heading', section: '正文', question: '如何验证？',
        argumentIds: ['a'], hasGaps: false }],
    },
    sources: [{ id: 'source', title: '原著', bookId: 'book', blocks: [{ text: source, label: '第一行' }] }],
  }
}

function select(block: Paragraph, from = 0, to = block.text.length, chapterId = 'first'): Passage {
  return { chapterId, blockId: block.id, from, to, text: block.text.slice(from, to) }
}

function target(part: Passage): NoteTarget {
  return { kind: 'reader', ...part }
}

function replacement(bundle: ReadingBundle, split = false): RewriteCandidate {
  const [, a, b] = bundle.group.chapters[0].blocks
  return {
    range: { parts: [select(a, a.text.indexOf('重复')), select(b, 0, b.text.indexOf('｜'))] },
    evidence: [evidence],
    paragraphs: split ? [
      { text: '先讨论“灵活检验”。', citations: [evidence.id] },
      { text: '再补一段。', citations: [] },
      { text: '给出结论。', citations: [] },
    ] : [{ text: '讨论“灵活检验”并给出结论。', citations: [evidence.id] }],
  }
}

function setup(db: DatabaseSync, bundles = [fixture()], onInstall?: (bundle: ReadingBundle) => void) {
  const app = Fastify()
  const getBundle = registerReader(app, db, bundles, undefined, onInstall)
  registerAnnotations(app, db, getBundle)
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: endpoint + path, payload })
  async function preview(candidate: RewriteCandidate) {
    const response = await post('/rewrites/preview', candidate)
    assert.equal(response.statusCode, 200, response.body)
    return response.json<RewritePreview>()
  }
  const apply = (id: string, opId = randomUUID()) => post(`/rewrites/${id}/apply`, { opId })
  const undo = (id: string, opId = randomUUID()) => post(`/rewrites/${id}/undo`, { opId })
  return { app, getBundle, post, preview, apply, undo, bundle: getBundle('research')! }
}

test('半段合并原子更新引文、词卡、要点、进度与多锚点，撤销保留后续个人改动', async t => {
  const db = new DatabaseSync(':memory:')
  const { app, bundle, getBundle, apply, undo } = setup(db)
  t.after(async () => { await app.close(); db.close() })
  const [, a, b, c] = bundle.group.chapters[0].blocks
  const candidate = replacement(bundle)
  const from = candidate.range.parts[0].from
  const [before, inside, suffix] = [
    target(select(a, 0, from)), target(select(a, from + 2, from + 4)),
    target(select(b, candidate.range.parts[1].to)),
  ]
  const created = createAnnotation(db, bundle, {
    kind: 'note', body: '记两处', color: 'green', tags: ['研究'], targets: [before, inside, target(candidate.range.parts[1]), suffix],
  }).item
  const detached = createAnnotation(db, bundle, { kind: 'note', body: '会解除', target: inside }).item
  const highlight = createAnnotation(db, bundle, { kind: 'highlight', targets: [inside, target(candidate.range.parts[1])] }).item
  const prefixNote = createAnnotation(db, bundle, { kind: 'note', body: '只在前缀', target: before }).item
  const suffixNote = createAnnotation(db, bundle, { kind: 'note', body: '只在后缀', target: suffix }).item
  const secret = createAnnotation(db, bundle, { kind: 'note', body: '仅私密', private: true, target: inside }).item
  const trashed = createAnnotation(db, bundle, { kind: 'note', body: '回收站', target: inside }).item
  trashAnnotation(db, bundle, trashed.id, { revision: trashed.revision })

  const oldProgress = { chapterId: 'first', blockId: 'b', offset: b.text.length - 1, percent: 71 }
  assert.equal((await app.inject({ method: 'PUT', url: endpoint + '/progress', payload: oldProgress })).statusCode, 200)
  const preview = getBundle.preview('research', candidate)
  assert.deepEqual([preview.notes, preview.highlights, preview.terms], [2, 1, 1])
  assert.equal(preview.blocked, undefined)
  assert.equal(bundle.group.chapters[0].blocks[1], a)
  const opId = randomUUID()
  const adopted = await apply(preview.id, opId)
  assert.equal(adopted.statusCode, 200, adopted.body)
  const { revisionId, group } = adopted.json<RewriteResult>()
  const merged = group.chapters[0].blocks[1]
  assert.equal(group.chapters[0].blocks[2].id, c.id)
  assert.equal(merged.text, a.text.slice(0, from) + candidate.paragraphs[0].text + '｜后缀')
  assert.equal(merged.rewriteId, revisionId)
  assert.equal(merged.revised, undefined)
  assert.deepEqual(merged.citations, [outside.id, evidence.id])
  assert.deepEqual(merged.terms.map(term => merged.text.slice(term.from, term.to)), ['灵活检验'])
  assert.deepEqual(group.topics?.[0].argumentIds, [merged.id])
  assert.deepEqual(Object.keys(group.citations).sort(), [evidence.id, outside.id].sort())
  assert.deepEqual(group.chapters[2].blocks.map(row => row.citations[0]), [outside.id, evidence.id])
  assert.deepEqual(group.progress, { ...oldProgress, blockId: merged.id, offset: merged.text.length - 1 })
  assert.equal((await apply(preview.id, opId)).json<RewriteResult>().revisionId, revisionId)
  assert.equal((await apply(preview.id)).statusCode, 409)

  const nowNote = getAnnotation(db, bundle, created.id).item
  assert.deepEqual(nowNote.anchors?.map(anchor => [anchor.status, anchor.atEnd ?? false, anchor.excerpt]),
    [['verified', false, a.text.slice(0, from)], ['verified', true, '重复'],
      ['verified', true, '重写这里'], ['verified', false, '｜后缀']])
  const marks = listVerifiedMarks(db, bundle).marks
  assert.equal(marks.filter(mark => mark.id === created.id).length, 3)
  assert.deepEqual(marks.filter(mark => mark.id === highlight.id).map(mark => [mark.atEnd, mark.from, mark.to]),
    [[true, merged.text.length, merged.text.length]])
  assert.deepEqual(marks.filter(mark => mark.id === prefixNote.id || mark.id === suffixNote.id)
    .map(mark => [mark.atEnd, mark.blockId, merged.text.slice(mark.from, mark.to)]),
    [[undefined, merged.id, a.text.slice(0, from)], [undefined, merged.id, '｜后缀']])
  assert.ok(!marks.some(mark => mark.id === secret.id || mark.id === trashed.id))
  assert.equal(getAnnotation(db, bundle, secret.id).item.anchor?.atEnd, true)
  assert.equal(getAnnotation(db, bundle, trashed.id).item.anchor?.atEnd, true)

  updateAnnotation(db, bundle, created.id, { revision: nowNote.revision, body: '采纳后编辑', tags: ['新标签'] })
  detachAnnotation(db, bundle, detached.id, { revision: getAnnotation(db, bundle, detached.id).item.revision })
  deleteAnnotationPermanently(db, bundle, highlight.id)
  const added = createAnnotation(db, bundle, {
    kind: 'note', body: '采纳后新增',
    targets: [target(select(merged, from, from + 2)), target(select(merged, merged.text.length - 2))],
  }).item
  const undoId = randomUUID()
  db.exec(`CREATE TRIGGER fail_undo BEFORE INSERT ON rewrite_operation WHEN NEW.action = 'undo' BEGIN
    SELECT RAISE(ABORT, 'test failure after undo writes');
  END`)
  assert.equal((await undo(revisionId, undoId)).statusCode, 500)
  assert.equal(bundle.group.chapters[0].blocks[1].rewriteId, revisionId)
  assert.equal(db.prepare('SELECT undone_at FROM rewrite_revision WHERE id = ?').get(revisionId)?.undone_at, null)
  assert.equal(getAnnotation(db, bundle, created.id).item.anchor?.target.kind, 'reader')
  db.exec('DROP TRIGGER fail_undo')
  const undone = await undo(revisionId, undoId)
  assert.equal(undone.statusCode, 200, undone.body)
  assert.deepEqual(undone.json<RewriteResult>().group.progress, oldProgress)
  assert.equal(undone.json<RewriteResult>().group.chapters[0].blocks[1].revised, true)
  assert.deepEqual(bundle.group.topics?.[0].argumentIds, ['a'])
  assert.ok(bundle.group.chapters[2].blocks.some(block => block.id === 'sources-1'))
  const restored = getAnnotation(db, bundle, created.id).item
  assert.equal(restored.body, '采纳后编辑')
  assert.deepEqual(restored.tags, ['新标签'])
  assert.deepEqual(restored.anchors?.map(anchor => anchor.target), created.anchors?.map(anchor => anchor.target))
  assert.equal(getAnnotation(db, bundle, detached.id).item.anchor?.status, 'detached')
  assert.throws(() => getAnnotation(db, bundle, highlight.id))
  assert.deepEqual(getAnnotation(db, bundle, added.id).item.anchors?.map(anchor => [anchor.atEnd, anchor.excerpt]),
    [[true, merged.text.slice(from, from + 2)], [undefined, '后缀']])
  assert.equal((await undo(revisionId, undoId)).json<RewriteResult>().revisionId, revisionId)
  assert.equal((await undo(revisionId, opId)).statusCode, 409)
})

test('独立版本共享引文时可独立撤销，恢复消失的出处并保护其编号', async t => {
  function sharedFixture() {
    const bundle = fixture()
    bundle.group.chapters[0].blocks[3].citations = [old.id]
    return bundle
  }
  const db = new DatabaseSync(':memory:')
  const { app, bundle, preview, apply, undo, post } = setup(db, [sharedFixture()])
  t.after(async () => { await app.close(); db.close() })
  const first = await preview(replacement(bundle))
  assert.equal((await apply(first.id)).statusCode, 200)
  assert.ok(bundle.group.citations[old.id])
  const block = bundle.group.chapters[0].blocks.at(-1)!
  const candidate: RewriteCandidate = {
    range: { parts: [select(block)] }, paragraphs: [{ text: '另一个有据论点', citations: [evidence.id] }],
  }
  const second = await preview(candidate)
  assert.equal((await apply(second.id)).statusCode, 200)
  assert.equal(bundle.group.citations[old.id], undefined)
  const following = bundle.group.chapters[0].blocks.at(-1)!
  assert.equal((await post('/rewrites/preview', {
    range: { parts: [select(following)] },
    paragraphs: [{ text: '试图占用旧引文编号', citations: [old.id] }],
    evidence: [{ ...evidence, id: old.id }],
  })).statusCode, 422)
  assert.equal((await undo(first.id)).statusCode, 200)
  assert.deepEqual(bundle.group.citations[old.id], old)
  assert.equal(bundle.group.chapters[0].blocks.at(-1)?.rewriteId, second.id)
  assert.ok(bundle.group.chapters[2].blocks.some(row => row.id === 'sources-1'))
  const replayed = sharedFixture()
  replayRewrites(db, replayed)
  assert.deepEqual(replayed.group, bundle.group)
  assert.equal((await undo(second.id)).statusCode, 200)
  assert.equal(bundle.group.citations[evidence.id], undefined)
})

test('连续性、UTF-16、逐字引文、归属和越界错误，以及过期预览均被拦截', async t => {
  const db = new DatabaseSync(':memory:')
  const { app, bundle, post, preview, apply } = setup(db, [fixture(), { ...fixture(), group: { ...fixture().group, id: 'other' } }])
  t.after(async () => { await app.close(); db.close() })
  const [heading, a, b, c] = bundle.group.chapters[0].blocks
  const d = bundle.group.chapters[1].blocks[0]
  const candidate = replacement(bundle, true)
  for (const parts of [[select(b), select(a)], [select(a), select(c)], [select(a, 2, 3)],
    [select(a, 0, a.text.length - 1), select(b)], [select(a), select(b, 1)]]) {
    assert.equal((await post('/rewrites/preview', { ...candidate, range: { parts } })).statusCode, 422)
  }
  for (const bad of [{ ...evidence, bookId: 'bad' }, { ...evidence, block: 2 },
    { ...evidence, offset: source.length }, { ...evidence, quote: '错误摘录' }]) {
    assert.equal((await post('/rewrites/preview', { ...candidate, evidence: [bad] })).statusCode, 422)
  }
  const cross = await preview({ ...candidate, range: { parts: [select(c), select(d, 0, d.text.length, 'second')] } })
  assert.match(cross.blocked!, /跨章节/)
  assert.equal(cross.citationIssues, undefined)
  assert.equal((await apply(cross.id)).statusCode, 409)
  const special = await preview({ ...candidate, range: { parts: [select(heading)] } })
  assert.match(special.blocked!, /特殊排版/)
  const mismatch = await preview({ ...candidate, paragraphs: [{ text: '作者指出“没有原话”。', citations: [evidence.id] }] })
  assert.match(mismatch.blocked!, /逐字/)
  assert.deepEqual(mismatch.citationIssues, [{ paragraph: 1, quote: '没有原话' }])
  assert.equal((await apply(mismatch.id)).statusCode, 409)
  const edge = await preview({ range: { parts: [select(a, a.text.indexOf('证据'))] },
    paragraphs: [{ text: '未查到”', citations: [old.id] }] })
  assert.match(edge.blocked!, /逐字/)
  assert.deepEqual(edge.citationIssues, [{ paragraph: 1 }])
  assert.deepEqual(mismatch.paragraphs[0].citations, [])
  const unsupported = await preview({ ...candidate, paragraphs: [{ text: '作者指出“範疇不同”。', citations: [] }] })
  assert.match(unsupported.blocked!, /逐字/)

  const valid = await preview(candidate)
  const wrongGroup = await app.inject({ method: 'POST', url: `/api/groups/other/rewrites/${valid.id}/apply`, payload: { opId: randomUUID() } })
  assert.equal(wrongGroup.statusCode, 409)
  createAnnotation(db, bundle, { kind: 'note', body: '预览后创建', target: target(candidate.range.parts[0]) })
  assert.equal((await apply(valid.id)).statusCode, 409)
  const expired = await preview(candidate)
  db.prepare('UPDATE rewrite_preview SET created_at = 0 WHERE id = ?').run(expired.id)
  assert.equal((await apply(expired.id)).statusCode, 409)
  assert.equal((await post(`/rewrites/${expired.id}/apply`, { opId: 'not-a-uuid' })).statusCode, 422)
  const fresh = await preview(candidate)
  const result = await apply(fresh.id)
  assert.equal(result.statusCode, 200, result.body)
  const parts = result.json<RewriteResult>().group.chapters[0].blocks
  assert.equal(parts.filter(row => row.rewriteId === fresh.id).length, 3)
  assert.match(parts[3].text, /｜后缀$/)
})

test('故障注入回滚、进程重启、活跃版本重放、依赖逆序和 P5 单段本地版本', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zhimo-rewrite-'))
  const filename = join(dir, 'test.sqlite')
  let db = new DatabaseSync(filename)
  let runtime = setup(db)
  t.after(async () => {
    await runtime.app.close()
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const c = runtime.bundle.group.chapters[0].blocks[3]
  const edit = { chapterId: 'first', blockId: 'c', original: c.text, replacement: '已有本地单段改写' }
  assert.equal((await runtime.post('/replace', edit)).statusCode, 200)
  const [, a, b] = runtime.bundle.group.chapters[0].blocks
  const note = createAnnotation(db, runtime.bundle, { kind: 'note', body: '事务回归', target: target(select(b)) }).item
  const progress = { chapterId: 'first', blockId: b.id, offset: 2, percent: 40 }
  await runtime.app.inject({ method: 'PUT', url: endpoint + '/progress', payload: progress })
  const candidate = replacement(runtime.bundle, true)
  const first = await runtime.preview(candidate)
  const opId = randomUUID()
  db.exec(`CREATE TRIGGER fail_rewrite BEFORE INSERT ON rewrite_operation BEGIN
    SELECT RAISE(ABORT, 'test failure after anchor and progress writes');
  END`)
  assert.equal((await runtime.apply(first.id, opId)).statusCode, 500)
  assert.equal(runtime.bundle.group.chapters[0].blocks[1], a)
  assert.deepEqual(getAnnotation(db, runtime.bundle, note.id).item, note)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rewrite_revision').get()?.n, 0)
  assert.equal(db.prepare('SELECT applied_revision_id FROM rewrite_preview').get()?.applied_revision_id, null)
  assert.deepEqual(runtime.bundle.group.progress, progress)
  db.exec('DROP TRIGGER fail_rewrite')
  await runtime.app.close()
  db.close()

  db = new DatabaseSync(filename)
  let installedAfterLegacy = false
  runtime = setup(db, [fixture()], bundle => {
    installedAfterLegacy = bundle.group.chapters[0].blocks.at(-1)?.text === edit.replacement
  })
  assert.ok(installedAfterLegacy)
  const applyAfterRestart = await runtime.apply(first.id, opId)
  assert.equal(applyAfterRestart.statusCode, 200, applyAfterRestart.body)
  const legacyBlock = runtime.bundle.group.chapters[0].blocks.at(-1)!
  const disjoint = await runtime.preview({
    range: { parts: [select(legacyBlock)] }, paragraphs: [{ text: '在旧本地版本上另改。', citations: [] }],
  })
  assert.equal((await runtime.apply(disjoint.id)).statusCode, 200)
  const block = runtime.bundle.group.chapters[0].blocks[2]
  const overlapping = await runtime.preview({
    range: { parts: [select(block)] }, paragraphs: [{ text: '再次改写中段。', citations: [] }],
  })
  assert.equal((await runtime.apply(overlapping.id)).statusCode, 200)
  assert.equal((await runtime.undo(first.id)).statusCode, 409)
  await runtime.app.close()
  db.close()

  db = new DatabaseSync(filename)
  runtime = setup(db)
  assert.equal(runtime.bundle.group.chapters[0].blocks[2].rewriteId, overlapping.id)
  assert.equal((await runtime.apply(first.id, opId)).json<RewriteResult>().revisionId, first.id)
  assert.equal((await runtime.undo(overlapping.id)).statusCode, 200)
  assert.equal((await runtime.undo(first.id)).statusCode, 200)
  assert.equal(runtime.bundle.group.chapters[0].blocks.at(-1)?.rewriteId, disjoint.id)
  assert.equal((await runtime.undo(disjoint.id)).statusCode, 200)
  assert.equal(runtime.bundle.group.chapters[0].blocks.at(-1)?.edited, true)
  assert.equal((await runtime.post('/undo', { ...edit, original: edit.replacement })).json<Paragraph>().text, c.text)
  const restored = fixture()
  replayRewrites(db, restored)
  assert.ok(restored.group.chapters.every(ch => ch.blocks.every(row => !row.rewriteId)))
  removeRewrites(db, 'research')
  for (const table of ['rewrite_preview', 'rewrite_revision', 'rewrite_operation']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0)
  }
})

test('净化备份只复制已采纳版本和操作回执，恢复预检先重放正文再检查段尾锚点', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zhimo-rewrite-backup-'))
  const dataDir = join(dir, 'live')
  const restoredDir = join(dir, 'restored')
  mkdirSync(dataDir)
  writeFileSync(join(dataDir, 'legacy.json'), JSON.stringify([fixture()]))
  const db = new DatabaseSync(join(dataDir, 'studio.sqlite3'))
  const runtime = setup(db)
  t.after(async () => { await runtime.app.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  const candidate = replacement(runtime.bundle)
  const note = createAnnotation(db, runtime.bundle, {
    kind: 'note', body: '备份回归', targets: [target(candidate.range.parts[1]), target(select(runtime.bundle.group.chapters[0].blocks[3]))],
  }).item
  const preview = await runtime.preview(candidate)
  const opId = randomUUID()
  assert.equal((await runtime.apply(preview.id, opId)).statusCode, 200)
  const pendingBlock = runtime.bundle.group.chapters[1].blocks[0]
  const pending = await runtime.preview({
    range: { parts: [select(pendingBlock, 0, pendingBlock.text.length, 'second')] },
    paragraphs: [{ text: '未采纳的内容', citations: [] }],
  })

  await createCleanSnapshot(db, dataDir, restoredDir)
  const restoredDb = new DatabaseSync(join(restoredDir, 'studio.sqlite3'))
  let restoredApp: typeof runtime.app | undefined
  try {
    assert.equal(restoredDb.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'rewrite_preview'").get(), undefined)
    assert.equal(restoredDb.prepare('SELECT COUNT(*) AS n FROM rewrite_operation').get()?.n, 1)
    const checked = await verifyAndPrepareRestoredDir(restoredDir)
    assert.equal(checked.invalidPositions, 0)
    assert.deepEqual(checked.unlocatableAnnotations, [])
    const restored = setup(restoredDb)
    restoredApp = restored.app
    assert.deepEqual(getAnnotation(restoredDb, restored.bundle, note.id).item.anchors?.map(anchor => [anchor.status, anchor.atEnd]),
      [['verified', true], ['verified', undefined]])
    assert.equal((await restored.apply(preview.id, opId)).statusCode, 200)
    assert.equal((await restored.apply(pending.id)).statusCode, 409)
    const current = getAnnotation(restoredDb, restored.bundle, note.id).item
    const untouched = restored.bundle.group.chapters[0].blocks.at(-1)!
    reattachAnnotation(restoredDb, restored.bundle, note.id, { revision: current.revision, target: target(select(untouched, 0, 2)) })
    assert.equal((await restored.undo(preview.id)).statusCode, 200)
    assert.deepEqual(getAnnotation(restoredDb, restored.bundle, note.id).item.anchors?.map(anchor => anchor.target),
      [target(select(untouched, 0, 2))])
  } finally {
    await restoredApp?.close()
    restoredDb.close()
  }
})
