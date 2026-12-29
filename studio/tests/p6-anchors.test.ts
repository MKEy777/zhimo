import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { AnnotationListResponse, AnnotationMutationResponse } from '../shared/annotations.js'
import type { NoteTarget } from '../shared/location.js'
import {
  createAnnotation, deleteAnnotations, ensureAnnotationTables, getAnnotation, noteSearchRows,
  registerAnnotations, updateAnnotation, withTransaction,
} from '../server/annotations/index.js'
import { digestText } from '../server/annotations/verify.js'
import { sampleBundle } from '../server/sample.js'

const base = '/api/groups/learning/annotations'

function setup(db: DatabaseSync) {
  const bundle = sampleBundle()
  const [chapter, next] = bundle.group.chapters
  const first = chapter.blocks[0]
  const second = next.blocks[0]
  function target(chapterId: string, blockId: string, value: string): Extract<NoteTarget, { kind: 'reader' }> {
    return { kind: 'reader', chapterId, blockId, from: 0, to: 4, text: value.slice(0, 4) }
  }
  const a = target(chapter.id, first.id, first.text)
  const b = target(next.id, second.id, second.text)
  const app = Fastify()
  registerAnnotations(app, db, id => id === bundle.group.id ? bundle : undefined)
  return { app, bundle, a, b, first, next }
}

test('多位置笔记和划线兼容旧首项，分栏检索、导出、解除、重挂及删除覆盖所有锚点', async t => {
  const db = new DatabaseSync(':memory:')
  const { app, bundle, a, b, next } = setup(db)
  t.after(async () => { await app.close(); db.close() })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload })
  const note = (await post(base, { kind: 'note', body: '对照笔记', tags: ['对照'], targets: [a, b, a] }))
    .json<AnnotationMutationResponse>().item
  assert.deepEqual(note.anchors?.map(anchor => anchor.target), [a, b])
  assert.deepEqual(note.anchor, note.anchors?.[0])
  assert.equal((await app.inject({ url: `${base}?chapterId=${next.id}` })).json<AnnotationListResponse>().items[0].id, note.id)
  assert.equal((await app.inject({ url: `${base}?q=${encodeURIComponent(b.text)}` })).json<AnnotationListResponse>().items[0].id, note.id)
  assert.equal(noteSearchRows(db, bundle.group.id)[0].excerpt, [a.text, b.text].join('\n'))

  const one = await post(base, { kind: 'highlight', target: a, targets: [a, b] })
  assert.equal(one.statusCode, 201, one.body)
  const highlight = one.json<AnnotationMutationResponse>().item
  const duplicated = await post(base, { kind: 'highlight', targets: [b, a] })
  assert.equal(duplicated.statusCode, 200, duplicated.body)
  assert.equal(duplicated.json<AnnotationMutationResponse>().item.id, highlight.id)
  const publicMarkIds = (await app.inject({ url: `${base}/marks` })).json<AnnotationListResponse>().marks.map(mark => mark.id)
  assert.equal(publicMarkIds.filter(id => id === highlight.id).length, 2)
  const privateNote = (await post(base, { kind: 'note', body: '私密内容', private: true, targets: [a, b] }))
    .json<AnnotationMutationResponse>().item
  assert.equal((await app.inject({ url: `${base}/${privateNote.id}` })).statusCode, 404)
  assert.equal((await app.inject({ url: `${base}/${privateNote.id}?scope=private` })).statusCode, 200)
  assert.ok(!noteSearchRows(db, bundle.group.id).some(row => row.id === privateNote.id))
  assert.ok(!(await app.inject({ url: `${base}/marks` })).body.includes(privateNote.id))
  const exportResult = await post(`${base}/export`, { format: 'json', mode: 'all' })
  assert.equal(exportResult.statusCode, 200, exportResult.body)
  const exported = exportResult.json().items.find((item: { id: string }) => item.id === note.id)
  assert.deepEqual(exported.anchors.map((anchor: { target: NoteTarget }) => anchor.target), [a, b])
  assert.ok(!exportResult.body.includes('私密内容'))

  const detached = (await post(`${base}/${note.id}/detach`, { revision: note.revision }))
    .json<AnnotationMutationResponse>()
  assert.deepEqual(detached.item.anchors?.map(anchor => anchor.status), ['detached', 'detached'])
  assert.ok(!detached.marks.some(mark => mark.id === note.id))
  const reattached = (await post(`${base}/${note.id}/reattach`, { revision: detached.item.revision, targets: [b, a] }))
    .json<AnnotationMutationResponse>()
  assert.deepEqual(reattached.item.anchors?.map(anchor => anchor.target), [b, a])
  assert.deepEqual(reattached.item.anchor?.target, b)
  assert.equal(reattached.marks.filter(mark => mark.id === note.id).length, 2)
  assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${highlight.id}?revision=${highlight.revision}` })).statusCode, 200)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM annotation_anchor WHERE annotation_id = ?').get(highlight.id)?.n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM annotation_anchor WHERE annotation_id = ?').get(note.id)?.n, 2)
  deleteAnnotations(db, bundle.group.id)
  for (const table of ['annotation_anchor', 'annotation', 'annotation_artifact']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0)
  }
})

test('旧单锚点行升级，富内容只关联本组，嵌套写入可以单独和整体回滚', async t => {
  const db = new DatabaseSync(':memory:')
  const { app, bundle, a, first } = setup(db)
  t.after(async () => { await app.close(); db.close() })
  db.exec(`
    ALTER TABLE annotation_anchor DROP COLUMN binding_id;
    ALTER TABLE annotation_anchor DROP COLUMN at_end;
    DROP TABLE annotation_artifact;
    INSERT INTO annotation (group_id, id, kind, body, color, created_at, updated_at)
      VALUES ('learning', 'p5-note', 'note', '旧笔记', '#5d97c4', 1, 1);
    CREATE TABLE agent_artifact (group_id TEXT, id TEXT, PRIMARY KEY (group_id, id));
    INSERT INTO agent_artifact VALUES ('learning', 'display-1'), ('learning', 'display-2'), ('other', 'foreign');
  `)
  db.prepare(`INSERT INTO annotation_anchor (group_id, annotation_id, target_kind, chapter_id,
      block_id, start_offset, end_offset, excerpt, content_hash)
      VALUES ('learning', 'p5-note', 'reader', ?, ?, ?, ?, ?, ?)`)
    .run(a.chapterId, a.blockId, a.from, a.to, a.text, digestText(first.text))
  ensureAnnotationTables(db)
  const old = getAnnotation(db, bundle, 'p5-note').item
  assert.deepEqual(old.anchors?.map(anchor => anchor.target), [a])
  assert.equal(old.anchor?.status, 'verified')
  assert.equal(old.artifactIds, undefined)
  assert.throws(() => createAnnotation(db, bundle, { kind: 'note', artifactIds: ['foreign'] }), /当前书组/)
  assert.throws(() => createAnnotation(db, bundle, { kind: 'highlight', target: a, artifactIds: ['display-1'] }), /只有笔记/)

  const linked = createAnnotation(db, bundle, { kind: 'note', artifactIds: ['display-1', 'display-1'] }).item
  assert.deepEqual(linked.artifactIds, ['display-1'])
  const updated = updateAnnotation(db, bundle, old.id, { revision: old.revision, artifactIds: ['display-1'] }).item
  assert.deepEqual(updated.artifactIds, ['display-1'])
  db.exec(`CREATE TRIGGER fail_artifact BEFORE INSERT ON annotation_artifact
    WHEN NEW.artifact_id = 'display-2' BEGIN SELECT RAISE(ABORT, 'nested failure'); END`)
  withTransaction(db, () => {
    const opId = randomUUID()
    assert.throws(() => updateAnnotation(db, bundle, updated.id, {
      opId, revision: updated.revision, body: '不能落库', artifactIds: ['display-2'],
    }), /nested failure/)
    assert.equal(db.isTransaction, true)
    assert.deepEqual(getAnnotation(db, bundle, updated.id).item, updated)
    const next = updateAnnotation(db, bundle, updated.id, {
      opId, revision: updated.revision, body: '可以落库', artifactIds: [],
    }).item
    assert.equal(next.artifactIds, undefined)
  })
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM annotation').get()?.n
  const priorCount = count()
  assert.throws(() => withTransaction(db, () => {
    createAnnotation(db, bundle, { kind: 'note', body: '外层取消', artifactIds: ['display-1'] })
    throw new Error('outer rollback')
  }), /outer rollback/)
  assert.equal(count(), priorCount)
  assert.equal(getAnnotation(db, bundle, updated.id).item.body, '可以落库')
})
