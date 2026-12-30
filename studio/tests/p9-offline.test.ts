import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { auditP9 } from '../tools/library/p9-offline.mjs'

const root = dirname(resolve(process.env.ZHIMO_OFFLINE_STUDIO || resolve(dirname(fileURLToPath(import.meta.url)), '..')))
const volumeOf = (chapter: number) => chapter >= 72 ? 'b02-3' : chapter >= 41 ? 'b02-2' : 'b02-1'
const skip = !existsSync(join(root, '阅读顺序.md'))
const report = skip ? undefined : auditP9()

async function recount() {
  const guide = (await readFile(join(root, '阅读顺序.md'), 'utf8')).replace(/^\uFEFF/u, '')
  const slugs = [...guide.matchAll(/\[单书笔记\]\([^)]+\).*?\[原文\]\(work\/([^/\\]+)\/book\.md\)/g)].map(match => match[1])
  let claims = 0
  let anchors = 0
  for (const slug of slugs) {
    const pack = JSON.parse(await readFile(join(root, 'output', slug, 'pack.json'), 'utf8')) as { claims?: { anchors?: unknown[] }[] }
    for (const claim of pack.claims ?? []) {
      claims++
      anchors += claim.anchors?.length ?? 0
    }
  }
  const concepts = (await readdir(join(root, 'wiki/02_Wiki/concepts'))).filter(name => name.endsWith('.md'))
  return { books: slugs.length, claims, anchors, concepts: concepts.length }
}

test('十书命题、锚点和概念页按原文件计数', { timeout: 180_000, skip }, async () => {
  const [counted, audited] = await Promise.all([recount(), report!])
  assert.equal(counted.books, 10)
  assert.equal(counted.claims, 277)
  assert.equal(counted.anchors, 597)
  assert.equal(counted.concepts, 66)
  assert.equal(audited.claims, counted.claims)
  assert.equal(audited.anchors, counted.anchors)
  assert.equal(audited.conceptPages, counted.concepts)
  assert.equal(audited.inBook, counted.anchors)
  assert.equal(audited.atDeclared + audited.corrected, counted.anchors)
  assert.equal(audited.corrected, 5)
  assert.equal(audited.unplaced, 0)
  assert.equal(audited.verbatimInSource, 66)
  assert.equal(audited.replay.checked, counted.claims)
  assert.equal(audited.replay.invalid + audited.replay.gaps + audited.replay.fetchCalls, 0)
  assert.equal(audited.ok, true, JSON.stringify(audited.problems))
})

test('七个案例的原著覆盖、错配和跨章节双侧证据', { timeout: 180_000, skip }, async () => {
  const audited = await report!
  assert.deepEqual(audited.cases.map(row => row.id), ['价值分歧', '多种资本', '剩余价值与 r>g', '熊彼特佩雷斯', '诺思置身事内', '技术收益', '资本论三卷'])
  for (const row of audited.cases) {
    assert.equal(row.covered, row.matrixClaims)
    assert.ok(row.covered > 0)
    assert.equal(row.conceptMismatchRejected, row.conceptPages)
    assert.ok(row.sampleChapters.length >= 2)
    assert.equal(row.wrongChapterRejected, row.sample.length)
    assert.equal(row.wrongOffsetRejected, row.sample.length)
    if (row.id === '资本论三卷') {
      assert.deepEqual([...row.sampleSources].sort(), ['b02-1', 'b02-2', 'b02-3'])
      assert.equal(row.wrongVolumeRejected, row.sample.length * 2)
      for (const pick of row.sample) assert.equal(volumeOf(pick.sourceChapter), pick.sourceId)
    } else {
      assert.ok(row.sampleBooks.length >= 2)
      assert.equal(row.wrongBookRejected, row.sample.length)
      assert.equal(row.wrongVolumeRejected, 0)
    }
  }
  assert.equal(audited.synthesis.pairsMatchAcrossOrder, true)
  assert.equal(audited.synthesis.pairsMatchWhenNamesHidden, true)
  assert.deepEqual(audited.synthesis.hiddenLeaks, [])
  assert.equal(audited.synthesis.fetchCalls, 0)
  assert.ok(audited.synthesis.localRequests > 0)
  assert.equal(audited.synthesis.gaps, 0)
  assert.equal(audited.synthesis.findings, 11)
  assert.equal(audited.synthesis.checked, 18)
  assert.equal(audited.cases[1].sampleBooks.length, 5)
  assert.equal(audited.synthesis.linkedConcepts, 7)
  for (const fault of ['bad-index', 'premise', 'marker', 'omit', 'reject-audit', 'same-book']) {
    assert.equal(audited.negatives[fault].findings, 0, fault)
    assert.ok(audited.negatives[fault].gaps >= 1, fault)
    assert.equal(audited.negatives[fault].fetchCalls, 0, fault)
  }
})
