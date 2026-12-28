import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkpoint, edition, task } from '../shared/tasks.js'

const scope = { taskId: 'job', groupId: 'group', sourceFingerprint: 'source-v1' }
const section = { chapterId: 'ch02', sectionId: 's1' }
const identity = { ...scope, checkpointId: 'last', operationId: 'request', outputFingerprint: 'draft-v1' }

test('each section checkpoint binds its source, approved outline and shared repair count', () => {
  const step = { stage: 'verify', outlineVersion: 'outline-v2', section, autoRepairs: 2 }
  const saved = { ...identity, step }
  assert.deepEqual(checkpoint.parse(JSON.parse(JSON.stringify(saved))), saved)
  for (const invalid of [{ autoRepairs: 3 }, { autoRepairs: -1 }, { outlineVersion: undefined }, { section: undefined }]) {
    assert.equal(checkpoint.safeParse({ ...identity, step: { ...step, ...invalid } }).success, false)
  }
})

test('review requires a readable draft and explicit gaps, editions retain provenance', () => {
  const state = { status: 'needs_review', section, outlineVersion: 'v2', autoRepairs: 2, draftId: 'draft', gaps: ['quote-7'] }
  const pending = { ...scope, mode: 'light', state }
  assert.deepEqual(task.parse(pending), pending)
  for (const invalid of [{ draftId: undefined }, { gaps: [] }, { autoRepairs: 1 }]) {
    assert.equal(task.safeParse({ ...pending, state: { ...state, ...invalid } }).success, false)
  }
  const published = { ...scope, outlineVersion: 'v2', versionId: 'edition-1', contentFingerprint: 'text-v1' }
  assert.deepEqual(edition.parse(published), published)
  assert.equal(edition.safeParse({ ...published, sourceFingerprint: undefined }).success, false)
})
