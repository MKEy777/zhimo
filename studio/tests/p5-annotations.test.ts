import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import {
  annotationCounts,
  deleteAnnotations,
  hasAnnotations,
  noteSearchRows,
  registerAnnotations,
} from '../server/annotations/index.js'
import type { ReadingBundle } from '../shared/types.js'
import type {
  AnnotationExportDocument,
  AnnotationListResponse,
  AnnotationMutationResponse,
} from '../shared/annotations.js'

function createSyntheticBundle(id = 'group-b'): ReadingBundle {
  const base = sampleBundle()
  base.group.id = id
  base.group.title = '合成测试书组'
  base.group.sample = false
  base.group.chapters[0].blocks[0].text = '测试𠮷字符与组合e\u0301以及重复词：资本和资本。'
  base.group.chapters[0].blocks[0].terms = []
  base.group.chapters[0].blocks[0].citations = []
  return base
}

test('helpers safely return empty values on legacy DB without annotation tables and never start transactions', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.deepEqual(noteSearchRows(db, 'learning'), [])
    assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), false)
    assert.deepEqual(annotationCounts(db, 'learning'), { notes: 0, highlights: 0, trashed: 0 })
    assert.doesNotThrow(() => deleteAnnotations(db, 'learning'))

    // Even inside a caller transaction on a legacy DB, helpers must not fail.
    db.exec('BEGIN IMMEDIATE')
    assert.deepEqual(noteSearchRows(db, 'learning'), [])
    assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), false)
    assert.deepEqual(annotationCounts(db, 'learning'), { notes: 0, highlights: 0, trashed: 0 })
    deleteAnnotations(db, 'learning')
    db.exec('COMMIT')
  } finally {
    db.close()
  }
})

test('all created annotation tables start with annotation prefix and bundle is never mutated', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = sampleBundle()
  const snapshot = structuredClone(bundle)
  const getBundle = (id: string) => (id === bundle.group.id ? bundle : undefined)
  registerAnnotations(app, db, getBundle)

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]
  assert.ok(tables.length >= 4)
  for (const row of tables) {
    assert.ok(row.name.startsWith('annotation'), `unexpected table name: ${row.name}`)
  }

  const blockText = bundle.group.chapters[0].blocks[0].text
  const excerpt = '你自学弹琴'
  const res = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/annotations',
    payload: {
      opId: 'op-immut-1',
      kind: 'highlight',
      target: {
        kind: 'reader',
        chapterId: 'borrow',
        blockId: 'opening',
        from: 0,
        to: excerpt.length,
        text: excerpt,
      },
    },
  })
  assert.equal(res.statusCode, 201)
  assert.equal(blockText, bundle.group.chapters[0].blocks[0].text)
  assert.deepEqual(bundle, snapshot)
})

test('anchor validation covers reader, source, concept, block, independent, surrogate pairs and combining chars', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = createSyntheticBundle('synth')
  registerAnnotations(app, db, id => (id === 'synth' ? bundle : undefined))
  const text = bundle.group.chapters[0].blocks[0].text // '测试𠮷字符与组合e\u0301以及重复词：资本和资本。'
  const base = '/api/groups/synth/annotations'

  // Unknown group -> 404
  const unknownGroup = await app.inject({ method: 'GET', url: '/api/groups/nope/annotations' })
  assert.equal(unknownGroup.statusCode, 404)

  // Surrogate pair '𠮷' sits at UTF-16 indices 2..4. Splitting inside (2..3) must fail with 422.
  const splitSurrogate = await app.inject({
    method: 'POST',
    url: base,
    payload: {
      kind: 'highlight',
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'opening', from: 2, to: 3, text: text.slice(2, 3) },
    },
  })
  assert.equal(splitSurrogate.statusCode, 422)

  // Valid surrogate pair + combining mark selection succeeds.
  const validText = '𠮷字符与组合e\u0301'
  const validFrom = text.indexOf(validText)
  const validHighlight = await app.inject({
    method: 'POST',
    url: base,
    payload: {
      kind: 'highlight',
      color: 'yellow',
      target: {
        kind: 'reader',
        chapterId: 'borrow',
        blockId: 'opening',
        from: validFrom,
        to: validFrom + validText.length,
        text: validText,
      },
    },
  })
  assert.equal(validHighlight.statusCode, 201)
  const hlBody = validHighlight.json() as AnnotationMutationResponse
  assert.equal(hlBody.item.color, '#e6b64d')
  assert.equal(hlBody.item.anchor?.excerpt, validText)
  assert.equal(hlBody.item.anchor?.status, 'verified')
  assert.equal(hlBody.marks.length, 1)
  assert.equal(hlBody.marks[0].color, '#e6b64d')

  // Highlight without target -> 422
  const badHighlight = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'highlight', body: '无出处划线' },
  })
  assert.equal(badHighlight.statusCode, 422)

  // Text mismatch -> 422
  const badExcerpt = await app.inject({
    method: 'POST',
    url: base,
    payload: {
      kind: 'note',
      body: '记录',
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'opening', from: 0, to: 2, text: '不对' },
    },
  })
  assert.equal(badExcerpt.statusCode, 422)

  // Source text target -> 201
  const srcText = bundle.sources[0].blocks[0].text
  const srcQuote = '不如须臾之所学也'
  const srcFrom = srcText.indexOf(srcQuote)
  const sourceNote = await app.inject({
    method: 'POST',
    url: base,
    payload: {
      kind: 'note',
      body: '原著对比判断',
      tags: ['#学习', '  对比  ', '学习'],
      target: {
        kind: 'source',
        sourceId: bundle.sources[0].id,
        block: 0,
        from: srcFrom,
        to: srcFrom + srcQuote.length,
        text: srcQuote,
      },
    },
  })
  assert.equal(sourceNote.statusCode, 201)
  const srcItem = (sourceNote.json() as AnnotationMutationResponse).item
  assert.deepEqual(srcItem.tags, ['学习', '对比'])
  assert.equal(srcItem.anchor?.bookId, 'xun')
  assert.equal(srcItem.anchor?.status, 'verified')

  // Concept target -> 201
  const conceptNote = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'note', body: '词义理解', target: { kind: 'concept', conceptId: 'use' } },
  })
  assert.equal(conceptNote.statusCode, 201)
  assert.equal((conceptNote.json() as AnnotationMutationResponse).item.anchor?.conceptTitle, '善假于物')

  // Whole-block target -> 201
  const blockNote = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'note', body: '整段笔记', target: { kind: 'block', chapterId: 'teach', blockId: 'puzzle' } },
  })
  assert.equal(blockNote.statusCode, 201)
  assert.equal((blockNote.json() as AnnotationMutationResponse).item.anchor?.target.kind, 'block')

  // Independent note -> requires non-empty body
  const emptyIndependent = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'note', body: '   ', target: null },
  })
  assert.equal(emptyIndependent.statusCode, 422)

  const independent = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'note', body: '全书读后总评', tags: ['总评'], target: null },
  })
  assert.equal(independent.statusCode, 201)
  assert.equal((independent.json() as AnnotationMutationResponse).item.anchor, null)
})

test('highlight deduplication, overlapping marks, highlight deletion preserving notes, opId idempotency and 409 conflicts', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = sampleBundle()
  registerAnnotations(app, db, id => (id === 'learning' ? bundle : undefined))
  const base = '/api/groups/learning/annotations'
  const target = {
    kind: 'reader' as const,
    chapterId: 'borrow',
    blockId: 'opening',
    from: 0,
    to: 5,
    text: '你自学弹琴',
  }

  // Same selection + same color highlight twice -> deduplicates cleanly
  const h1 = await app.inject({ method: 'POST', url: base, payload: { kind: 'highlight', color: 'yellow', target } })
  assert.equal(h1.statusCode, 201)
  const h1Id = (h1.json() as AnnotationMutationResponse).item.id

  const h2 = await app.inject({ method: 'POST', url: base, payload: { kind: 'highlight', color: '#e6b64d', target } })
  assert.equal(h2.statusCode, 200)
  assert.equal((h2.json() as AnnotationMutationResponse).deduplicated, true)
  assert.equal((h2.json() as AnnotationMutationResponse).item.id, h1Id)

  // Overlapping green highlight -> allowed
  const hGreen = await app.inject({
    method: 'POST',
    url: base,
    payload: {
      kind: 'highlight',
      color: 'green',
      target: { ...target, from: 2, to: 10, text: bundle.group.chapters[0].blocks[0].text.slice(2, 10) },
    },
  })
  assert.equal(hGreen.statusCode, 201)

  // Multiple notes on the exact same selection -> allowed
  const n1 = await app.inject({
    method: 'POST',
    url: base,
    payload: { opId: 'note-op-1', kind: 'note', body: '第一条批注', target },
  })
  assert.equal(n1.statusCode, 201)
  const note1 = (n1.json() as AnnotationMutationResponse).item

  // Replay exact same create opId -> no duplicate created!
  const n1Replay = await app.inject({
    method: 'POST',
    url: base,
    payload: { opId: 'note-op-1', kind: 'note', body: '第一条批注', target },
  })
  assert.equal(n1Replay.statusCode, 200)
  assert.equal((n1Replay.json() as AnnotationMutationResponse).replayed, true)
  assert.equal((n1Replay.json() as AnnotationMutationResponse).item.id, note1.id)

  // Reusing same opId with different body -> 409
  const n1Mismatch = await app.inject({
    method: 'POST',
    url: base,
    payload: { opId: 'note-op-1', kind: 'note', body: '改动后的文本', target },
  })
  assert.equal(n1Mismatch.statusCode, 409)

  // Second note at exact same location -> succeeds with distinct ID
  const n2 = await app.inject({
    method: 'POST',
    url: base,
    payload: { kind: 'note', body: '第二条批注', target },
  })
  assert.equal(n2.statusCode, 201)
  assert.notEqual((n2.json() as AnnotationMutationResponse).item.id, note1.id)

  // Verify annotation_operation does NOT store raw note body copies
  const opRows = db.prepare('SELECT * FROM annotation_operation').all()
  assert.ok(!JSON.stringify(opRows).includes('第一条批注'))

  // Update note with opId + idempotent retry + 409 conflict on stale revision
  const u1 = await app.inject({
    method: 'PATCH',
    url: `${base}/${note1.id}`,
    payload: { opId: 'upd-1', revision: 1, body: '第一条批注（修订）', tags: ['重点'] },
  })
  assert.equal(u1.statusCode, 200)
  assert.equal((u1.json() as AnnotationMutationResponse).item.revision, 2)

  // Retry exact same update opId even though revision is now 2 -> replays cleanly (200)
  const u1Retry = await app.inject({
    method: 'PATCH',
    url: `${base}/${note1.id}`,
    payload: { opId: 'upd-1', revision: 1, body: '第一条批注（修订）', tags: ['重点'] },
  })
  assert.equal(u1Retry.statusCode, 200)
  assert.equal((u1Retry.json() as AnnotationMutationResponse).replayed, true)

  // Another client writes with stale revision 1 and new opId -> 409 with current record
  const conflict = await app.inject({
    method: 'PATCH',
    url: `${base}/${note1.id}`,
    payload: { opId: 'upd-2', revision: 1, body: '另一端修改' },
  })
  assert.equal(conflict.statusCode, 409)
  assert.equal(conflict.json().code, 'CONFLICT')
  assert.equal(conflict.json().current.body, '第一条批注（修订）')
  assert.equal(conflict.json().current.revision, 2)

  // Cannot trash a highlight (422) and cannot permanently delete an active note (409)
  const badTrashHl = await app.inject({
    method: 'POST',
    url: `${base}/${h1Id}/trash`,
    payload: { revision: 1 },
  })
  assert.equal(badTrashHl.statusCode, 422)

  const badHardDelNote = await app.inject({
    method: 'DELETE',
    url: `${base}/${note1.id}?revision=2`,
  })
  assert.equal(badHardDelNote.statusCode, 409)

  // Deleting the highlight removes ONLY that highlight and preserves both notes and their excerpts
  const delHl = await app.inject({ method: 'DELETE', url: `${base}/${h1Id}?revision=1` })
  assert.equal(delHl.statusCode, 200)
  const remaining = (await app.inject({ method: 'GET', url: base })).json() as AnnotationListResponse
  assert.equal(remaining.items.some(i => i.id === h1Id), false)
  const keptNote1 = remaining.items.find(i => i.id === note1.id)
  assert.ok(keptNote1)
  assert.equal(keptNote1.anchor?.excerpt, '你自学弹琴')
  assert.equal(keptNote1.anchor?.status, 'verified')
})

test('rewrite/undo protection with hasAnnotations, edited block validation, detach, trash/restore stale detection & reload', async t => {
  const db = new DatabaseSync(':memory:')
  const first = Fastify()
  t.after(async () => {
    await first.close()
    db.close()
  })

  const bundle = sampleBundle()
  const getBundle = registerReader(first, db, [bundle], (id, ch, bl) => hasAnnotations(db, id, ch, bl))
  registerAnnotations(first, db, getBundle)

  const opening = bundle.group.chapters[0].blocks[0]
  const originalText = opening.text
  const editedText = '你正在练习钢琴，卡在第一小节，左右手合奏时慢了半拍。'

  // 1. Add note on original text -> replace must be blocked with 409
  const created = await first.inject({
    method: 'POST',
    url: '/api/groups/learning/annotations',
    payload: {
      kind: 'note',
      body: '原段批注',
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: '你自学弹琴' },
    },
  })
  assert.equal(created.statusCode, 201)
  const noteA = (created.json() as AnnotationMutationResponse).item
  assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), true)

  const blockedReplace = await first.inject({
    method: 'POST',
    url: '/api/groups/learning/replace',
    payload: { chapterId: 'borrow', blockId: 'opening', original: originalText, replacement: editedText },
  })
  assert.equal(blockedReplace.statusCode, 409)

  // 2. Detach anchor -> preserves excerpt, allows replace!
  const detached = await first.inject({
    method: 'POST',
    url: `/api/groups/learning/annotations/${noteA.id}/detach`,
    payload: { revision: noteA.revision },
  })
  assert.equal(detached.statusCode, 200)
  assert.equal((detached.json() as AnnotationMutationResponse).item.anchor?.status, 'detached')
  assert.equal((detached.json() as AnnotationMutationResponse).item.anchor?.excerpt, '你自学弹琴')
  assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), false)

  const replaced = await first.inject({
    method: 'POST',
    url: '/api/groups/learning/replace',
    payload: { chapterId: 'borrow', blockId: 'opening', original: originalText, replacement: editedText },
  })
  assert.equal(replaced.statusCode, 200)
  assert.equal(replaced.json().text, editedText)

  // 3. Create note on the CURRENT edited text -> verified against edited block, blocks undo!
  const editedQuote = '练习钢琴'
  const editedFrom = editedText.indexOf(editedQuote)
  const onEdited = await first.inject({
    method: 'POST',
    url: '/api/groups/learning/annotations',
    payload: {
      kind: 'note',
      body: '改写后段落上的笔记',
      target: {
        kind: 'reader',
        chapterId: 'borrow',
        blockId: 'opening',
        from: editedFrom,
        to: editedFrom + editedQuote.length,
        text: editedQuote,
      },
    },
  })
  assert.equal(onEdited.statusCode, 201)
  const noteB = (onEdited.json() as AnnotationMutationResponse).item
  assert.equal(noteB.anchor?.status, 'verified')
  assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), true)

  const blockedUndo = await first.inject({
    method: 'POST',
    url: '/api/groups/learning/undo',
    payload: { chapterId: 'borrow', blockId: 'opening', original: editedText },
  })
  assert.equal(blockedUndo.statusCode, 409)

  // 4. Reload simulation: registerReader restores paragraph_edit BEFORE annotations verifies -> noteB stays verified!
  const second = Fastify()
  t.after(async () => {
    await second.close()
  })
  const getBundle2 = registerReader(second, db, [sampleBundle()], (id, ch, bl) => hasAnnotations(db, id, ch, bl))
  registerAnnotations(second, db, getBundle2)
  const reloadedB = await second.inject({ method: 'GET', url: `/api/groups/learning/annotations/${noteB.id}` })
  assert.equal(reloadedB.statusCode, 200)
  assert.equal(reloadedB.json().item.anchor.status, 'verified')

  // If checked against unedited base bundle directly, noteB must NOT falsely attach to base draft -> stale!
  const uneditedApp = Fastify()
  t.after(async () => {
    await uneditedApp.close()
  })
  const rawBase = sampleBundle()
  registerAnnotations(uneditedApp, db, id => (id === 'learning' ? rawBase : undefined))
  const staleCheck = await uneditedApp.inject({ method: 'GET', url: `/api/groups/learning/annotations/${noteB.id}` })
  assert.equal(staleCheck.json().item.anchor.status, 'stale')

  // 5. Trash noteB -> undo succeeds -> restore noteB transitions anchor to stale while preserving excerpt!
  const trashed = await second.inject({
    method: 'POST',
    url: `/api/groups/learning/annotations/${noteB.id}/trash`,
    payload: { revision: noteB.revision },
  })
  assert.equal(trashed.statusCode, 200)
  assert.equal(hasAnnotations(db, 'learning', 'borrow', 'opening'), false)

  const undone = await second.inject({
    method: 'POST',
    url: '/api/groups/learning/undo',
    payload: { chapterId: 'borrow', blockId: 'opening', original: editedText },
  })
  assert.equal(undone.statusCode, 200)

  const restored = await second.inject({
    method: 'POST',
    url: `/api/groups/learning/annotations/${noteB.id}/restore`,
    payload: { revision: (trashed.json() as AnnotationMutationResponse).item.revision },
  })
  assert.equal(restored.statusCode, 200)
  const restoredBody = restored.json() as AnnotationMutationResponse
  assert.equal(restoredBody.item.anchor?.status, 'stale')
  assert.equal(restoredBody.item.anchor?.excerpt, editedQuote)
  assert.equal(restoredBody.marks.some(m => m.id === noteB.id), false)

  // 6. Explicit reattach to verified text on restored base paragraph -> becomes verified again!
  const reattached = await second.inject({
    method: 'POST',
    url: `/api/groups/learning/annotations/${noteB.id}/reattach`,
    payload: {
      revision: restoredBody.item.revision,
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: '你自学弹琴' },
    },
  })
  assert.equal(reattached.statusCode, 200)
  assert.equal((reattached.json() as AnnotationMutationResponse).item.anchor?.status, 'verified')
  assert.equal((reattached.json() as AnnotationMutationResponse).marks.some(m => m.id === noteB.id), true)
})

test('privacy, trash, cross-group isolation, filtering, sorting, export and group deletion', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const groupA = sampleBundle()
  const groupB = createSyntheticBundle('group-b')
  const map = new Map<string, ReadingBundle>([
    [groupA.group.id, groupA],
    [groupB.group.id, groupB],
  ])
  registerAnnotations(app, db, id => map.get(id))

  const urlA = '/api/groups/learning/annotations'
  const urlB = '/api/groups/group-b/annotations'

  // Create normal note, normal highlight, private note, trashed note, trashed private note in Group A
  const pubNoteRes = await app.inject({
    method: 'POST',
    url: urlA,
    payload: {
      kind: 'note',
      body: '第一行观点\n第二行补充',
      tags: ['公开标签', '自学'],
      target: {
        kind: 'reader',
        chapterId: 'teach',
        blockId: 'role',
        from: 0,
        to: 8,
        text: groupA.group.chapters[1].blocks[1].text.slice(0, 8),
      },
    },
  })
  const pubNote = (pubNoteRes.json() as AnnotationMutationResponse).item

  const pubHlRes = await app.inject({
    method: 'POST',
    url: urlA,
    payload: {
      kind: 'highlight',
      color: 'green',
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: '你自学弹琴' },
    },
  })
  const pubHl = (pubHlRes.json() as AnnotationMutationResponse).item

  const privNoteRes = await app.inject({
    method: 'POST',
    url: urlA,
    payload: {
      kind: 'note',
      body: 'PRIVATE_SECRET_BODY_991',
      private: true,
      tags: ['PRIV_ONLY_TAG_991'],
      target: { kind: 'reader', chapterId: 'borrow', blockId: 'decision', from: 0, to: 4, text: '你可以再' },
    },
  })
  const privNote = (privNoteRes.json() as AnnotationMutationResponse).item

  const trashNoteRes = await app.inject({
    method: 'POST',
    url: urlA,
    payload: {
      kind: 'note',
      body: 'TRASHED_SECRET_BODY_882',
      tags: ['TRASH_ONLY_TAG_882'],
      target: null,
    },
  })
  const trashNote = (trashNoteRes.json() as AnnotationMutationResponse).item
  const trashedRes = await app.inject({
    method: 'POST',
    url: `${urlA}/${trashNote.id}/trash`,
    payload: { revision: trashNote.revision },
  })
  assert.equal(trashedRes.statusCode, 200)

  const privTrashRes = await app.inject({
    method: 'POST',
    url: urlA,
    payload: { kind: 'note', body: 'PRIVATE_TRASH_773', private: true, target: null },
  })
  const privTrash = (privTrashRes.json() as AnnotationMutationResponse).item
  await app.inject({
    method: 'POST',
    url: `${urlA}/${privTrash.id}/trash`,
    payload: { revision: privTrash.revision },
  })

  // Create note in Group B
  const bNoteRes = await app.inject({
    method: 'POST',
    url: urlB,
    payload: { kind: 'note', body: 'GROUP_B_ONLY_664', tags: ['B标签'], target: null },
  })
  const bNote = (bNoteRes.json() as AnnotationMutationResponse).item

  // 1. noteSearchRows strictly returns ONLY ordinary visible notes for that group
  const searchRowsA = noteSearchRows(db, 'learning')
  assert.equal(searchRowsA.length, 1)
  assert.equal(searchRowsA[0].id, pubNote.id)
  const searchDump = JSON.stringify(searchRowsA)
  assert.ok(!searchDump.includes('PRIVATE_SECRET_BODY_991'))
  assert.ok(!searchDump.includes('TRASHED_SECRET_BODY_882'))
  assert.ok(!searchDump.includes('PRIVATE_TRASH_773'))
  assert.ok(!searchDump.includes('GROUP_B_ONLY_664'))
  assert.ok(!searchDump.includes('你自学弹琴')) // highlight excluded

  // 2. Normal list & tags & marks must not leak private, trashed, or Group B content
  const normalList = (await app.inject({ method: 'GET', url: `${urlA}?scope=normal&sort=reading` })).json() as AnnotationListResponse
  const normalDump = JSON.stringify(normalList)
  assert.ok(!normalDump.includes('PRIVATE_SECRET_BODY_991'))
  assert.ok(!normalDump.includes('PRIV_ONLY_TAG_991'))
  assert.ok(!normalDump.includes('TRASHED_SECRET_BODY_882'))
  assert.ok(!normalDump.includes('TRASH_ONLY_TAG_882'))
  assert.ok(!normalDump.includes('GROUP_B_ONLY_664'))
  // Reading order puts chapter 0 (pubHl) before chapter 1 (pubNote)
  assert.deepEqual(normalList.items.map(i => i.id), [pubHl.id, pubNote.id])
  assert.deepEqual(normalList.marks.map(m => m.id), [pubHl.id, pubNote.id])

  // 3. Cross-group access is rejected with 404
  assert.equal((await app.inject({ method: 'GET', url: `${urlB}/${pubNote.id}` })).statusCode, 404)
  assert.equal(
    (await app.inject({ method: 'PATCH', url: `${urlB}/${pubNote.id}`, payload: { revision: 1, body: 'hack' } })).statusCode,
    404,
  )
  assert.equal((await app.inject({ method: 'DELETE', url: `${urlA}/${bNote.id}` })).statusCode, 404)

  // 4. Filter by book/chapter/color/tag
  const byBook = (await app.inject({ method: 'GET', url: `${urlA}?bookId=han` })).json() as AnnotationListResponse
  assert.deepEqual(byBook.items.map(i => i.id), [pubNote.id])
  const byColor = (await app.inject({ method: 'GET', url: `${urlA}?color=green` })).json() as AnnotationListResponse
  assert.deepEqual(byColor.items.map(i => i.id), [pubHl.id])
  const byTag = (await app.inject({ method: 'GET', url: `${urlA}?tag=${encodeURIComponent('公开标签')}` })).json() as AnnotationListResponse
  assert.deepEqual(byTag.items.map(i => i.id), [pubNote.id])

  // 5. Default export excludes private & trash even if private ID is explicitly listed without includePrivate!
  const mdDefault = await app.inject({
    method: 'POST',
    url: `${urlA}/export`,
    payload: { format: 'markdown', mode: 'selected', ids: [pubNote.id, privNote.id, trashNote.id] },
  })
  assert.equal(mdDefault.statusCode, 200)
  assert.ok(mdDefault.headers['content-type']?.includes('text/markdown'))
  assert.ok(mdDefault.body.includes('第一行观点\n第二行补充'))
  assert.ok(mdDefault.body.includes('#公开标签'))
  assert.ok(mdDefault.body.includes('本文件包含个人阅读笔记'))
  assert.ok(!mdDefault.body.includes('PRIVATE_SECRET_BODY_991'))
  assert.ok(!mdDefault.body.includes('TRASHED_SECRET_BODY_882'))

  // JSON export contains stable machine-readable address + offsets
  const jsonDefault = await app.inject({
    method: 'POST',
    url: `${urlA}/export`,
    payload: { format: 'json', mode: 'all' },
  })
  assert.equal(jsonDefault.statusCode, 200)
  const doc = jsonDefault.json() as AnnotationExportDocument
  assert.equal(doc.schemaVersion, 1)
  assert.equal(doc.includesPrivate, false)
  assert.equal(doc.count, 2)
  const exportedNote = doc.items.find(i => i.id === pubNote.id)
  assert.ok(exportedNote?.anchor)
  assert.equal(exportedNote.anchor.target.kind, 'reader')
  if (exportedNote.anchor.target.kind === 'reader') {
    assert.equal(exportedNote.anchor.target.from, 0)
    assert.equal(exportedNote.anchor.target.to, 8)
  }

  // Explicit private export includes private note and still excludes trashed private note
  const jsonPrivate = await app.inject({
    method: 'POST',
    url: `${urlA}/export`,
    payload: { format: 'json', mode: 'all', includePrivate: true, privateOnly: true },
  })
  assert.equal(jsonPrivate.statusCode, 200)
  const privDoc = jsonPrivate.json() as AnnotationExportDocument
  assert.equal(privDoc.includesPrivate, true)
  assert.equal(privDoc.count, 1)
  assert.equal(privDoc.items[0].body, 'PRIVATE_SECRET_BODY_991')

  // 6. Counts & isolated trash emptying
  assert.deepEqual(annotationCounts(db, 'learning'), { notes: 2, highlights: 1, trashed: 2 })
  const emptyOrdinary = await app.inject({
    method: 'POST',
    url: `${urlA}/trash/empty`,
    payload: { scope: 'trash' },
  })
  assert.equal(emptyOrdinary.statusCode, 200)
  assert.equal(emptyOrdinary.json().deletedCount, 1)
  // Private trash must still be intact!
  const privTrashList = (await app.inject({ method: 'GET', url: `${urlA}?scope=private_trash` })).json() as AnnotationListResponse
  assert.equal(privTrashList.items.length, 1)
  assert.equal(privTrashList.items[0].id, privTrash.id)

  // 7. deleteAnnotations inside caller transaction removes Group A without touching Group B
  db.exec('BEGIN IMMEDIATE')
  deleteAnnotations(db, 'learning')
  db.exec('COMMIT')
  assert.deepEqual(annotationCounts(db, 'learning'), { notes: 0, highlights: 0, trashed: 0 })
  assert.deepEqual(annotationCounts(db, 'group-b'), { notes: 1, highlights: 0, trashed: 0 })
})
